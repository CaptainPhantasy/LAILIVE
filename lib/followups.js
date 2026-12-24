import { randomUUID } from 'node:crypto';
import { ownerRecipients, NO_OWNER_ADDRESS } from './company-record.js';
import { sql } from 'drizzle-orm';
import { frontdeskSecret } from './frontdesk.js';
import { secretMatches } from './assistant.js';
import { signOwnerToken, readOwnerToken } from './owner-documents-core.js';
import { quoteInquiryId } from './document-records.js';
import { pageTitle } from './page-title.js';

const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
const bounded = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const esc = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const page = (html, status = 200) => new Response(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${pageTitle('follow-ups')}</title><style>body{font:18px system-ui;max-width:760px;margin:24px auto;padding:16px}h1{font-size:1.4em}li{margin:16px 0}button{display:inline-block;padding:10px 14px;margin:6px 8px 6px 0;font:16px system-ui;border-radius:8px;border:1px solid #ccc;background:#fff}pre{white-space:pre-wrap;background:#f6f6f6;padding:10px;border-radius:8px}p{overflow-wrap:anywhere}</style>${html}</html>`, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'" } });

// Each follow-up step is written by the owner and approved before it can send.
// The sender only picks up approved steps whose due time has arrived.
export function createFollowupHandler({ getDb, mail, env = process.env, now = Date.now } = {}) {
  const owners = ownerRecipients({ getDb, env, now });
  const db = () => getDb();
  let ready;
  const ensure = () => ready ||= (async () => {
    await db().execute(sql.raw(`CREATE TABLE IF NOT EXISTS legacy_followup_steps (id uuid PRIMARY KEY, inquiry_id uuid NOT NULL, step integer NOT NULL, subject text NOT NULL, body text NOT NULL, status text NOT NULL DEFAULT 'draft', due_at timestamptz NOT NULL, approved_at timestamptz, sent_at timestamptz, created_at timestamptz NOT NULL DEFAULT now())`));
    // notified: the owner's approval email for this step's plan went out.
    // Steps from before this column existed were emailed when they were made.
    await db().execute(sql.raw('ALTER TABLE legacy_followup_steps ADD COLUMN IF NOT EXISTS notified boolean NOT NULL DEFAULT true'));
    // stop_reason: why a step about a quote was held back on its due day (the customer
    // already answered the quote), in words the owner reads.
    await db().execute(sql.raw('ALTER TABLE legacy_followup_steps ADD COLUMN IF NOT EXISTS stop_reason text'));
    // cleared_at: when the owner approved a held step again. An answer from before then
    // is one he has already seen and overruled; only a later one holds the step again.
    await db().execute(sql.raw('ALTER TABLE legacy_followup_steps ADD COLUMN IF NOT EXISTS cleared_at timestamptz'));
    await db().execute(sql.raw('ALTER TABLE legacy_followup_steps ENABLE ROW LEVEL SECURITY'));
  })().catch(error => { ready = null; throw error; });
  const origin = () => new URL(env.FRONTDESK_PUBLIC_ORIGIN || 'https://legacyai.space').origin;
  const link = inquiryId => `${origin()}/api/frontdesk/followups?token=${signOwnerToken({ id: inquiryId, scope: 'followups', exp: now() + 14 * 86400000 }, env.RECEPTIONIST_SESSION_SECRET)}`;
  const getInquiry = async id => (await db().execute(sql`SELECT i.id, c.name, c.email FROM legacy_inquiries i JOIN legacy_contacts c ON c.id=i.contact_id WHERE i.id=${id}::uuid`)).rows[0];
  const stepsFor = async id => (await db().execute(sql`SELECT * FROM legacy_followup_steps WHERE inquiry_id=${id}::uuid ORDER BY step`)).rows;

  // A table or column that does not exist yet means that part of the product has never
  // been used, so there is nothing in it to find. Any other error is not an answer, and
  // the caller must not read it as "nothing found".
  const notThere = error => [error, error?.cause].some(e => e?.code === '42P01' || e?.code === '42703');
  const rowsIfThere = async query => { try { return (await db().execute(query)).rows; } catch (error) { if (notThere(error)) return []; throw error; } };
  const day = value => new Date(value).toLocaleDateString('en-US', { timeZone: 'America/Indianapolis', month: 'long', day: 'numeric', year: 'numeric' });
  const iso = value => new Date(value).toISOString();
  // The quote a follow-up step is about: the quote whose own inquiry the plan is on, or,
  // for a plan on the customer's earlier inquiry (from the website, a call or an email),
  // the first quote sent to them after that inquiry came in, which is the answer to it.
  // A plan on an inquiry that came in after every quote is about something else.
  async function quoteFor(row) {
    const docs = await rowsIfThere(sql`SELECT id, reference, title, status, fields, delivered_at FROM legacy_owner_documents WHERE kind='quote' AND lower(recipient)=lower(${row.email}) ORDER BY delivered_at NULLS LAST, created_at`);
    const own = docs.find(candidate => quoteInquiryId(String(candidate.id)) === String(row.inquiry_id));
    if (own || !docs.length) return own || null;
    const since = (await rowsIfThere(sql`SELECT created_at FROM legacy_inquiries WHERE id=${row.inquiry_id}::uuid`))[0]?.created_at;
    if (!since) return null;
    return docs.find(candidate => candidate.delivered_at && ['sent', 'signed'].includes(candidate.status) && new Date(candidate.delivered_at) > new Date(since)) || null;
  }
  // Every sign that the customer has answered the quote, or that it is no longer the one
  // on offer, each with when it happened. Errors other than a missing table are thrown.
  async function quoteAnswers(row) {
    const doc = await quoteFor(row);
    if (!doc) return [];
    const name = doc.reference ? `quote ${doc.reference}` : `the quote "${doc.title}"`;
    const root = /^[a-f0-9-]{36}$/.test(String(doc.fields?.revises || '')) ? String(doc.fields.revises) : String(doc.id);
    const answers = [];
    // The acceptance of this very quote: a revision needs its own yes, and an acceptance the
    // owner reopened (undid) no longer counts.
    const accepted = (await rowsIfThere(sql`SELECT max(accepted_at) AS at FROM legacy_quote_acceptances WHERE quote=${doc.id}::uuid AND status <> 'reopened'`))[0]?.at;
    if (accepted) answers.push({ at: accepted, reason: `the customer accepted ${name} on ${day(accepted)}` });
    const signed = (await rowsIfThere(sql`SELECT max(signed_at) AS at FROM legacy_document_signatures WHERE document=${doc.id}::uuid`))[0]?.at;
    if (signed) answers.push({ at: signed, reason: `the customer signed ${name} on ${day(signed)}` });
    if (doc.delivered_at) {
      const newer = (await rowsIfThere(sql`SELECT reference, delivered_at FROM legacy_owner_documents WHERE kind='quote' AND id<>${doc.id}::uuid AND (id=${root}::uuid OR fields->>'revises'=${root}) AND status IN ('sent','signed') AND delivered_at > ${iso(doc.delivered_at)}::timestamptz ORDER BY delivered_at DESC LIMIT 1`))[0];
      if (newer) answers.push({ at: newer.delivered_at, reason: `${name} was replaced by ${newer.reference ? `quote ${newer.reference}` : 'a newer quote'}` });
    }
    const said = { declined: `${name} is marked declined`, archived: `you archived ${name}`, trashed: `you moved ${name} to Trash`, cancelled: `${name} was discarded` };
    const mark = (await rowsIfThere(sql`SELECT mark, coalesce(marked_at, updated_at) AS at FROM legacy_owner_marks WHERE kind='document' AND item_id=${String(doc.id)} AND mark IN ('declined','archived','trashed','cancelled')`))[0];
    if (mark) answers.push({ at: mark.at, reason: said[mark.mark] });
    // A reply counts unless the intake tied it to some other document (another job's quote
    // or invoice); one tied to this quote or one of its revisions, or to nothing, counts.
    const reply = (await rowsIfThere(sql`SELECT max(r.created_at) AS at FROM legacy_owner_email_receipts r WHERE lower(r.sender)=lower(${row.email}) AND r.outcome='customer-reply' AND r.created_at > ${iso(row.created_at)}::timestamptz AND (r.document IS NULL OR r.document IN (SELECT id FROM legacy_owner_documents WHERE id=${root}::uuid OR fields->>'revises'=${root}))`))[0]?.at;
    if (reply) answers.push({ at: reply, reason: `the customer wrote back on ${day(reply)}` });
    return answers;
  }
  // Returns why the step must not go out now, or null to send. An answer the owner had
  // already overruled, by approving the held step again after it, does not count.
  async function quoteStop(row) {
    const cleared = row.cleared_at ? new Date(row.cleared_at) : null;
    return (await quoteAnswers(row)).find(answer => !cleared || new Date(answer.at) > cleared)?.reason || null;
  }

  async function due() {
    const rows = (await db().execute(sql`SELECT s.*, c.name, c.email FROM legacy_followup_steps s JOIN legacy_inquiries i ON i.id=s.inquiry_id JOIN legacy_contacts c ON c.id=i.contact_id WHERE s.status='approved' AND s.due_at <= now() ORDER BY s.due_at LIMIT 25`)).rows;
    let sent = 0, failed = 0, held = 0;
    for (const row of rows) {
      const claimed = await db().execute(sql`UPDATE legacy_followup_steps SET status='sending' WHERE id=${row.id}::uuid AND status='approved' RETURNING id`);
      if (!claimed.rows.length) continue;
      // Checked at the moment of sending, so an answer that came after the step was
      // approved still counts. A step held back is kept, with its reason, never deleted.
      // If the check itself cannot be made, the step is not sent on a guess: it goes back
      // to approved and is tried again on the next run.
      let reason;
      try { reason = await quoteStop(row); } catch {
        await db().execute(sql`UPDATE legacy_followup_steps SET status='approved' WHERE id=${row.id}::uuid AND status='sending'`);
        failed++;
        continue;
      }
      if (reason) {
        await db().execute(sql`UPDATE legacy_followup_steps SET status='held', stop_reason=${reason} WHERE id=${row.id}::uuid`);
        held++;
        try { await Promise.all((await owners()).map(to => mail({ to, subject: `Follow-up not sent: ${row.name}`, body: `The follow-up email "${row.subject}" to ${row.email} was due today and was not sent, because ${reason}. Nothing was sent to the customer.\n\nIt is kept, with that reason, under Activity in your workspace. If you still want it to go, open this page, press "Reopen as a draft", then "Approve", and it goes out on the next run:\n${link(row.inquiry_id)}\n\nYou can also reopen it from Activity in your workspace.` }))); } catch { /* the reason is kept on the step either way */ }
        continue;
      }
      try {
        await mail({ to: row.email, subject: row.subject, body: row.body });
        await db().execute(sql`UPDATE legacy_followup_steps SET status='sent',sent_at=now() WHERE id=${row.id}::uuid`);
        sent++;
      } catch {
        await db().execute(sql`UPDATE legacy_followup_steps SET status='failed' WHERE id=${row.id}::uuid`);
        failed++;
      }
    }
    return { sent, failed, held, considered: rows.length };
  }

  const view = (inquiry, steps, tokenValue, message = '') => page(`<h1>Follow-ups for ${esc(inquiry.name)}</h1>${message ? `<p><b>${esc(message)}</b></p>` : ''}
    <p>${esc(inquiry.email)}</p>
    ${steps.length ? `<ol>${steps.map(step => `<li><b>Step ${step.step}</b> · ${esc(step.status)} · due ${esc(new Date(step.due_at).toISOString())}
      <pre>${esc(step.subject)}\n\n${esc(step.body)}</pre>
      ${step.status === 'draft' ? `<form method="post"><input type="hidden" name="token" value="${esc(tokenValue)}"><input type="hidden" name="step" value="${esc(step.id)}"><button name="action" value="approve">Approve</button><button name="action" value="cancel">Cancel</button></form>` : ''}
      ${step.status === 'held' ? `<p>Not sent: ${esc(step.stop_reason || 'the customer had already answered the quote')}.</p><form method="post"><input type="hidden" name="token" value="${esc(tokenValue)}"><input type="hidden" name="step" value="${esc(step.id)}"><button name="action" value="reopen">Reopen as a draft</button></form>` : ''}
      ${step.status === 'draft' && step.stop_reason ? `<p>Held earlier: ${esc(step.stop_reason)}. Approving it sends it anyway on its due day, unless the customer answers again after you approve.</p>` : ''}
      ${step.status === 'approved' ? `<form method="post"><input type="hidden" name="token" value="${esc(tokenValue)}"><input type="hidden" name="step" value="${esc(step.id)}"><button name="action" value="cancel">Cancel</button></form>` : ''}</li>`).join('')}</ol>` : '<p>No steps yet.</p>'}
    <p><small>Only approved steps send, and only when they are due. Every step is written by the owner.</small></p>`);

  return async request => {
    try {
      await ensure();
      const url = new URL(request.url);
      if (request.method === 'GET') {
        const access = readOwnerToken(url.searchParams.get('token'), env.RECEPTIONIST_SESSION_SECRET, now());
        if (!access || access.scope !== 'followups' || !/^[a-f0-9-]{36}$/.test(access.id || '')) return page('<h1>This link is not valid</h1>', 401);
        const inquiry = await getInquiry(access.id);
        if (!inquiry) return page('<h1>Inquiry not found</h1>', 404);
        return view(inquiry, await stepsFor(access.id), url.searchParams.get('token'));
      }
      if (request.method !== 'POST') return json({ error: 'GET or POST required.' }, 405);
      if (Number(request.headers.get('content-length') || 0) > 30000) return json({ error: 'Too large.' }, 413);
      if (request.headers.get('content-type')?.includes('application/json')) {
        if (!env.FOLLOWUP_SECRET && !env.RECEPTIONIST_WEBHOOK_SECRET) return json({ error: 'Not authorized.' }, 401);
        if (!frontdeskSecret(request).some(value => secretMatches(value, env.FOLLOWUP_SECRET || env.RECEPTIONIST_WEBHOOK_SECRET))) return json({ error: 'Not authorized.' }, 401);
        const raw = await request.text();
        if (Buffer.byteLength(raw) > 30000) return json({ error: 'Too large.' }, 413);
        const input = JSON.parse(raw);
        if (input.action === 'due') return json(await due());
        if (input.action && !['schedule', 'notice'].includes(input.action)) return json({ error: 'Unknown action.' }, 400);
        const inquiryId = bounded(input.inquiry_id, 36);
        if (!/^[a-f0-9-]{36}$/.test(inquiryId)) return json({ error: 'An inquiry id is required.' }, 400);
        const inquiry = await getInquiry(inquiryId);
        if (!inquiry) return json({ error: 'Inquiry not found.' }, 404);
        // The plan is only usable once its approval link reaches the owner, so
        // who gets it is settled first and its delivery is recorded.
        let to;
        try { to = await owners(); } catch { return json({ error: 'The company record could not be read. Try again shortly.' }, 503); }
        if (!to.length) return json({ error: `${NO_OWNER_ADDRESS}. Add one in the company setup.` }, 409);
        const notify = async count => {
          const results = await Promise.allSettled(to.map(address => mail({ to: address, subject: `Follow-up plan for ${inquiry.name}`, body: `${count} follow-up step${count === 1 ? '' : 's'} ${count === 1 ? 'is' : 'are'} ready for approval.\n\nCustomer: ${inquiry.name} <${inquiry.email}>\n\nApprove or cancel each step:\n${link(inquiryId)}\n\nNothing is sent until you approve a step, and only when it is due.` })));
          if (!results.some(result => result.status === 'fulfilled' && result.value !== false)) return false;
          await db().execute(sql`UPDATE legacy_followup_steps SET notified=true WHERE inquiry_id=${inquiryId}::uuid AND status='draft' AND notified=false`);
          return true;
        };
        const failed = () => json({ error: 'The approval email could not be sent. Try again shortly.', inquiry_id: inquiryId }, 503);
        // A plan whose approval email never arrived gets that email again,
        // against the same steps; nothing new is made.
        const unnotified = async () => Number((await db().execute(sql`SELECT count(*)::int AS n FROM legacy_followup_steps WHERE inquiry_id=${inquiryId}::uuid AND status='draft' AND notified=false`)).rows[0]?.n || 0);
        const resend = async () => {
          const waiting = await unnotified();
          if (!waiting) return null;
          return await notify(waiting) ? json({ ok: true, inquiry_id: inquiryId, created: 0, noticeResent: true, waiting }) : failed();
        };
        if (input.action === 'notice') return await resend() || json({ ok: true, inquiry_id: inquiryId, created: 0, noticeResent: false });
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(inquiry.email)) return json({ error: 'The inquiry has no usable customer email.' }, 400);
        const steps = Array.isArray(input.steps) ? input.steps.slice(0, 5) : [];
        if (!steps.length) return json({ error: 'At least one follow-up step is required.' }, 400);
        const plan = [];
        for (const [index, step] of steps.entries()) {
          const subject = bounded(step.subject, 200), body = bounded(step.body, 4000), delay = Number(step.delay_days);
          if (!subject || body.length < 20 || !Number.isFinite(delay) || delay < 0 || delay > 30) return json({ error: `Step ${index + 1} needs a subject, a body of at least 20 characters, and a delay from 0 to 30 days.` }, 400);
          plan.push({ subject, body, due: new Date(now() + delay * 86400000).toISOString() });
        }
        // One plan at a time per inquiry: the check for a plan still running
        // and the new plan's steps are one transaction under a lock on the
        // inquiry, so two requests at once cannot both start a plan.
        const outcome = await db().transaction(async tx => {
          await tx.execute(sql`SELECT id FROM legacy_inquiries WHERE id=${inquiryId}::uuid FOR UPDATE`);
          const current = (await tx.execute(sql`SELECT status FROM legacy_followup_steps WHERE inquiry_id=${inquiryId}::uuid`)).rows;
          const count = status => current.filter(step => step.status === status).length;
          const active = { draft: count('draft'), moving: count('approved') + count('sending'), sent: count('sent') };
          if (active.draft || active.moving) return { active };
          for (const [index, step] of plan.entries()) await tx.execute(sql`INSERT INTO legacy_followup_steps(id,inquiry_id,step,subject,body,due_at,notified) VALUES (${randomUUID()}::uuid,${inquiryId}::uuid,${index + 1},${step.subject},${step.body},${step.due}::timestamptz,false)`);
          return { created: plan.length };
        });
        if (outcome.active) return await resend() || json({ error: 'This inquiry already has a follow-up plan running.', active: outcome.active }, 409);
        const created = outcome.created;
        if (!await notify(created)) return failed();
        return json({ ok: true, inquiry_id: inquiryId, created });
      }
      const form = await request.formData();
      const access = readOwnerToken(form.get('token'), env.RECEPTIONIST_SESSION_SECRET, now());
      if (!access || access.scope !== 'followups' || !/^[a-f0-9-]{36}$/.test(access.id || '')) return page('<h1>This link is not valid</h1>', 401);
      const inquiry = await getInquiry(access.id);
      if (!inquiry) return page('<h1>Inquiry not found</h1>', 404);
      const stepId = bounded(form.get('step'), 36), action = form.get('action');
      if (!/^[a-f0-9-]{36}$/.test(stepId) || !['approve', 'cancel', 'reopen'].includes(action)) return page('<h1>Unknown action</h1>', 400);
      if (action === 'reopen') {
        const reopened = await db().execute(sql`UPDATE legacy_followup_steps SET status='draft', approved_at=NULL WHERE id=${stepId}::uuid AND inquiry_id=${access.id}::uuid AND status='held' RETURNING id`);
        return view(inquiry, await stepsFor(access.id), form.get('token'), reopened.rows.length ? 'Step reopened as a draft. It is not sent until you approve it.' : 'That step was already handled.');
      }
      const status = action === 'approve' ? 'approved' : 'cancelled';
      // Compete atomically with the sender's approved -> sending claim. A stale
      // approval cannot reactivate a cancellation, and an in-flight send is final.
      const eligible = action === 'cancel' ? sql`status IN ('draft','approved')` : sql`status='draft'`;
      const claimed = await db().execute(sql`UPDATE legacy_followup_steps SET status=${status},approved_at=${action === 'approve' ? sql`now()` : sql`approved_at`},cleared_at=${action === 'approve' ? sql`CASE WHEN stop_reason IS NOT NULL THEN now() ELSE cleared_at END` : sql`cleared_at`},stop_reason=${action === 'approve' ? null : sql`stop_reason`} WHERE id=${stepId}::uuid AND inquiry_id=${access.id}::uuid AND ${eligible} RETURNING id`);
      if (!claimed.rows.length) return view(inquiry, await stepsFor(access.id), form.get('token'), 'That step was already handled.');
      try { await Promise.all((await owners()).map(to => mail({ to, subject: `Follow-up step ${status}: ${inquiry.name}`, body: `A step for ${inquiry.email} was ${status}. Nothing has been sent to the customer yet unless it was already due.` }))); } catch { /* the decision stands */ }
      return view(inquiry, await stepsFor(access.id), form.get('token'), action === 'approve' ? 'Step approved.' : 'Step cancelled.');
    } catch { return json({ error: 'The follow-up action could not be completed.' }, 500); }
  };
}
