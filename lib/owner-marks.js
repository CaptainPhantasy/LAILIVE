import { sql } from 'drizzle-orm';
import { CHOICES, choiceFor, snoozeUntil } from './owner-choices.js';
import { closePayLink } from './invoices.js';

export { CHOICES, choiceFor };

const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
const KINDS = Object.keys(CHOICES);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const human = status => String(status || '').replaceAll('_', ' ');
const NOTE_MAX = 1000;

// One row per item the owner has done something with: its outcome (null while open),
// the item's own status before the outcome changed it, a pin, a snooze and a note.
// Every action is also written to legacy_owner_mark_events.
export async function ensureOwnerMarksSchema(db) {
  await db.execute(sql.raw('CREATE TABLE IF NOT EXISTS legacy_owner_marks (kind text NOT NULL, item_id text NOT NULL, mark text, previous text, marked_at timestamptz, pinned boolean NOT NULL DEFAULT false, snoozed_until timestamptz, note text NOT NULL DEFAULT \'\', updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (kind, item_id))'));
  await db.execute(sql.raw('CREATE TABLE IF NOT EXISTS legacy_owner_mark_events (id bigserial PRIMARY KEY, kind text NOT NULL, item_id text NOT NULL, action text NOT NULL, mark text, detail text, created_at timestamptz NOT NULL DEFAULT now())'));
  // trashed_from: the outcome a closed item had when it went to Trash, so Restore puts it
  // back under Closed with that outcome instead of undoing it.
  await db.execute(sql.raw('ALTER TABLE legacy_owner_marks ADD COLUMN IF NOT EXISTS trashed_from text'));
  for (const table of ['legacy_owner_marks', 'legacy_owner_mark_events']) await db.execute(sql.raw(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`));
}

// GET lists what the owner has done with each item. POST takes one action on one item:
//   { kind, id, action: 'close', mark }   close it with an outcome (CHOICES)
//   { kind, id, action: 'reopen' }        undo the outcome (Restore, for Trash)
//   { kind, id, action: 'pin' | 'unpin' }
//   { kind, id, action: 'snooze', until } 'tomorrow' | 'monday' | 'month' | 'YYYY-MM-DD'
//   { kind, id, action: 'wake' }
//   { kind, id, action: 'note', note }    '' clears it
// An outcome moves the item's own record where that changes what can still happen to it:
// a closed inquiry or quote sends no more follow-up email, a cancelled draft can no longer
// be approved, a void invoice's pay link is closed, a cancelled job leaves the technician's
// day, and a stopped follow-up email is not sent. Reopen moves each of these back.
// onJobDone(jobUuid), when given, runs after the owner marks a job completed: a job from an
// accepted quote may then send its invoice, if the owner's billing setting says so.
export function createOwnerMarksHandler({ getDb, requireOwner, env = process.env, now = () => new Date(), stripeFetch = fetch, onJobDone = null } = {}) {
  let ready;
  const ensure = () => ready ||= ensureOwnerMarksSchema(getDb()).catch(error => { ready = null; throw error; });
  const rows = async (query, db = getDb()) => (await db.execute(query)).rows;
  // Tables another part of Easy Street makes when it is first used. Inside a transaction a
  // failed query aborts everything after it, so a table that may be missing is looked up
  // first instead of being tried and caught.
  const has = async (db, table) => Boolean((await rows(sql`SELECT to_regclass(${`public.${table}`}::text) IS NOT NULL AS present`, db))[0]?.present);

  // The item as it stands, or null when there is no such item of that kind.
  async function find(kind, id) {
    if (kind === 'inquiry' || kind === 'quote') {
      if (!UUID.test(id)) return null;
      const row = (await rows(sql`SELECT i.id, i.status, c.name, EXISTS (SELECT 1 FROM legacy_consent_events e WHERE e.inquiry_id=i.id) AS visitor FROM legacy_inquiries i JOIN legacy_contacts c ON c.id=i.contact_id WHERE i.id=${id}::uuid`))[0];
      if (!row || (kind === 'quote') === (row.visitor === true)) return null;
      return { status: row.status, title: row.name || (kind === 'quote' ? 'Quote you sent' : 'Inquiry') };
    }
    if (kind === 'document') {
      if (!UUID.test(id)) return null;
      const row = (await rows(sql`SELECT kind, title, status FROM legacy_owner_documents WHERE id=${id}::uuid`))[0];
      return row ? { kind: row.kind, status: row.status, title: row.title } : null;
    }
    if (kind === 'invoice') {
      if (!UUID.test(id)) return null;
      const row = (await rows(sql`SELECT i.status, d.title FROM legacy_invoices i JOIN legacy_owner_documents d ON d.id=i.document WHERE i.document=${id}::uuid`))[0];
      return row ? { status: row.status, title: row.title } : null;
    }
    if (kind === 'job') {
      if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(id)) return null;
      const row = (await rows(sql`SELECT id, job_id, customer_name, status FROM legacy_jobs WHERE job_id=${id}`))[0];
      return row ? { uuid: row.id, status: row.status, title: `${row.customer_name} · ${row.job_id}` } : null;
    }
    // Activity items are listed from tables another part of Easy Street keeps; one that is
    // missing (never set up on this deployment) is simply not found.
    const quietly = async query => { try { return (await rows(query))[0] || null; } catch { return null; } };
    if (kind === 'call') {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return null;
      const row = await quietly(sql`SELECT visitor_name, contact, channel FROM legacy_assistant_events WHERE id::text=${id}`);
      return row ? { status: 'logged', title: `${row.visitor_name || row.contact || 'Caller'} (${row.channel})` } : null;
    }
    if (kind === 'booking') {
      if (!/^[A-Za-z0-9_.:-]{1,80}$/.test(id)) return null;
      const row = await quietly(sql`SELECT starts_at, status FROM legacy_live_bookings WHERE request_id::text=${id}`);
      return row ? { status: row.status, title: `Booking for ${new Date(row.starts_at).toLocaleString('en-US', { timeZone: 'America/Indiana/Indianapolis', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}` } : null;
    }
    if (kind === 'review') {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return null;
      const row = await quietly(sql`SELECT customer_name, status FROM legacy_review_requests WHERE id::text=${id}`);
      return row ? { status: row.status, title: `Review from ${row.customer_name}` } : null;
    }
    if (kind === 'followup') {
      if (!UUID.test(id)) return null;
      const row = (await rows(sql`SELECT s.status, s.step, c.name FROM legacy_followup_steps s JOIN legacy_inquiries i ON i.id=s.inquiry_id JOIN legacy_contacts c ON c.id=i.contact_id WHERE s.id=${id}::uuid`))[0];
      return row ? { status: row.status, title: `Follow-up email ${row.step} to ${row.name}` } : null;
    }
    return null;
  }

  // What closing does to the item's own record. Returns { previous, detail } or { refused }.
  async function close(db, kind, id, item, choice) {
    if (kind === 'inquiry' || kind === 'quote') {
      await db.execute(sql`UPDATE legacy_inquiries SET status='closed' WHERE id=${id}::uuid`);
      const stopped = await has(db, 'legacy_followup_steps') ? (await rows(sql`UPDATE legacy_followup_steps SET status='cancelled' WHERE inquiry_id=${id}::uuid AND status IN ('draft','approved') RETURNING id`, db)).length : 0;
      return { previous: item.status, detail: stopped ? `${plural(stopped, 'planned follow-up email')} ${stopped === 1 ? 'was' : 'were'} stopped and will not be sent.` : '' };
    }
    if (kind === 'document' && item.status === 'draft') {
      // A draft is cancelled (Trash cancels it too) only while it is still a draft: an
      // approval already on its way ('sending') wins.
      const done = await rows(sql`UPDATE legacy_owner_documents SET status='cancelled' WHERE id=${id}::uuid AND status='draft' RETURNING id`, db);
      if (!done.length) return { refused: 'This draft is already being sent, so it can no longer be cancelled. Refresh to see where it stands.' };
      return { previous: 'draft', detail: 'It can no longer be approved or sent.' };
    }
    if (kind === 'job' && !['done', 'cancelled'].includes(item.status)) {
      // Completed records the job as done; Cancel, a no-show and Trash take it off the schedule.
      const completing = choice.mark === 'completed';
      const done = await rows(sql`UPDATE legacy_jobs SET status=${completing ? 'done' : 'cancelled'},updated_at=now(),done_at=${completing ? sql`now()` : sql`done_at`} WHERE id=${item.uuid}::uuid AND status=${item.status} RETURNING id`, db);
      if (!done.length) return { refused: 'This job changed while you were looking at it. Refresh and try again.' };
      if (await has(db, 'legacy_job_events')) await db.execute(sql`INSERT INTO legacy_job_events(job,status,detail) VALUES (${item.uuid}::uuid,${completing ? 'done' : 'cancelled'},${choice.mark === 'no_show' ? 'customer no-show, by the owner' : 'by the owner'})`);
      return { previous: item.status, detail: completing ? 'It is recorded as done.' : item.status === 'draft' ? 'The draft is set aside; Reopen brings it back as a draft.' : 'The technician job page now shows it as cancelled, and it no longer takes up a technician\'s time.' };
    }
    // Void and Write off both stop the invoice being chased or paid; the outcome says which.
    if (kind === 'invoice' && ['void', 'written_off'].includes(choice.mark)) {
      const done = await rows(sql`UPDATE legacy_invoices SET status='void' WHERE document=${id}::uuid AND status='open' RETURNING document`, db);
      if (!done.length) return { refused: `${item.title} is no longer open (it may have just been paid). Refresh to see where it stands.` };
      if (await has(db, 'legacy_invoice_events')) await db.execute(sql`INSERT INTO legacy_invoice_events(document,event,detail) VALUES (${id}::uuid,${choice.mark},'by the owner')`);
      return { previous: 'open', detail: 'No payment reminders will go out for it.' };
    }
    if (kind === 'followup') {
      const done = await rows(sql`UPDATE legacy_followup_steps SET status='cancelled' WHERE id=${id}::uuid AND status IN ('draft','approved') RETURNING id`, db);
      if (!done.length) return { refused: `${item.title} is already being sent or was sent, so it can no longer be stopped.` };
      return { previous: item.status, detail: 'It will not be sent.' };
    }
    return { previous: item.status, detail: '' };
  }

  // Another active job of this job's technician whose time overlaps it, or null.
  async function clash(db, job) {
    if (!(await has(db, 'legacy_job_dispatch')) || !(await has(db, 'legacy_technicians'))) return null;
    return (await rows(sql`SELECT other.job_id, t.name FROM legacy_job_dispatch d JOIN legacy_jobs j ON j.id=d.job JOIN legacy_job_dispatch od ON od.technician=d.technician AND od.job<>d.job JOIN legacy_jobs other ON other.id=od.job JOIN legacy_technicians t ON t.id=d.technician
      WHERE d.job=${job}::uuid AND d.technician IS NOT NULL AND j.scheduled_at IS NOT NULL AND other.scheduled_at IS NOT NULL AND other.status NOT IN ('done','cancelled')
        AND other.scheduled_at < j.scheduled_at + make_interval(mins => d.minutes) AND j.scheduled_at < other.scheduled_at + make_interval(mins => od.minutes)
      ORDER BY other.scheduled_at LIMIT 1`, db))[0] || null;
  }

  // What Reopen does to the item's own record; returns the sentence that says so. Each
  // branch moves the record back only from the state the outcome put it in.
  async function reopen(db, kind, id, item, held) {
    if (kind === 'inquiry' || kind === 'quote') {
      await db.execute(sql`UPDATE legacy_inquiries SET status='reviewed' WHERE id=${id}::uuid AND status='closed'`);
      const stopped = await has(db, 'legacy_followup_steps') ? Number((await rows(sql`SELECT count(*)::int AS n FROM legacy_followup_steps WHERE inquiry_id=${id}::uuid AND status='cancelled'`, db))[0]?.n || 0) : 0;
      return stopped ? 'Follow-up emails stopped when it was closed stay stopped; prepare a new reply draft if one is needed.' : '';
    }
    if (kind === 'document' && held.previous === 'draft' && item.status === 'cancelled') {
      await db.execute(sql`UPDATE legacy_owner_documents SET status='draft' WHERE id=${id}::uuid AND status='cancelled'`);
      return 'It is a draft again and waits for your approval.';
    }
    if (kind === 'job' && held.previous && !['done', 'cancelled'].includes(held.previous) && (item.status === 'cancelled' || (item.status === 'done' && held.mark === 'completed'))) {
      await db.execute(sql`UPDATE legacy_jobs SET status=${held.previous},updated_at=now(),done_at=${item.status === 'done' ? null : sql`done_at`} WHERE id=${item.uuid}::uuid AND status=${item.status}`);
      if (await has(db, 'legacy_job_events')) await db.execute(sql`INSERT INTO legacy_job_events(job,status,detail) VALUES (${item.uuid}::uuid,${held.previous},'reopened by the owner')`);
      // Cancelling freed the technician's time, so another job may have taken it. Rather than
      // book them twice, the reopened job comes back without a technician.
      // A completed job freed the slot too (dispatch does not count done jobs), so both are checked.
      const taken = await clash(db, item.uuid);
      if (taken) {
        await db.execute(sql`UPDATE legacy_job_dispatch SET technician=NULL,decided_by='',decided_at=NULL,updated_at=now() WHERE job=${item.uuid}::uuid`);
        await db.execute(sql`UPDATE legacy_jobs SET assigned_to='',updated_at=now() WHERE id=${item.uuid}::uuid`);
        return `It is back to ${human(held.previous)}, without a technician: ${taken.name} now has ${taken.job_id} at that time. Pick someone for it on the dispatch board.`;
      }
      return `It is back to ${human(held.previous)}.`;
    }
    if (kind === 'invoice' && ['void', 'written_off'].includes(held.mark) && item.status === 'void') {
      await db.execute(sql`UPDATE legacy_invoices SET status='open' WHERE document=${id}::uuid AND status='void'`);
      if (await has(db, 'legacy_invoice_events')) await db.execute(sql`INSERT INTO legacy_invoice_events(document,event,detail) VALUES (${id}::uuid,'reopened','by the owner')`);
      return 'It is open again and counts as unpaid. Its old pay link stays closed, so send a new invoice if the customer is to pay online.';
    }
    if (kind === 'followup' && item.status === 'cancelled' && held.mark === 'stopped') {
      await db.execute(sql`UPDATE legacy_followup_steps SET status='draft',approved_at=NULL WHERE id=${id}::uuid AND status='cancelled'`);
      return 'It is a draft again and is not sent until you approve it.';
    }
    return '';
  }

  const record = (db, kind, id, action, mark = null, detail = null) => db.execute(sql`INSERT INTO legacy_owner_mark_events(kind,item_id,action,mark,detail) VALUES (${kind},${id},${action},${mark},${detail || null})`);
  const upsert = async (db, kind, id, set) => {
    await db.execute(sql`INSERT INTO legacy_owner_marks(kind,item_id) VALUES (${kind},${id}) ON CONFLICT (kind,item_id) DO NOTHING`);
    await db.execute(sql`UPDATE legacy_owner_marks SET ${set}, updated_at=now() WHERE kind=${kind} AND item_id=${id}`);
  };

  return async request => {
    try {
      if (!['GET', 'POST'].includes(request.method)) return json({ error: 'Method not allowed.' }, 405);
      await requireOwner(request);
      await ensure();
      if (request.method === 'GET') {
        const marks = await rows(sql`SELECT kind, item_id, mark, marked_at, pinned, snoozed_until, note FROM legacy_owner_marks WHERE mark IS NOT NULL OR pinned OR snoozed_until > ${now().toISOString()}::timestamptz OR note <> '' ORDER BY updated_at DESC LIMIT 2000`);
        const live = at => at && new Date(at) > now() ? new Date(at).toISOString() : null;
        return json({ marks: marks.map(row => ({ kind: row.kind, id: row.item_id, mark: row.mark || null, said: row.mark ? choiceFor(row.kind, row.mark)?.said || row.mark : null, trash: row.mark === 'trashed', markedAt: row.marked_at || null, pinned: row.pinned === true, snoozedUntil: live(row.snoozed_until), note: row.note || '' })) });
      }
      let input;
      try { input = await request.json(); } catch { return json({ error: 'The request could not be read. Refresh and try again.' }, 400); }
      const kind = String(input?.kind || ''), id = String(input?.id || '');
      // The first form of this endpoint took { mark } and { reopen: true }; both still work.
      const action = String(input?.action || (input?.reopen === true ? 'reopen' : input?.mark ? 'close' : ''));
      if (!KINDS.includes(kind)) return json({ error: 'That item cannot be changed here.' }, 400);
      const item = await find(kind, id);
      if (!item) return json({ error: 'That item was not found. It may have been removed; refresh your records.' }, 404);
      const held = (await rows(sql`SELECT mark, previous, trashed_from, pinned, snoozed_until, note FROM legacy_owner_marks WHERE kind=${kind} AND item_id=${id}`))[0] || null;
      const closedNow = Boolean(held?.mark);
      const ok = (text, extra = {}) => json({ ok: true, text, ...extra });

      if (action === 'reopen') {
        // A follow-up held on its due day (the customer had already answered the quote)
        // has no mark of the owner's to undo: reopening makes it a draft he can approve.
        if (kind === 'followup' && item.status === 'held' && !closedNow) {
          const back = await getDb().transaction(async db => {
            const done = await rows(sql`UPDATE legacy_followup_steps SET status='draft', approved_at=NULL WHERE id=${id}::uuid AND status='held' RETURNING id`, db);
            if (done.length) await record(db, kind, id, 'reopen', null, 'held follow-up reopened as a draft');
            return done.length;
          });
          return back ? ok(`Reopened ${item.title}. It is a draft again. Approve it from the link in its follow-up email and it goes out on the next run.`) : ok(`${item.title} was already handled.`);
        }
        if (!closedNow) return ok(`${item.title} is already open.`);
        const restoring = held.mark === 'trashed';
        // Something closed before it went to Trash goes back to Closed with its outcome; Reopen
        // there undoes the outcome itself.
        if (restoring && held.trashed_from) {
          const back = choiceFor(kind, held.trashed_from)?.said || held.trashed_from;
          await getDb().transaction(async db => {
            await db.execute(sql`UPDATE legacy_owner_marks SET mark=${held.trashed_from}, trashed_from=NULL, updated_at=now() WHERE kind=${kind} AND item_id=${id}`);
            await record(db, kind, id, 'restore', 'trashed', `back to ${held.trashed_from}`);
          });
          return ok(`Restored ${item.title} to Closed, still marked ${back}. Reopen it there to undo that.`);
        }
        const detail = await getDb().transaction(async db => {
          const said = await reopen(db, kind, id, item, held);
          await db.execute(sql`UPDATE legacy_owner_marks SET mark=NULL, previous=NULL, trashed_from=NULL, marked_at=NULL, updated_at=now() WHERE kind=${kind} AND item_id=${id}`);
          await record(db, kind, id, restoring ? 'restore' : 'reopen', held.mark, said);
          return said;
        });
        return ok(`${restoring ? 'Restored' : 'Reopened'} ${item.title}.${detail ? ' ' + detail : ''}`);
      }

      if (action === 'close') {
        const choice = choiceFor(kind, String(input?.mark || ''));
        if (!choice) return json({ error: 'That choice is not one this item offers. Refresh to see its choices.' }, 400);
        // A sent invoice that is still owed keeps its pay link working, so filing its
        // document away would hide a bill the customer can still pay. It is closed as an
        // invoice first (paid, void or written off), which also switches the link off.
        if (kind === 'document' && item.kind === 'invoice' && choice.mark !== 'cancelled' && await has(getDb(), 'legacy_invoices')) {
          const owed = (await rows(sql`SELECT 1 AS one FROM legacy_invoices WHERE document=${id}::uuid AND status='open'`))[0];
          if (owed) return json({ error: `${item.title} is still owed, and the customer can still pay it. Under Invoices, record its payment, void it or write it off first; then it can be archived or moved to Trash.` }, 409);
        }
        if (closedNow) {
          if (held.mark === choice.mark) return ok(`${item.title} is already marked ${choice.said}.`);
          // Changing your mind: inquiries and quotes switch outcomes freely, and anything
          // closed can go on to Trash. Anything else is reopened first, so its record moves back.
          const free = kind === 'inquiry' || kind === 'quote' || (choice.mark === 'trashed' && held.mark !== 'trashed');
          if (!free) return json({ error: `${item.title} is marked ${choiceFor(kind, held.mark)?.said || held.mark}. ${held.mark === 'trashed' ? 'Restore' : 'Reopen'} it first, then choose again.` }, 409);
          // Into Trash from Closed, the outcome is kept (trashed_from) for Restore. Inquiries and
          // quotes switching between outcomes simply take the new one.
          const keep = choice.mark === 'trashed' ? held.mark : null;
          await getDb().transaction(async db => {
            await db.execute(sql`UPDATE legacy_owner_marks SET mark=${choice.mark},trashed_from=${keep},marked_at=now(),updated_at=now() WHERE kind=${kind} AND item_id=${id}`);
            await record(db, kind, id, 'close', choice.mark);
          });
          return ok(choice.trash ? `Moved ${item.title} to Trash. Restore is under Trash in its section.` : `${item.title} is now marked ${choice.said}.`);
        }
        if (choice.when && !choice.when(item)) return json({ error: `${item.title} can no longer be marked "${choice.label}" because it is now ${human(item.status)}. Refresh to see its choices.` }, 409);
        // Voiding closes the Stripe pay link first, so the customer cannot pay a void invoice.
        let linkNote = '';
        if (kind === 'invoice' && ['void', 'written_off'].includes(choice.mark)) {
          const closed = await closePayLink(getDb(), id, env, stripeFetch);
          if (closed === false) return json({ error: `Stripe could not be reached to close the pay link for ${item.title}, so nothing was changed and the customer can still pay it. Try again in a few minutes.` }, 502);
          if (closed === true) linkNote = ' Its online pay link is switched off, so it can no longer be paid.';
        }
        const result = await getDb().transaction(async db => {
          const outcome = await close(db, kind, id, item, choice);
          if (outcome.refused) return outcome;
          await upsert(db, kind, id, sql`mark=${choice.mark}, previous=${outcome.previous || null}, trashed_from=NULL, marked_at=now(), pinned=false, snoozed_until=NULL`);
          await record(db, kind, id, 'close', choice.mark, outcome.detail);
          return outcome;
        });
        if (result.refused) return json({ error: result.refused }, 409);
        let sentNote = '';
        if (kind === 'job' && choice.mark === 'completed' && onJobDone) {
          try { const done = await onJobDone(item.uuid); if (done?.sent?.length) sentNote = ` ${done.sent.join(' ')}`; } catch { /* the job is done either way; its invoice waits in the workspace */ }
        }
        const where = choice.trash ? 'It moved to Trash in its section, where Restore puts it back.' : 'It moved to Closed in its section, where Reopen undoes it.';
        return ok(`${choice.trash ? 'Moved' : 'Marked'} ${item.title}${choice.trash ? ' to Trash' : ` as ${choice.said}`}. ${where}${result.detail ? ' ' + result.detail : ''}${linkNote}${sentNote}`);
      }

      if (action === 'pin' || action === 'unpin') {
        if (closedNow && action === 'pin') return json({ error: `${item.title} is closed. Reopen it to pin it.` }, 409);
        await getDb().transaction(async db => { await upsert(db, kind, id, sql`pinned=${action === 'pin'}`); await record(db, kind, id, action); });
        return ok(action === 'pin' ? `Pinned ${item.title} to the top of its list.` : `Unpinned ${item.title}.`);
      }

      if (action === 'snooze') {
        if (closedNow) return json({ error: `${item.title} is closed. Reopen it to snooze it.` }, 409);
        const until = snoozeUntil(String(input?.until || ''), now());
        if (!until) return json({ error: 'Pick a day after today to snooze until.' }, 400);
        await getDb().transaction(async db => { await upsert(db, kind, id, sql`snoozed_until=${until.toISOString()}::timestamptz`); await record(db, kind, id, 'snooze', null, until.toISOString()); });
        const when = until.toLocaleString('en-US', { timeZone: 'America/Indiana/Indianapolis', weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' });
        return ok(`Snoozed ${item.title} until ${when} (Indiana time). It waits under Snoozed in its section until then; Wake now brings it back sooner. Snooze only hides it here: anything already scheduled for it still happens.`, { snoozedUntil: until.toISOString() });
      }

      if (action === 'wake') {
        if (!held?.snoozed_until) return ok(`${item.title} is not snoozed.`);
        await getDb().transaction(async db => { await upsert(db, kind, id, sql`snoozed_until=NULL`); await record(db, kind, id, 'wake'); });
        return ok(`${item.title} is back in its list.`);
      }

      if (action === 'note') {
        const note = String(input?.note ?? '').trim();
        if (note.length > NOTE_MAX) return json({ error: `A note holds up to ${NOTE_MAX} characters; this one has ${note.length}. Shorten it and save again.` }, 400);
        await getDb().transaction(async db => { await upsert(db, kind, id, sql`note=${note}`); await record(db, kind, id, 'note', null, note ? 'saved' : 'cleared'); });
        return ok(note ? `Note saved on ${item.title}. Only you see it.` : `Note removed from ${item.title}.`);
      }

      return json({ error: 'That action is not one this page offers. Refresh and try again.' }, 400);
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : Number.isInteger(error?.statusCode) ? error.statusCode : 500;
      return json({ error: status === 401 || status === 403 ? error.message : 'Your choice could not be saved. Nothing was changed; try again.' }, status);
    }
  };
}
