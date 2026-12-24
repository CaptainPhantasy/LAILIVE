#!/usr/bin/env node
// This repository is Legacy AI's website and nothing else. This check stops the tests and
// the build if any part of Easy Street, or anything new that nobody added on purpose,
// is found in it.
//
//   node scripts/website-only.mjs                   the repository
//   node scripts/website-only.mjs .vercel-static    what is about to be published
//
// It looks two ways. The website's own pages and addresses are listed below, so an unknown
// one stops it whatever its name. And every file, record table and timed job that Easy
// Street had here is listed in easy-street-names.json, so an old one stops it wherever it
// is put. To add a page or an address to the website, add it to the list below.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const SITE_API = ['blog', 'board', 'book', 'closer', 'concierge', 'concierge/catalog', 'frontdesk/missed-call', 'inquiries', 'moved', 'receptionist', 'receptionist-session', 'receptionist-swml', 'texting-terms', 'version', 'visitor', 'voice-report', 'voice-report-pdf'];
export const SITE_PAGES = ['areas', 'board', 'book', 'booking', 'brand', 'closer', 'contact-health', 'deal', 'fonts', 'intake', 'missed-call', 'privacy', 'receptionist', 'reviews', 'solutions', 'voice-report'];
const SITE_FOLDERS = ['.git', '.github', '.vercel', '.vercel-static', '.quarantine', 'api', 'catalog', 'dist', 'docs', 'lib', 'migrations', 'node_modules', 'provenance', 'scripts', 'test'];
const SITE_REWRITES = [/^\/api\/blog(\?slug=:slug)?$/, /^\/api\/texting-terms$/, /^\/api\/moved\?moved=\//];
// These may say the name: they are the rule, the list, and the sign that says "moved".
const MAY_NAME = /^(README|AGENTS|CLAUDE|CHANGELOG|HANDOFF|EVIDENCE|REQUIREMENTS)\.md$|^docs\/|^scripts\/(website-only\.mjs|easy-street-names\.json|vercel-ignore\.sh)$|^test\/(website-only|moved-links)\.test\.js$/;
const CODE = /\.(m?js|cjs|ts|tsx|jsx|html|css|json|sql|svg|txt|xml|ya?ml|sh)$/i;
const SKIP = new Set(['.git', 'node_modules', '.vercel', '.vercel-static', '.quarantine']);

const known = JSON.parse(fs.readFileSync(new URL('./easy-street-names.json', import.meta.url), 'utf8'));
const slash = value => value.split(path.sep).join('/');
function walk(root, dir = '') {
  const out = [];
  for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    if (!dir && SKIP.has(entry.name)) continue;
    const name = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(root, name)); else out.push(slash(name));
  }
  return out;
}

const TABLES = new RegExp(`\\b(${known.tables.join('|')})\\b`);
const NAME = /easy[\s_-]?street/i;
// Any file that shares its name with one of Easy Street's libraries, wherever it sits.
const LIBRARIES = new Set(known.files.filter(file => /^(lib|src)\//.test(file) && /\.js$/.test(file)).map(file => path.posix.basename(file)).filter(name => !['app.js', 'model.js', 'icons.js', 'auth.js', 'contract.js', 'email.js', 'layout.js'].includes(name)));
const OUTSIDE = /<(?:script|iframe|embed|object)\b[^>]*?\b(?:src|data)\s*=\s*["']?\s*(?:https?:)?\/\/([^"'\s/>]+)/gi;

export function websiteProblems(root, { published = false } = {}) {
  const problems = [], add = (file, why) => problems.push(`${file}: ${why}`);
  const files = walk(root);
  const top = published ? '' : 'dist/';
  if (!published) {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) if (entry.isDirectory() && !SITE_FOLDERS.includes(entry.name)) add(`${entry.name}/`, 'this folder is not part of the website');
    const listed = new Set(known.files);
    for (const file of files) if (listed.has(file)) add(file, 'this is an Easy Street file');
    for (const file of files.filter(name => name.startsWith('api/'))) {
      const address = file.slice(4).replace(/\.m?js$/, '');
      if (!SITE_API.includes(address)) add(file, `/api/${address} is not one of the website's addresses`);
    }
  }
  const pages = new Set(files.filter(file => file.startsWith(top)).map(file => file.slice(top.length)).filter(file => file.includes('/')).map(file => file.split('/')[0]));
  for (const page of pages) if (!SITE_PAGES.includes(page)) add(`${top}${page}/`, `/${page}/ is not one of the website's pages`);
  for (const file of files) {
    if (/^(job-photos\.js|payments-panel\.css)$/.test(file.slice(top.length)) && file.startsWith(top)) { if (published) add(file, 'this is an Easy Street file'); }
    if (LIBRARIES.has(path.posix.basename(file)) && !(!published && known.files.includes(file))) add(file, 'this has the name of an Easy Street library');
    if (!CODE.test(file) || file === 'package-lock.json') continue;
    if (!published && MAY_NAME.test(file)) continue;
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    const table = text.match(TABLES);
    if (table) add(file, `it uses the Easy Street record table ${table[1]}`);
    if (NAME.test(text)) add(file, 'it names Easy Street');
    for (const match of text.matchAll(OUTSIDE)) if (!match[1].startsWith('<your')) add(file, `it loads a program or a page from ${match[1]}; the website runs only its own`);
  }
  if (!published) {
    const config = JSON.parse(fs.readFileSync(path.join(root, 'vercel.json'), 'utf8'));
    for (const job of config.crons || []) add('vercel.json', `it has the timed job ${job.path}; the website runs none`);
    for (const rule of [...(config.rewrites || []), ...(config.redirects || []), ...(config.routes || [])]) if (!SITE_REWRITES.some(pattern => pattern.test(rule.destination || rule.dest || ''))) add('vercel.json', `it sends ${rule.source || rule.src} to ${rule.destination || rule.dest}, which is not the website`);
    for (const name of Object.keys(config.functions || {})) if (!SITE_API.includes(name.replace(/^api\//, '').replace(/\.js$/, ''))) add('vercel.json', `it sets up ${name}, which is not one of the website's addresses`);
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    if (pkg.name !== 'legacy-ai-website') add('package.json', 'its name is not legacy-ai-website');
    const scripts = Object.values(pkg.scripts || {}).join('\n');
    if (!/website-only/.test(pkg.scripts?.build || '')) add('package.json', 'the build no longer runs this check');
    if (NAME.test(scripts)) add('package.json', 'a script names Easy Street');
  }
  return [...new Set(problems)];
}

// Settings that would make this build something other than Legacy AI's live website.
export function settingProblems(env = process.env) {
  const problems = [], slug = String(env.TENANT_SLUG || '').trim().toLowerCase();
  if (slug && slug !== 'legacy-ai') problems.push(`TENANT_SLUG is ${slug}: this is Legacy AI's website, and it is never built for another company.`);
  if (String(env.SITE_PRACTICE || '').toLowerCase() === 'true' && /(^|\.)legacyai\.space$/i.test(String(env.VERCEL_PROJECT_PRODUCTION_URL || '')) && env.VERCEL_ENV === 'production') problems.push('SITE_PRACTICE is on for legacyai.space: real inquiries would be lost.');
  return problems;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const place = process.argv[2] ? path.resolve(process.argv[2]) : repo, published = place !== repo && !fs.existsSync(path.join(place, 'package.json'));
  const problems = [...websiteProblems(place, { published }), ...settingProblems()];
  if (problems.length) {
    console.error(`STOPPED. This is Legacy AI's website. Easy Street never belongs in it (Douglas Talley, December 24 2026).\n- ${problems.slice(0, 60).join('\n- ')}${problems.length > 60 ? `\n- and ${problems.length - 60} more` : ''}`);
    process.exit(1);
  }
  console.log(`Website only: ${published ? 'the published pages hold' : 'the repository holds'} nothing of Easy Street.`);
}
