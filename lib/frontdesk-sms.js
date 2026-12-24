import { sql } from 'drizzle-orm';
import { frontdeskSecret } from './frontdesk.js';
import { ownerNoticeAddresses } from './company-record.js';
import { createTexting, textingCompany } from './texting.js';
import { TEXTS, textKeyword, textingAllowed } from './texting-rules.js';
import { secretMatches } from './assistant.js';
const say = text => xml(text ? `<Message>${text.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}</Message>` : '');
// Links to pictures a customer texted, kept only when they are SignalWire's own addresses.
const pictures = input => {
 const count = Math.min(10, Math.max(0, Number.parseInt(input.get('NumMedia') || '0', 10) || 0));
 const links = Array.from({ length: count }, (_, i) => { try { const url = new URL(input.get(`MediaUrl${i}`) || ''); return url.protocol === 'https:' && !url.username && !url.password && (url.hostname === 'signalwire.com' || url.hostname.endsWith('.signalwire.com')) ? url.href : ''; } catch { return ''; } }).filter(Boolean);
 return { count, links };
};
const xml = body => new Response(`<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`, { headers: { 'Content-Type': 'text/xml', 'Cache-Control': 'no-store' } });
export function createFrontdeskSmsHandler({ getDb, mail, env = process.env, texting = createTexting({ getDb, env }) }) {
 let ready;
 const ensure = () => ready ||= getDb().execute(sql.raw(`CREATE TABLE IF NOT EXISTS legacy_frontdesk_sms (message_id text PRIMARY KEY, sender text NOT NULL, recipient text NOT NULL, body text NOT NULL, emailed boolean NOT NULL DEFAULT false, delivering boolean NOT NULL DEFAULT true, claimed_at timestamptz NOT NULL DEFAULT now(), received_at timestamptz NOT NULL DEFAULT now())`)).then(() => getDb().execute(sql.raw("ALTER TABLE legacy_frontdesk_sms ADD COLUMN IF NOT EXISTS emailed_to text[] NOT NULL DEFAULT '{}'"))).then(() => getDb().execute(sql.raw("ALTER TABLE legacy_frontdesk_sms ADD COLUMN IF NOT EXISTS media jsonb NOT NULL DEFAULT '[]'"))).then(() => getDb().execute(sql.raw('ALTER TABLE legacy_frontdesk_sms ENABLE ROW LEVEL SECURITY'))).catch(error => { ready = null; throw error; });
 return async request => {
  if (request.method !== 'POST') return Response.json({ error: 'POST required.' }, { status: 405 });
  if (!frontdeskSecret(request).some(value => secretMatches(value, env.RECEPTIONIST_WEBHOOK_SECRET))) return Response.json({ error: 'Not authorized.' }, { status: 401 });
  try {
   if (Number(request.headers.get('content-length') || 0) > 16000) return Response.json({ error: 'Too large.' }, { status: 413 });
   const raw = await request.text(); if (Buffer.byteLength(raw) > 16000) return Response.json({ error: 'Too large.' }, { status: 413 });
   const input = new URLSearchParams(raw);
   const sid = input.get('MessageSid') || input.get('SmsSid') || '', from = input.get('From') || '', to = input.get('To') || '', body = (input.get('Body') || '').trim().slice(0, 4000);
   const photos = pictures(input);
   if (!/^[A-Za-z0-9_-]{1,120}$/.test(sid) || !/^\+[1-9]\d{7,14}$/.test(from) || to !== env.FRONTDESK_SMS_FROM || (!body && !photos.count)) return Response.json({ error: 'Invalid inbound message.' }, { status: 400 });
   await ensure(); const db = getDb();
   const inserted = await db.execute(sql`INSERT INTO legacy_frontdesk_sms(message_id,sender,recipient,body,media) VALUES (${sid},${from},${to},${body},${JSON.stringify(photos.links)}::jsonb) ON CONFLICT DO NOTHING RETURNING message_id`);
   // A STOP counts from this moment, before any email is tried: it goes on the same record that
   // every customer text is checked against. The same text delivered twice is one entry.
   const keyword = textKeyword(body), standing = keyword === 'stop' || keyword === 'start' ? await texting.takeKeyword({ phone: from, keyword, ref: sid }) : '';
   if (!inserted.rows.length) {
    const claim = await db.execute(sql`UPDATE legacy_frontdesk_sms SET delivering=true,claimed_at=now() WHERE message_id=${sid} AND emailed=false AND (delivering=false OR claimed_at < now() - interval '5 minutes') RETURNING message_id`);
    if (!claim.rows.length) {
     const existing = (await db.execute(sql`SELECT emailed FROM legacy_frontdesk_sms WHERE message_id=${sid}`)).rows[0];
     if (!existing?.emailed) return Response.json({ error: 'Owner delivery is still pending. Retry later.' }, { status: 503 });
     return xml('');
    }
   }
   const delivered = (await db.execute(sql`SELECT emailed_to FROM legacy_frontdesk_sms WHERE message_id=${sid}`)).rows[0].emailed_to;
   const pending = (await ownerNoticeAddresses({ getDb, env })).filter(address => !delivered.includes(address));
   const company = await textingCompany({ getDb, env }).catch(() => ({ name: '', phone: '' }));
   const pictureLines = photos.count ? `\n\nPictures sent: ${photos.count}.${photos.links.length ? `\n${photos.links.join('\n')}` : ' Open the message in SignalWire to see them.'}` : '';
   const deliveries = await Promise.allSettled(pending.map(async address => {
    await mail({ to: address, subject: `New text lead from ${from}`, body: `Customer text received at the ${company.name ? `${company.name} ` : ''}front desk.\nFrom: ${from}\nMessage id: ${sid}\n\n${body || '(No words, only pictures.)'}${pictureLines}\n\n${keyword === 'stop' ? 'They asked for no more texts, and none will be sent.\n\n' : ''}No appointment has been reserved. Reply or call the customer after review.` });
    await db.execute(sql`UPDATE legacy_frontdesk_sms SET emailed_to=array_append(emailed_to,${address}) WHERE message_id=${sid} AND NOT (${address}=ANY(emailed_to))`);
   }));
   const done = deliveries.every(result => result.status === 'fulfilled');
   await db.execute(sql`UPDATE legacy_frontdesk_sms SET emailed=${done},delivering=false WHERE message_id=${sid}`);
   if (!done) return Response.json({ error: 'Message saved; owner delivery incomplete. Retry later.' }, { status: 503 });
   // Registration controls the reply, not whether incoming leads can be saved.
   // SignalWire requires the application to honor opt-outs. Every incoming
   // control word is already persisted above, even if owner delivery needs retry.
   if (env.FRONTDESK_CUSTOMER_SMS_ENABLED !== 'true') return xml('');
   if (keyword) {
    // STOP, START and HELP are answered in the company's own words once its registration is approved.
    if (!textingAllowed(env) || !company.name) return xml('');
    if (keyword === 'stop') return say(TEXTS.stopped(company.name));
    if (keyword === 'help') return say(TEXTS.help(company.name, company.phone));
    return say(standing === 'given' ? TEXTS.restarted(company.name) : TEXTS.notStarted(company.name, company.phone));
   }
   if (!company.name || await texting.consentState(from) === 'withdrawn') return xml('');
   // Read the latest control after owner notification: a STOP received while
   // that email was pending must suppress this reply too. Retries do not change
   // received_at, so replaying an old START cannot undo a newer STOP.
   const control = (await db.execute(sql`SELECT lower(btrim(body)) AS keyword FROM legacy_frontdesk_sms
    WHERE sender=${from} AND recipient=${to}
    AND lower(btrim(body)) IN ('stop','stopall','unsubscribe','cancel','end','quit','revoke','opt out','start','unstop')
    ORDER BY received_at DESC, CASE WHEN lower(btrim(body)) IN ('start','unstop') THEN 1 ELSE 0 END ASC, message_id DESC LIMIT 1`)).rows[0];
   if (control && !['start', 'unstop'].includes(control.keyword)) return xml('');
   return say(TEXTS.received(company.name));
  } catch { return Response.json({ error: 'Text could not be processed.' }, { status: 500 }); }
 };
}
