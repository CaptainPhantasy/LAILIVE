import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { submittedByVisitor } from './concierge/store.js';
import { z } from 'zod';
import { HttpError, parse } from './concierge/contracts.js';
import { ownerEmail } from './concierge/config.js';
import { loadCompanyRecord, ownerFacts, ownerNoticeAddresses, verifiedOwnerFacts } from './company-record.js';
import { brandedNotice } from './stationery/email.js';
import { emailTheme } from './stationery/owner-documents.js';
import { loadBrand, ownDeployment } from './brand.js';
import { getDb as connectedDb } from './concierge/database.js';
import { gatherDigestNotes } from './digest-notes.js';
import { markedIds, NOT_A_LEAD, SPAM_CALL } from './owner-mark-filters.js';
import { leadSourcesFor, sourceLine, moneyBySource, sourceReportLines } from './lead-source.js';
import { NOTIFICATION_SETTINGS, readOwnerSetting } from './owner-settings.js';

// The site assistant (an ElevenLabs agent on the website and phone) reports
// escalations here. Every email goes to the owner only: the recipient defaults to
// the single address in concierge/config.js and can only be changed by another
// server module in this repository, never by the agent, a caller or a visitor.
export const OWNER_TIME_ZONE = 'America/Indiana/Indianapolis';
const rows = result => result.rows;
const text = max => z.string().trim().max(max);

export const notifyInput = z.object({
  kind: z.enum(['contact_request', 'unanswered_question']),
  channel: z.enum(['web', 'phone']).default('web'),
  visitor_name: text(120).default(''),
  contact: text(200).default(''),
  question: text(1000).default(''),
  summary: text(2000).default(''),
  conversation_id: text(100).default(''),
}).strict().refine(input => input.question || input.summary, 'Include the question or a short summary.');

const STOP = new Set('a an and are be can do does for from have how i if in is it me my of on or our please should so that the this to we what when where which who why will with you your'.split(' '));
export function questionTokens(value) {
  return [...new Set(String(value).toLowerCase().replace(/[^a-z0-9$ ]+/g, ' ').split(/\s+/)
    .filter(word => word && !STOP.has(word)).map(word => word.length <= 3 ? word : word.replace(/ies$/, 'y').replace(/ing$/, '').replace(/(?<!s)s$/, '')))].sort();
}
// Two questions count as the same when most of their meaningful words match.
export function similarQuestions(a, b) {
  const x = questionTokens(a), y = questionTokens(b);
  if (!x.length || !y.length) return false;
  if (x.join(' ') === y.join(' ')) return true;
  const shared = x.filter(word => y.includes(word)).length;
  return Math.min(x.length, y.length) >= 2 && shared / new Set([...x, ...y]).size >= 0.5;
}

export function localParts(date, timeZone = OWNER_TIME_ZONE) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(date).map(p => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}
export function digestSlot(now) {
  const { hour } = localParts(now);
  return hour === 12 ? 'noon' : hour === 18 ? 'evening' : null;
}
// Noon covers since the previous 6 pm update; 6 pm covers since noon.
export const digestSince = (now, slot) => new Date(now.getTime() - (slot === 'noon' ? 18 : 6) * 3600000);

const when = date => new Date(date).toLocaleString('en-US', { timeZone: OWNER_TIME_ZONE, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const line = (label, value) => value ? `${label}: ${value}` : null;

export function composeAlert(event, related = [], place = {}) {
  const { site = 'legacyai.space', company = 'Legacy AI' } = place;
  const trending = related.length > 0;
  const who = event.visitor_name || 'A visitor';
  const subject = trending ? `Trending question on ${site || 'your website'}: "${event.question.slice(0, 70)}"`
    : event.kind === 'contact_request' ? `${who} wants to reach you (${event.channel === 'phone' ? 'phone' : 'website'})`
    : `The site assistant couldn't answer a question (${event.channel === 'phone' ? 'phone' : 'website'})`;
  const body = [
    trending ? `${related.length + 1} people asked the assistant this today and it had no answer:` : event.kind === 'contact_request' ? 'Someone asked the site assistant to put them in touch with you.' : 'The site assistant could not answer this from the website content.',
    '',
    ...[line('Question', event.question), line('Name', event.visitor_name), line('Contact', event.contact), line('Channel', event.channel === 'phone' ? 'Phone call' : 'Website chat'), line('Summary', event.summary), line('Conversation', event.conversation_id)].filter(Boolean),
    ...(trending ? ['', 'Earlier today:', ...related.map(r => `- ${when(r.created_at)}: ${r.question}${r.contact ? ` (${r.contact})` : ''}`), '', 'Adding the answer to the website or the assistant\'s knowledge base would cover it next time.'] : []),
    '', `Sent ${when(new Date())} by ${company ? `the ${company}` : 'your'} site assistant. Only you receive these messages.`,
  ];
  return { subject, body: body.join('\n') };
}

export function composeDigest({ slot, since, now, events = [], visitors = [], inquiries = [], quotes = [], conversations = null, notes = [], sources = [], place = {} }) {
  const { site = 'legacyai.space', company = 'Legacy AI' } = place;
  const label = slot === 'noon' ? 'Noon' : '6 pm';
  const contactRequests = events.filter(e => e.kind === 'contact_request'), unanswered = events.filter(e => e.kind === 'unanswered_question');
  const section = (title, items) => items.length ? ['', `${title} (${items.length})`, ...items] : [];
  const body = [
    `${label} update for ${site || company || 'your company'} — ${when(since)} to ${when(now)}.`,
    ...section('People who asked to reach you', contactRequests.map(e => `- ${when(e.created_at)} · ${e.visitor_name || 'No name given'}${e.contact ? ` · ${e.contact}` : ''} · ${e.channel === 'phone' ? `phone${e.source ? `, dialled ${e.source.label}` : ''}` : 'web'}: ${e.question || e.summary}`)),
    ...section('Questions the assistant could not answer', unanswered.map(e => `- ${when(e.created_at)} · ${e.channel === 'phone' ? 'phone' : 'web'}: ${e.question || e.summary}`)),
    ...section('New inquiries from the site', inquiries.map(i => `- ${when(i.created_at)} · ${i.name}${i.company ? ` (${i.company})` : ''} · ${i.email}: ${String(i.message).replace(/\s+/g, ' ').slice(0, 220)}${i.source === undefined ? '' : ` · Came from: ${sourceLine(i.source)}`}`)),
    // Quotes the owner sent are reported as their own activity: they are not inquiries
    // from the site and do not add to the items that need a look.
    ...section('Quotes you sent', quotes.map(q => `- ${when(q.created_at)} · ${[`${q.name}${q.company ? ` (${q.company})` : ''}`.trim(), q.email].filter(Boolean).join(' · ')}: ${String(q.message).replace(/\s+/g, ' ').slice(0, 220)}`)),
    ...section('Visitors who shared contact details', visitors.map(v => `- ${when(v.last_seen)} · ${(v.identifiers || []).map(i => i.value).filter(Boolean).slice(0, 4).join(', ') || 'details on file'} · pages: ${(v.pages || []).slice(-4).join(', ')}`)),
    ...(conversations ? section('Assistant conversations (web and phone)', conversations.map(c => `- ${when(c.start_time_unix_secs * 1000)} · ${Math.round((c.call_duration_secs || 0) / 60 * 10) / 10} min · ${c.call_summary_title || c.status || 'conversation'}`)) : []),
    ...(!events.length && !inquiries.length && !quotes.length && !visitors.length && !(conversations?.length) ? ['', 'Quiet stretch: no escalations, inquiries, shared contact details or assistant conversations.'] : []),
    // Leads and paid invoices in this stretch, by where they came from (lib/lead-source.js).
    ...(sources.length ? ['', 'Where leads and money came from, this stretch', ...sources.map(line => `- ${line}`), '("Not traced" means no recorded link, not zero. Nothing is estimated.)'] : []),
    ...(notes.length ? ['', 'Notes', ...notes.map(n => `- ${n}`)] : []),
    '', `Sent by ${company ? `the ${company}` : 'your'} site assistant. Only you receive these updates.`,
  ];
  const count = contactRequests.length + unanswered.length + inquiries.length;
  return { subject: `${label} update: ${count ? `${count} item${count === 1 ? '' : 's'} need a look` : 'quiet'} · ${site || company || 'your company'}`, body: body.join('\n') };
}

// "PSI <mail@psi.example>": the address as set, the company's own name in front of it.
const inTheNameOf = (name, configured) => {
  const address = /<([^<>\s]+@[^<>\s]+)>/.exec(configured)?.[1] || String(configured).trim();
  const display = String(name || '').replace(/["<>\\,;:@]/g, '').replace(/\s+/g, ' ').trim();
  return display ? `${display} <${address}>` : String(configured).trim();
};
export function createOwnerMailer({ env = process.env, fetcher = fetch, getDb = connectedDb } = {}) {
 // Douglas's alerts go to the fixed owner address. A caller may name one of the
 // owner's own addresses (the front desk reports to two of them), but an address
 // taken from a visitor, a caller or an agent is never used. The one customer-facing
 // send is the owner's explicit document approval, which emails the address the owner
 // approved in the review view.
 // Every message carries its plain-text body and a branded HTML page; a caller
 // may supply its own page (customer documents do) and one attachment by URL,
 // which the email step fetches and attaches. `attachments` carries files by their
 // own bytes (base64), for mail built from the database (the books package); those
 // go through Resend only, because the webhook fallback cannot carry a file's bytes.
 // `to` may list several of the owner's own addresses: they get one email
 // between them, which counts once against the daily sending limit.
 // With RESEND_API_KEY set, mail goes out through Resend from RESEND_FROM
 // (darla@legacyai.space by default); the Zapier webhook stays as the fallback
 // when Resend refuses a message or is not configured.
  // Unaddressed owner notices: Legacy AI's sign-in address on its own deployment, a client's own
  // first address on theirs.
  const ownerDefault = async () => own ? ownerEmail : (await ownerNoticeAddresses({ getDb, env }))[0];
  const gatewayPattern = /@(vtext\.com|vzwpix\.com|txt\.att\.net|mms\.att\.net|tmomail\.net|messaging\.sprintpcs\.com|msg\.fi\.google\.com|mymetropcs\.com|sms\.myboostmobile\.com|email\.uscc\.net)$/i;
  // A client's deployment speaks as the client: its name, colors and logo from its own record,
  // read at most once a minute. Nothing on it is ever sent in Legacy AI's name.
  const own = ownDeployment(env);
  let look, lookAt = 0;
  const brand = async () => {
    if (own) return undefined;
    if (!look || Date.now() - lookAt > 60000) { look = await loadBrand({ getDb, env }); lookAt = Date.now(); }
    return look;
  };
  // Practice mode, for a company being set up: with TEST_MAIL_TO set, every message goes to
  // that one address instead, and its subject says who it was for. No customer is written to.
  const practice = String(env.TEST_MAIL_TO || '').trim();
  const sendOne = async ({ subject: written, body, to, replyTo, html, attachment, attachments, idempotencyKey, from: sender }) => {
    const intended = (Array.isArray(to) ? to : [to]).map(value => String(value || '').trim()).filter(Boolean);
    const subject = practice && !intended.every(value => value.toLowerCase() === practice.toLowerCase()) ? `[Practice, for ${intended.join(', ')}] ${written}` : written;
    if (practice && intended.length) to = practice;
    const recipients = (Array.isArray(to) ? to : [to]).map(value => String(value || '').trim()).filter(Boolean);
    if (!recipients.length) throw new Error('No recipient was given.');
    // A preview or development deployment never emails anyone but Douglas:
    // a test run there can only reach his own addresses, never a customer.
    if (env.VERCEL_ENV && env.VERCEL_ENV !== 'production') {
      const allowed = new Set([ownerEmail, ...await ownerNoticeAddresses({ env })].map(value => String(value || '').trim().toLowerCase()).filter(Boolean));
      const outside = recipients.filter(value => !allowed.has(value.toLowerCase()));
      if (outside.length) throw new Error(`A ${env.VERCEL_ENV} deployment emails only the owner's own addresses; ${outside.length} other recipient${outside.length === 1 ? ' was' : 's were'} refused.`);
    }
    const company = await brand();
    // Email-to-text gateways (a phone number at a carrier domain) take plain text only.
    const textGateway = recipients.some(value => gatewayPattern.test(value));
    if (textGateway && recipients.length > 1) throw new Error('A text gateway address is sent on its own.');
    const page = textGateway ? '' : html || (own || company?.name) && brandedNotice({ subject: written, body, origin: env.FRONTDESK_PUBLIC_ORIGIN || 'https://legacyai.space', theme: emailTheme(company, env.FRONTDESK_PUBLIC_ORIGIN || 'https://legacyai.space') }) || '';
    const fileUrl = !textGateway && attachment?.url && /^https:\/\//i.test(attachment.url) ? attachment.url : '';
    const fileName = attachment?.filename || 'document.pdf';
    const carried = textGateway ? [] : (Array.isArray(attachments) ? attachments : []).filter(file => file?.filename && typeof file.content === 'string' && file.content).map(file => ({ filename: String(file.filename).slice(0, 200), content: file.content }));
    if (carried.length && !env.RESEND_API_KEY) throw new Error('Mail with attached files needs the Resend mail service, which is not configured.');
    const url = env.OWNER_NOTIFY_WEBHOOK_URL;
    const webhookReady = typeof url === 'string' && /^https:\/\//i.test(url.trim());
    if (env.RESEND_API_KEY) {
      // A caller may send in a client company's name (the monthly report does).
      // A client's own mail says who it is from: its name, over the address set for it.
      if (!own && !sender && !env.RESEND_FROM) throw new Error('RESEND_FROM is not set, so there is no address this company sends from. Nothing was sent.');
      const from = sender || (own ? env.RESEND_FROM || 'Darla at Legacy AI <darla@legacyai.space>' : inTheNameOf(company?.name, env.RESEND_FROM));
      const payload = { from, to: recipients, subject, text: body, ...(page ? { html: page } : {}), ...(replyTo ? { reply_to: replyTo } : {}), ...(fileUrl || carried.length ? { attachments: [...(fileUrl ? [{ path: fileUrl, filename: fileName }] : []), ...carried] } : {}) };
      // The same message retried within a day is sent once.
      // A caller that may retry the same message passes a stable key for it
      // (its links are re-signed on each try, so the payload cannot be the key).
      // Without one, each call is its own message.
      const key = idempotencyKey ? createHash('sha256').update(`key:${idempotencyKey}`).digest('hex').slice(0, 48) : '';
      // A timeout leaves the outcome unknown, so it is not retried through the
      // webhook; the caller's own retry reuses the idempotency key.
      const response = await fetcher('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) }, body: JSON.stringify(payload), signal: AbortSignal.timeout(15000) });
      if (response.ok) return true;
      if (response.status === 409) {
        // The key was used before: either that send is still running (try
        // again later, through Resend only) or it already went out.
        const reason = String((await response.json().catch(() => ({})))?.name || '');
        if (reason === 'concurrent_idempotent_requests') throw new Error('Resend is still sending this message.');
        return true;
      }
      if (!webhookReady || carried.length) throw new Error(`Resend returned ${response.status}.`);
      console.warn(JSON.stringify({ event: 'resend_refused_using_webhook', status: response.status }));
    }
    if (!webhookReady) throw new Error('OWNER_NOTIFY_WEBHOOK_URL is not configured as an HTTPS address.');
    const attached = fileUrl ? { attachment_url: fileUrl, attachment_name: fileName } : {};
    const response = await fetcher(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ to: recipients.join(', '), subject, body, ...(page ? { html: page } : {}), ...attached, ...(replyTo ? { replyTo } : {}) }), signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error(`Owner email webhook returned ${response.status}.`);
    return true;
  };
  // An owner's list may hold ordinary mailboxes and a carrier text gateway. The
  // mailboxes share one email; each gateway gets its own plain-text copy, so a
  // gateway on the list never stops the mailboxes from being told. The notice
  // counts as delivered when any of those sends went out; one that failed is
  // logged. Each send keeps a stable key of its own, so a retry stays single.
  return async message => {
    const recipients = (Array.isArray(message.to) ? message.to : [message.to ?? await ownerDefault()]).map(value => String(value || '').trim()).filter(Boolean);
    const gateways = recipients.filter(value => gatewayPattern.test(value));
    if (!gateways.length || recipients.length === 1) return sendOne({ ...message, to: recipients });
    const mailboxes = recipients.filter(value => !gatewayPattern.test(value));
    const groups = [...(mailboxes.length ? [mailboxes] : []), ...gateways.map(value => [value])];
    let delivered = 0, firstError, mailboxFailed = false;
    for (const group of groups) {
      try { await sendOne({ ...message, to: group, ...(message.idempotencyKey ? { idempotencyKey: `${message.idempotencyKey}:${group.join(',').toLowerCase()}` } : {}) }); delivered++; }
      catch (error) { firstError ||= error; if (!gatewayPattern.test(group[0])) mailboxFailed = true; console.warn(JSON.stringify({ event: 'owner_mail_group_failed', gateway: gatewayPattern.test(group[0]), message: String(error?.message || error).slice(0, 120) })); }
    }
    // A gateway copy is text only. A message that carries files (the books package) is not
    // delivered until the mailboxes have it, so a failed mailbox send is retried.
    const carriesFiles = (Array.isArray(message.attachments) && message.attachments.length > 0) || Boolean(message.attachment);
    if (!delivered || (mailboxFailed && carriesFiles)) throw firstError;
    return true;
  };
}

export function createAssistantStore(db) {
  let ready;
  // Keeps the feature working before the migration is applied by hand.
  const ensure = () => ready ||= db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS legacy_assistant_events (id uuid PRIMARY KEY, kind text NOT NULL CHECK (kind IN ('contact_request','unanswered_question')), channel text NOT NULL DEFAULT 'web' CHECK (channel IN ('web','phone')), visitor_name text NOT NULL DEFAULT '', contact text NOT NULL DEFAULT '', question text NOT NULL DEFAULT '', summary text NOT NULL DEFAULT '', conversation_id text NOT NULL DEFAULT '', emailed boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now())`)).catch(error => { ready = null; throw error; });
  return {
    async saveEvent(e) {
      await ensure();
      const id = randomUUID();
      const row = rows(await db.execute(sql`INSERT INTO legacy_assistant_events(id,kind,channel,visitor_name,contact,question,summary,conversation_id) VALUES (${id}::uuid,${e.kind},${e.channel},${e.visitor_name},${e.contact},${e.question},${e.summary},${e.conversation_id}) RETURNING *`))[0];
      return row;
    },
    async markEmailed(id) { await db.execute(sql`UPDATE legacy_assistant_events SET emailed=true WHERE id=${id}::uuid`); },
    async eventsSince(since) { await ensure(); return rows(await db.execute(sql`SELECT * FROM legacy_assistant_events WHERE created_at >= ${since.toISOString()}::timestamptz ORDER BY created_at LIMIT 200`)); },
    async visitorsSince(since) { return rows(await db.execute(sql`SELECT identifiers,pages,last_seen FROM legacy_visitor_contacts WHERE last_seen >= ${since.toISOString()}::timestamptz ORDER BY last_seen DESC LIMIT 50`)); },
    async inquiriesSince(since) { return rows(await db.execute(sql`SELECT i.id,i.created_at,i.message,c.name,c.email,c.company FROM legacy_inquiries i JOIN legacy_contacts c ON c.id=i.contact_id WHERE ${submittedByVisitor} AND i.created_at >= ${since.toISOString()}::timestamptz ORDER BY i.created_at DESC LIMIT 50`)); },
    // The records kept for quotes the owner sent (written quotes and photo quotes).
    async quotesSince(since) { return rows(await db.execute(sql`SELECT i.created_at,i.message,c.name,c.email,c.company FROM legacy_inquiries i JOIN legacy_contacts c ON c.id=i.contact_id WHERE NOT ${submittedByVisitor} AND i.created_at >= ${since.toISOString()}::timestamptz ORDER BY i.created_at DESC LIMIT 50`)); },
  };
}

export async function listAgentConversations({ env = process.env, fetcher = fetch, since }) {
  const apiKey = env.ELEVENLABS_API_KEY || env.ElevenLabs_API_Key;
  if (!apiKey || !env.ELEVENLABS_AGENT_ID) return null;
  const url = new URL('https://api.elevenlabs.io/v1/convai/conversations');
  url.searchParams.set('agent_id', env.ELEVENLABS_AGENT_ID);
  url.searchParams.set('call_start_after_unix', String(Math.floor(since.getTime() / 1000)));
  url.searchParams.set('page_size', '100');
  const response = await fetcher(url, { headers: { 'xi-api-key': apiKey }, signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error(`ElevenLabs returned ${response.status}.`);
  return (await response.json()).conversations || [];
}

// Shared by every owner-only endpoint that takes a secret in a header or a URL,
// so the comparison stays constant time everywhere it is used.
export function secretMatches(given, expected) {
  if (!expected || typeof given !== 'string') return false;
  const a = createHash('sha256').update(given).digest(), b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}
const json = (value, status = 200) => Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
const safe = value => typeof value === 'string' && /^[A-Za-z0-9_:. -]{1,120}$/.test(value) ? value : undefined;

export function createAssistantHandlers({ getDb, getStore, mail, env = process.env, fetcher = fetch, now = () => new Date() }) {
  const store = () => createAssistantStore(getDb());
  // A provisioned company's alerts and digests go to the notification addresses on
  // its record, as one email between them. With no record the mailer's own default
  // (Legacy AI's owner address) applies, exactly as before.
  const ownerWord = ownDeployment(env) ? 'Douglas' : 'The owner';
  // The website and company an alert names; nothing here on Legacy AI's own, which keeps its words.
  const place = async () => { if (ownDeployment(env)) return {}; const look = await loadBrand({ getDb, env }); return { site: look.domain || '', company: look.name || '' }; };
  const ownerRecipients = async () => {
    const record = await loadCompanyRecord({ getDb, env });
    // A record that could not be read throws here: the alert stays saved for
    // the next update and the digest run fails so the schedule tries again.
    const facts = verifiedOwnerFacts(record);
    return record.source === 'record' ? { to: facts.addresses } : {};
  };
  return {
    notify: async request => {
      try {
        if (request.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
        if (!secretMatches(request.headers.get('x-assistant-secret'), env.ASSISTANT_TOOL_SECRET)) throw new HttpError(401, 'Not authorized.');
        if (Number(request.headers.get('content-length') || 0) > 16000) throw new HttpError(413, 'Too large.');
        let body; try { body = JSON.parse(await request.text()); } catch { throw new HttpError(400, 'Invalid JSON request.'); }
        const input = parse(notifyInput, body);
        const time = now(), { date } = localParts(time), expiresAt = new Date(time.getTime() + 2 * 86400000).toISOString();
        // Emailing the owner is the core job; logging and trend detection need the
        // database and are skipped (not fatal) when it is unavailable.
        let saved = { ...input, id: null, created_at: time.toISOString() }, related = [], events = null;
        try {
          // A public agent can be talked into repeat calls; cap the owner's inbox.
          await getStore().consumeLimits([{ key: `assistant-notify:${date}`, limit: 60, expiresAt }]);
          events = store(); saved = await events.saveEvent(input);
        } catch (error) {
          if (error instanceof HttpError && error.status === 429) throw error;
          events = null; console.error('legacy_assistant_store_unavailable', { name: safe(error?.name) });
        }
        if (events && input.kind === 'unanswered_question' && input.question) {
          try {
            const today = (await events.eventsSince(new Date(time.getTime() - 26 * 3600000)))
              .filter(e => e.id !== saved.id && e.kind === 'unanswered_question' && localParts(new Date(e.created_at)).date === date && similarQuestions(e.question, input.question));
            if (today.length) {
              // Key on the day's first matching question so rephrasings share one alert.
              const key = today.reduce((first, e) => new Date(e.created_at) < new Date(first.created_at) ? e : first).id;
              try { await getStore().consumeLimits([{ key: `assistant-trend:${date}:${key}`, limit: 1, expiresAt }]); related = today; }
              catch (error) { if (!(error instanceof HttpError && error.status === 429)) throw error; }
            }
          } catch (error) { console.error('legacy_assistant_trend_unavailable', { name: safe(error?.name) }); }
        }
        let notified = false;
        try { await mail({ ...composeAlert(saved, related, await place()), ...(await ownerRecipients()) }); notified = true; if (events && saved.id) await events.markEmailed(saved.id).catch(() => {}); }
        catch (error) { console.error('legacy_assistant_mail_failure', { message: safe(error?.message) }); }
        return json({ saved: true, notified, trending: related.length > 0, message: notified ? `${ownerWord} has been sent a message.` : saved.id ? `The message was saved for ${ownerWord === 'Douglas' ? 'Douglas and will appear in his next update' : 'the owner and will appear in the next update'}.` : 'The message could not be delivered. Use the direct email tool.' });
      } catch (error) {
        if (error instanceof HttpError) return json({ error: error.message }, error.status);
        console.error('legacy_assistant_notify_failure', { name: safe(error?.name) });
        return json({ error: 'Could not record this message.' }, 503);
      }
    },
    digest: async request => {
      try {
        if (!['GET', 'POST'].includes(request.method)) throw new HttpError(405, 'Method not allowed.');
        if (!secretMatches(request.headers.get('authorization')?.replace(/^Bearer /, ''), env.CRON_SECRET)) throw new HttpError(401, 'Not authorized.');
        const url = new URL(request.url), time = now(), force = url.searchParams.get('force') === '1';
        const slot = force ? (url.searchParams.get('slot') === 'noon' ? 'noon' : 'evening') : digestSlot(time);
        if (!slot) return json({ skipped: 'Not a digest hour in Indianapolis time.' });
        const { date } = localParts(time), since = digestSince(time, slot), notes = [];
        if (!force) {
          try {
            if ((await readOwnerSetting(getDb(), NOTIFICATION_SETTINGS.digest, 'on')) === 'off') return json({ skipped: 'Daily updates are turned off in the owner workspace.' });
          } catch { /* an unreadable setting must not stop the scheduled update */ }
          try { await getStore().consumeLimits([{ key: `digest:${date}:${slot}`, limit: 1, expiresAt: new Date(time.getTime() + 2 * 86400000).toISOString() }]); }
          catch (error) { if (error instanceof HttpError && error.status === 429) return json({ skipped: 'Already sent.' }); throw error; }
        }
        const events = store();
        const attempt = async (label, task, fallback) => { try { return await task(); } catch (error) { notes.push(`${label} could not be read this time (${safe(error?.message) || 'error'}).`); return fallback; } };
        const [allEvents, visitors, allInquiries, quotes, conversations] = await Promise.all([
          attempt('Assistant escalations', () => events.eventsSince(since), []),
          attempt('Visitor contacts', () => events.visitorsSince(since), []),
          attempt('Inquiries', () => events.inquiriesSince(since), []),
          attempt('Sent quotes', () => events.quotesSince(since), []),
          attempt('Assistant conversations', () => listAgentConversations({ env, fetcher, since }), null),
        ]);
        // What the owner already marked Not a lead or Spam in the workspace is left out.
        const notLeads = await attempt('Your workspace choices', () => markedIds(getDb(), 'inquiry', allInquiries.map(inquiry => inquiry.id), NOT_A_LEAD), new Set());
        const spam = await attempt('Your workspace choices', () => markedIds(getDb(), 'call', allEvents.map(event => event.id), SPAM_CALL), new Set());
        const inquiries = allInquiries.filter(inquiry => !notLeads.has(String(inquiry.id)));
        const assistantEvents = allEvents.filter(event => !spam.has(String(event.id)));
        if (notLeads.size || spam.size) notes.push(`Left out because you marked ${[notLeads.size ? `${notLeads.size} ${notLeads.size === 1 ? 'inquiry' : 'inquiries'} Not a lead` : '', spam.size ? `${spam.size} ${spam.size === 1 ? 'call' : 'calls'} Spam` : ''].filter(Boolean).join(' and ')} in your workspace.`);
        notes.push(...await attempt('Draft and record notes', () => gatherDigestNotes(getDb(), { since, now: time }), []));
        if (conversations === null && !notes.some(n => n.startsWith('Assistant conversations'))) notes.push('Add ELEVENLABS_API_KEY (or ElevenLabs_API_Key) in Vercel to include every assistant conversation, not just escalations.');
        // Each inquiry with where it came from, each call with the line that was dialled, and the
        // stretch's leads and paid invoices by source. A fault here leaves the digest as it was.
        const inquirySources = await leadSourcesFor(getDb(), 'inquiry', inquiries.map(inquiry => inquiry.id).filter(Boolean));
        const callSources = await leadSourcesFor(getDb(), 'call', assistantEvents.map(event => event.conversation_id).filter(Boolean));
        const sourced = inquiries.map(inquiry => ({ ...inquiry, source: inquirySources.get(String(inquiry.id)) || null }));
        const called = assistantEvents.map(event => ({ ...event, ...(callSources.get(String(event.conversation_id)) ? { source: callSources.get(String(event.conversation_id)) } : {}) }));
        const sources = await attempt('Lead sources', async () => sourceReportLines(await moneyBySource(getDb(), { start: since, end: time })), []);
        const message = composeDigest({ slot, since, now: time, events: called, visitors, inquiries: sourced, quotes, conversations, notes, sources, place: await place() });
        const recipients = await ownerRecipients();
        if (recipients.to && !recipients.to.length) return json({ skipped: 'No owner address on the company record.' });
        await mail({ ...message, ...recipients });
        return json({ sent: true, slot, subject: message.subject });
      } catch (error) {
        if (error instanceof HttpError) return json({ error: error.message }, error.status);
        console.error('legacy_digest_failure', { name: safe(error?.name), message: safe(error?.message) });
        return json({ error: 'The digest could not be sent.' }, 503);
      }
    },
  };
}
