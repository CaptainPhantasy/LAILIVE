import { loadCompanyRecord, companyBrand } from './company-record.js';
import { bookOnline } from './brand.js';
import { readTextHours, textingCompany } from './texting.js';
import { DEFAULT_HOURS, consentWording, hourLabel } from './texting-rules.js';

// The texting terms a person can read before agreeing to texts, in the company's own name.
// The page is written on the server, so it reads the same with or without scripts: the phone
// carriers' reviewers open it when a company registers to text its customers.
const esc = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const TERMS_PATH = '/texting-terms/';
export const PRIVACY_PATH = `${TERMS_PATH}#privacy`;

export function renderTextingTerms({ name, phone, color = '#1f3d33', hours = DEFAULT_HOURS, booking = true }) {
  const company = esc(name), tel = String(phone || '').replace(/\D/g, '');
  const reach = phone ? `call <a href="tel:${tel.length === 10 ? `+1${tel}` : `+${tel}`}">${esc(phone)}</a>` : 'use the contact details on our website';
  const brand = /^#[0-9a-f]{3,8}$/i.test(color) ? color : '#1f3d33';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>Texting terms · ${company}</title>
  <meta name="description" content="What texts ${company} sends, how you agree to them, and how to stop them.">
  <link rel="icon" href="data:,">
  <link rel="stylesheet" href="/fonts/inter.css">
  <link rel="stylesheet" href="/book/book.css">
  <link rel="stylesheet" href="/book/terms.css">
  <style>:root{--brand:${brand}}</style>
</head>
<body class="terms">
  <main class="terms-shell">
    <header class="terms-top">
      <p class="eyebrow">Texting terms</p>
      <h1>${company}</h1>
      <p class="sub">What we text you about, and how to stop it at any time.</p>
    </header>
    <aside class="terms-short" aria-labelledby="short-title">
      <h2 id="short-title">The short version</h2>
      <dl>
        <dt>To stop</dt><dd>Reply STOP</dd>
        <dt>For help</dt><dd>Reply HELP${phone ? `, or ${reach}` : ''}</dd>
        <dt>To restart</dt><dd>Reply START</dd>
        <dt>Cost</dt><dd>Message and data rates may apply</dd>
      </dl>
    </aside>
    <div class="terms-body">
      <section><h2>What we send</h2>
        <p>${company} appointment and service texts: a confirmation when you book, a note when we are on the way, and replies about work you asked us about. We do not send advertising under this agreement.</p></section>
      <section><h2>How you agree</h2>
        <p>${booking ? 'On our <a href="/book/">Book Online page</a>, you type your phone number and tick a box beside it. The box starts empty, and you can book without it.' : 'You type your phone number yourself and tick a box beside it. The box starts empty, and our work for you never depends on it.'} It says:</p>
        <blockquote>${esc(consentWording(name))}</blockquote>
        <p>We keep a record of the number, the time and these exact words.</p></section>
      <section><h2>How often</h2>
        <p>Message frequency varies with your appointments, usually one to four texts for each one. We send them between ${hourLabel(hours.opens)} and ${hourLabel(hours.closes)} Indiana time.</p></section>
      <section><h2>What it costs</h2>
        <p>We do not charge for texts. Message and data rates may apply under your phone plan.</p></section>
      <section><h2>How to stop or get help</h2>
        <p>Reply STOP to any text and we stop. You get one last text saying so. Reply START if you change your mind. Reply HELP, or ${reach}, for help.</p>
        <p>Phone carriers are not responsible for texts that arrive late or not at all.</p></section>
      <section id="privacy"><h2>Privacy</h2>
        <p>When you book, we keep your name, email, phone number and what you told us you need, to do the work and to contact you about it. If you agree to texts, we also keep that agreement and the texts between us.</p>
        <p>We do not sell or share your mobile number, or your agreement to be texted, with third parties or affiliates for their marketing. The company that carries our texts handles your number only to deliver them.</p>
        <p>To see, correct or delete what we hold about you, ${reach}.</p></section>
${booking ? '      <p class="terms-back"><a href="/book/">Back to booking</a></p>\n' : ''}    </div>
  </main>
</body>
</html>`;
}

export function createTextingTermsPage({ getDb, env = process.env } = {}) {
  const page = (html, status, cache) => new Response(html, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': cache, 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" } });
  return async request => {
    if (!['GET', 'HEAD'].includes(request.method)) return Response.json({ error: 'GET required.' }, { status: 405 });
    try {
      const company = await textingCompany({ getDb, env });
      if (!company.name) throw new Error('no company name');
      return page(renderTextingTerms({ ...company, hours: await readTextHours(getDb()), color: companyBrand(await loadCompanyRecord({ getDb, env })).color, booking: bookOnline(env) }), 200, 'public, max-age=300');
    } catch { return page('<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Texting terms</title><p>This page cannot be shown right now. Please try again in a moment.</p></html>', 503, 'no-store'); }
  };
}
