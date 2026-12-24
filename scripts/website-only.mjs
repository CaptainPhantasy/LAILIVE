#!/usr/bin/env node
// This repository is Legacy AI's website and nothing else. Everything that belongs to it is on
// the list in website-list.json. This check stops the tests and the build for anything that is
// not on that list, whatever it is and whoever adds it.
//
//   node scripts/website-only.mjs                   the repository
//   node scripts/website-only.mjs .vercel-static    what is about to be published
//
// It looks at every published file, address, library, tool, package, record table, setting,
// timed job and other website the code talks to. Something new goes on the list in the same
// change, on Douglas's word.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const LIST = JSON.parse(fs.readFileSync(new URL('./website-list.json', import.meta.url), 'utf8'));
const SKIP = new Set(['.git', 'node_modules', '.vercel', '.vercel-static', '.quarantine']);
const CODE = /\.(m?js|cjs|jsx|tsx?|html?|css|json|sql|svg|txt|xml|webmanifest)$/i;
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
// Notes, tests and the field guide's source are never published, so they need no line each.
const LOOSE = /^(docs\/[\w.-]+\.md|test\/[\w.-]+\.test\.js|catalog\/.+|provenance\/.+)$/;

// Everything a published page may load, frame, send a form to or jump to is the website's own.
const OUTSIDE = [
  /<(?:script|iframe|embed|object|frame)\b[^>]*?\b(?:src|data)\s*=\s*["']?\s*(?:https?:)?\/\/([^"'\s/>]+)/gi,
  /<form\b[^>]*?\baction\s*=\s*["']?\s*(?:https?:)?\/\/([^"'\s/>]+)/gi,
  /<(?:button|input)\b[^>]*?\bformaction\s*=\s*["']?\s*(?:https?:)?\/\/([^"'\s/>]+)/gi,
  /<meta\b[^>]*?http-equiv\s*=\s*["']?refresh[^>]*?url\s*=\s*["']?\s*(?:https?:)?\/\/([^"'\s/>]+)/gi,
];
// The names of the tables a piece of SQL reads or writes.
const TABLES = /\b(?:FROM|INTO|UPDATE|JOIN|TABLE(?:\s+IF\s+(?:NOT\s+)?EXISTS)?)\s+"?([a-z][a-z0-9]*(?:_[a-z0-9]+)+)\b/g;

function inThePages(file, text, add) {
  for (const pattern of OUTSIDE) for (const match of text.matchAll(pattern)) add(file, `it loads from, or sends the visitor to, ${match[1]}; the website uses only its own`);
}
function inTheCode(file, text, add) {
  for (const match of text.matchAll(TABLES)) if (!LIST.recordTables.includes(match[1]) && !match[1].startsWith('information_schema')) add(file, `the record table ${match[1]} is not on the list`);
  for (const match of text.matchAll(/\bhttps?:\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)+)/gi)) if (!LIST.otherWebsites.includes(match[1].toLowerCase())) add(file, `the website ${match[1]} is not on the list`);
  for (const match of text.matchAll(/\benv(?:\?\.|\.|\[\s*['"`])([A-Z][A-Z0-9_]*)/g)) if (!LIST.settings.includes(match[1])) add(file, `the setting ${match[1]} is not on the list`);
  for (const match of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"]((?:@[\w.-]+\/)?[\w][\w.:-]*(?:\/[\w./-]+)?)['"]/g)) {
    const name = match[1].startsWith('@') ? match[1].split('/').slice(0, 2).join('/') : match[1].split('/')[0];
    if (!name.startsWith('node:') && !LIST.packages.includes(name)) add(file, `the package ${name} is not on the list`);
  }
}

export function websiteProblems(root, { published = false } = {}) {
  const problems = [], add = (file, why) => problems.push(`${file}: ${why}`);
  const pages = new Set(LIST.pages), known = new Set([...LIST.pages, ...LIST.publicFiles]);
  // An area page is made from its own line in catalog/areas.json, and only from there.
  let areas = [];
  try { areas = JSON.parse(fs.readFileSync(path.join(published ? path.dirname(path.resolve(root)) : root, 'catalog/areas.json'), 'utf8')).map(area => `areas/${area.slug}/index.html`); } catch { /* none */ }
  for (const area of areas) { known.add(area); pages.add(area); }
  const code = new Set([...LIST.addresses.map(name => `api/${name}.js`), ...LIST.libraries.map(name => `lib/${name}`), ...LIST.tools]);
  for (const file of walk(root)) {
    const shown = published ? file : file.startsWith('dist/') ? file.slice(5) : null;
    if (shown !== null) {
      if (!known.has(shown) && !(!published && shown === 'design.css')) add(file, /\.html?$/i.test(shown) ? 'this page is not on the list' : 'this public file is not on the list');
      if (CODE.test(file)) inThePages(file, fs.readFileSync(path.join(root, file), 'utf8'), add);
      continue;
    }
    if (file.startsWith('api/') && !code.has(file)) add(file, `the address /${file.replace(/\.m?js$/, '')} is not on the list`);
    else if (!code.has(file) && !LOOSE.test(file)) add(file, 'this file is not on the list');
    if (/^(api|lib|migrations)\/.*\.(m?js|cjs|ts|sql)$/.test(file)) inTheCode(file, fs.readFileSync(path.join(root, file), 'utf8'), add);
  }
  if (published) return [...new Set(problems)];
  const config = JSON.parse(fs.readFileSync(path.join(root, 'vercel.json'), 'utf8'));
  for (const job of config.crons || []) if (!LIST.timedJobs.includes(job.path)) add('vercel.json', `the timed job ${job.path} is not on the list`);
  for (const rule of [...(config.rewrites || []), ...(config.redirects || []), ...(config.routes || [])]) {
    const sent = `${rule.source || rule.src} -> ${rule.destination || rule.dest}`;
    if (!LIST.sentOn.includes(sent)) add('vercel.json', `"${sent}" is not on the list`);
  }
  for (const name of Object.keys(config.functions || {})) if (!code.has(name)) add('vercel.json', `it sets up ${name}, which is not on the list`);
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  if (pkg.name !== 'legacy-ai-website') add('package.json', 'its name is not legacy-ai-website');
  for (const name of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies })) if (!LIST.packages.includes(name)) add('package.json', `the package ${name} is not on the list`);
  if (!/^npm run website-only && .* && node scripts\/website-only\.mjs \.vercel-static$/.test(pkg.scripts?.build || '')) add('package.json', 'the build no longer runs this check first and last');
  return [...new Set(problems)];
}

// Settings that would build the website somewhere, or somehow, it does not belong.
export function settingProblems(env = process.env) {
  const problems = [], practice = String(env.SITE_PRACTICE || '').toLowerCase() === 'true';
  if (env.VERCEL_PROJECT_ID && env.VERCEL_PROJECT_ID !== LIST.hosting && !practice) problems.push(`This hosting (${env.VERCEL_PROJECT_ID}) is not the website's. The website is built only on its own hosting, or as a practice copy.`);
  if (practice && env.VERCEL_ENV === 'production' && (env.VERCEL_PROJECT_ID === LIST.hosting || /(^|\.)legacyai\.space$/i.test(String(env.VERCEL_PROJECT_PRODUCTION_URL || '')))) problems.push('SITE_PRACTICE is on for legacyai.space: real inquiries would be lost.');
  return problems;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const place = process.argv[2] ? path.resolve(process.argv[2]) : repo, published = place !== repo && !fs.existsSync(path.join(place, 'package.json'));
  const problems = [...websiteProblems(place, { published }), ...settingProblems()];
  if (problems.length) {
    console.error(`STOPPED. This is Legacy AI's website, and only what is on its list belongs here (scripts/website-list.json).\n- ${problems.slice(0, 60).join('\n- ')}${problems.length > 60 ? `\n- and ${problems.length - 60} more` : ''}`);
    process.exit(1);
  }
  console.log(`Website only: everything in ${published ? 'the published pages' : 'the repository'} is on the website's list.`);
}
