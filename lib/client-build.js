// What a client company's own copy publishes and what it cannot run without. build-vercel.mjs
// stops the build with this list rather than putting up a copy that half works, or one whose
// links lead to Legacy AI's address.
export const CLIENT_ASSETS = ['owner', 'company', 'book', 'closer', 'fonts', 'favicon.svg', 'payments-panel.css', 'lead-source.js', 'job-photos.js'];
const REQUIRED = [
  ['DATABASE_URL', 'the company\'s own database'],
  ['FRONTDESK_PUBLIC_ORIGIN', 'the address this copy is opened at, used in every link it sends', value => { try { const url = new URL(value); return url.protocol === 'https:' && !/(^|\.)legacyai\.space$/.test(url.hostname); } catch { return false; } }],
  ['RECEPTIONIST_SESSION_SECRET', 'signs its owner in and seals its links', value => value.length >= 32],
  ['CRON_SECRET', 'lets its scheduled jobs run', value => value.length >= 16],
];
export const missingClientSettings = env => REQUIRED.filter(([name, , valid = () => true]) => { const value = String(env[name] || '').trim(); return !value || !valid(value); }).map(([name, why]) => ({ name, why }));

// The bare address opens the workspace.
export const clientFrontPage = () => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><meta http-equiv="refresh" content="0;url=/owner/"><title>Easy Street</title><link rel="icon" href="/favicon.svg"></head>
<body style="font:18px/1.5 system-ui;margin:48px 24px;color:#182721;background:#f7f5ef"><p><a href="/owner/" style="color:#193c32">Open your workspace</a></p></body></html>
`;
