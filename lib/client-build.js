import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { bookOnline } from './brand.js';

// What a client company's own copy publishes and what it cannot run without. Easy Street on a
// client's deployment is its own application: the owner's workspace, and the pages a customer
// reaches from a link Easy Street sent. It is never part of the client's website, and nothing
// of Legacy AI's website is on it. TENANT_SLUG decides which of the two a deployment is.
export const CLIENT_ASSETS = {
  owner: 'the workspace, its PIN page and dispatch', company: 'the company\'s own details',
  book: 'the texting terms page\'s styles, and Book Online where the client has turned it on',
  fonts: 'type', 'favicon.svg': 'the tab icon', 'payments-panel.css': 'the workspace\'s Payments screen',
  'job-photos.js': 'photos on the job page',
};
const REQUIRED = [
  ['DATABASE_URL', 'the company\'s own database'],
  ['FRONTDESK_PUBLIC_ORIGIN', 'the address this copy is opened at, used in every link it sends', value => { try { const url = new URL(value); return url.protocol === 'https:' && !/(^|\.)legacyai\.space$/.test(url.hostname); } catch { return false; } }],
  ['RECEPTIONIST_SESSION_SECRET', 'signs its owner in and seals its links', value => value.length >= 32],
  ['CRON_SECRET', 'lets its scheduled jobs run', value => value.length >= 16],
];
export const missingClientSettings = env => REQUIRED.filter(([name, , valid = () => true]) => { const value = String(env[name] || '').trim(); return !value || !valid(value); }).map(([name, why]) => ({ name, why }));

// The bare address opens the workspace's sign-in, and nothing else is there.
const FRONT_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><meta http-equiv="refresh" content="0;url=/owner/"><title>Easy Street</title><link rel="icon" href="/favicon.svg"></head>
<body style="font:18px/1.5 system-ui;margin:48px 24px;color:#182721;background:#f7f5ef"><p><a href="/owner/" style="color:#193c32">Open your workspace</a></p></body></html>
`;
const edit = (file, pairs) => {
  let text = readFileSync(file, 'utf8');
  for (const [from, to] of pairs) {
    // A page that changed shape must not slip through with the part still in it.
    if (!text.includes(from)) throw new Error(`${file} no longer holds "${from.slice(0, 60)}", so a client's copy of it could not be prepared.`);
    text = text.replace(from, to);
  }
  writeFileSync(file, text);
};

export function publishClient(source, target, env = process.env) {
  mkdirSync(target, { recursive: true });
  for (const entry of Object.keys(CLIENT_ASSETS)) cpSync(path.join(source, entry), path.join(target, entry), { recursive: true });
  edit(path.join(target, 'owner/index.html'), [['<p class="muted"><a class="text-link" href="/">Back to the site</a></p>', '']]);
  // The website chat and the advertising record belong to a website.
  if (!bookOnline(env)) for (const file of ['index.html', 'book.js']) rmSync(path.join(target, 'book', file));
  else edit(path.join(target, 'book/index.html'), [['  <script src="/closer/widget.js" defer></script>\n', ''], ['  <script type="module" src="/lead-source.js"></script>\n', '']]);
  writeFileSync(path.join(target, 'index.html'), FRONT_PAGE);
  writeFileSync(path.join(target, 'robots.txt'), 'User-agent: *\nDisallow: /\n');
}

// Everything in a finished client build that should not be there: a page or file outside the
// list, a link or script to a file that is not published, or Legacy AI's name anywhere.
const NAMES = /legacy\s?-?ai\b|legacyai|douglas|\(?812\)?[ .-]?412[ .-]?3454/i;
const files = (dir, at = '') => readdirSync(path.join(dir, at), { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? files(dir, path.join(at, entry.name)) : [path.join(at, entry.name)]);
export function clientBuildProblems(target) {
  const problems = [], allowed = new Set([...Object.keys(CLIENT_ASSETS), 'index.html', 'robots.txt']);
  for (const file of files(target)) {
    if (!allowed.has(file.split(path.sep)[0])) { problems.push(`${file} is not part of Easy Street`); continue; }
    if (!/\.(html|js|css|svg|txt|json|xml)$/.test(file) || file.startsWith('fonts')) continue;
    const text = readFileSync(path.join(target, file), 'utf8'), named = NAMES.exec(text);
    if (named) problems.push(`${file} says "${text.slice(Math.max(0, named.index - 30), named.index + 40).replace(/\s+/g, ' ')}"`);
    if (file.endsWith('.html')) for (const [, link] of text.matchAll(/(?:src|href)="(\/[^"#?]*)/g)) {
      if (/^\/(api|admin|texting-terms)(\/|$)/.test(link) || link === '/') continue;
      if (!existsSync(path.join(target, link.endsWith('/') ? `${link}index.html` : link))) problems.push(`${file} points to ${link}, which is not published`);
    }
  }
  return problems;
}
