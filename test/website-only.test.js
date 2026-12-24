import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { websiteProblems, settingProblems, passedOn } from '../scripts/website-only.mjs';

// Douglas Talley, December 24 2026: "it needs to be ensured that it never happens again.
// I can't have a parasite trying to attach itself to a client site."
const root = process.cwd();
function copy(t) {
  const place = fs.mkdtempSync(path.join(os.tmpdir(), 'website-'));
  t.after(() => fs.rmSync(place, { recursive: true, force: true }));
  for (const entry of fs.readdirSync(root)) if (!['node_modules', '.git', '.vercel-static', '.vercel'].includes(entry)) fs.cpSync(path.join(root, entry), path.join(place, entry), { recursive: true });
  return { place, put: (file, text) => { fs.mkdirSync(path.dirname(path.join(place, file)), { recursive: true }); fs.writeFileSync(path.join(place, file), text); }, problems: () => websiteProblems(place) };
}

test('nothing of Easy Street is in this repository', () => assert.deepEqual(websiteProblems(root), []));

test('any part of Easy Street coming back is stopped, wherever it is put and whatever it is called', t => {
  const { place, put, problems } = copy(t);
  assert.deepEqual(problems(), [], 'the untouched copy is clean');
  const stops = (file, text, why) => {
    const full = path.join(place, file), before = fs.existsSync(full) ? fs.readFileSync(full) : null;
    put(file, text);
    const found = problems();
    assert.ok(found.some(line => why.test(line)), `${file}: ${found.join(' | ') || 'not stopped'}`);
    if (before) fs.writeFileSync(full, before); else fs.rmSync(full);
    for (let dir = path.dirname(full); dir !== place && !fs.readdirSync(dir).length; dir = path.dirname(dir)) fs.rmdirSync(dir);
    assert.deepEqual(problems(), [], `clean again after ${file}`);
  };
  stops('dist/owner/index.html', '<h1>Workspace</h1>', /dist\/owner\/: \/owner\/ is not one of the website's pages/);
  stops('dist/office/index.html', '<h1>Workspace</h1>', /not one of the website's pages/);
  stops('api/owner/login.js', 'export default {}', /not one of the website's addresses/);
  stops('api/jobs2.js', 'export default {}', /not one of the website's addresses/);
  stops('lib/owner-login.js', 'export {}', /is an Easy Street file/);
  stops('lib/tools/owner-login.js', 'export {}', /name of an Easy Street library/);
  stops('lib/helpers.js', "export const q = 'SELECT * FROM legacy_owner_documents'", /record table legacy_owner_documents/);
  stops('migrations/0003_more.sql', 'CREATE TABLE legacy_tenants (slug text);', /record table legacy_tenants/);
  stops('lib/helpers.js', '// for Easy Street', /names Easy Street/);
  stops('tenants/acme/config.json', '{}', /tenants\/: this folder is not part of the website/);
  stops('dist/book/extra.html', '<script src="https://office.example/widget.js"></script>', /loads a program or a page from office\.example/);
  stops('dist/book/extra.html', '<iframe title="x" src="//office.example/owner"></iframe>', /loads a program or a page from office\.example/);
  stops('lib/helpers.js', 'export const go = env => fetch(env.OFFICE_URL)', /uses the office's address; only lib\/moved-links\.js may/);
  stops('lib/helpers.js', 'export const go = env => fetch(env.PORTAL_URL)', /reads an address from PORTAL_URL, which is not on the list/);
  stops('lib/helpers.js', "export const go = () => fetch('https://office.example/quote')", /names the website office\.example, which is not on the list/);
  stops('api/book.js', "import { createMovedLinks } from '../lib/moved-links.js';", /only api\/moved\.js may/);
  stops('dist/book/extra.html', '<form method="post" action="https://office.example/accept"></form>', /sends the visitor or a form to another website/);
  stops('dist/book/extra.html', '<meta http-equiv="refresh" content="0;url=https://office.example/">', /sends the visitor or a form to another website/);
  stops('dist/receptionist/native.js', "import { x } from './core.js'", /browser call/);
  const config = JSON.parse(fs.readFileSync(path.join(root, 'vercel.json'), 'utf8')), pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  stops('vercel.json', JSON.stringify({ ...config, crons: [{ path: '/api/version', schedule: '0 * * * *' }] }), /timed job \/api\/version; the website runs none/);
  stops('vercel.json', JSON.stringify({ ...config, rewrites: [{ source: '/office/:p*', destination: 'https://office.example/:p*' }] }), /which is not the website/);
  stops('package.json', JSON.stringify({ ...pkg, scripts: { ...pkg.scripts, build: 'node build-vercel.mjs' } }), /build no longer runs this check/);
});

test('a customer passed through to Easy Street again is stopped, however it is done', async t => {
  const { place, put } = copy(t);
  assert.deepEqual(await passedOn(place), []);
  const good = fs.readFileSync('lib/moved-links.js', 'utf8');
  // The way it was done until December 24 2026, a customer sent on, and a customer's form sent on.
  const again = [
    good.replace('if (!sendOn && !carry) {', 'if (false) {'),
    good.replace('const sendOn = read && HIS_OWN.test(path);', 'const sendOn = read;'),
    good.replace('const carry = SERVICE.test(path) && (', "const carry = path.startsWith('/api/frontdesk/') && ("),
    good.replace('|upsells)$)/;', '|upsells|signoff)$)/;'),
    good.replace('|tenants|texting)$', '|tenants|texting|document)$'),
  ];
  for (const [index, text] of again.entries()) {
    assert.notEqual(text, good, `change ${index} was made`);
    put('lib/moved-links.js', `${text}// ${index}\n`); fs.utimesSync(path.join(place, 'lib/moved-links.js'), 1000 + index, 1000 + index);
    assert.match((await passedOn(place)).join('\n'), /never reaches Easy Street, not even behind this website/, `change ${index} is stopped`);
  }
  const run = spawnSync(process.execPath, ['scripts/website-only.mjs'], { cwd: place, encoding: 'utf8' });
  assert.equal(run.status, 1); assert.match(run.stderr, /^STOPPED/);
});

test('the build itself stops, and says why', t => {
  const { place, put } = copy(t);
  put('dist/owner/index.html', '<h1>Workspace</h1>');
  const run = spawnSync(process.execPath, ['scripts/website-only.mjs'], { cwd: place, encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /^STOPPED\. This is Legacy AI's website\. Easy Street never belongs in it/);
  assert.match(JSON.parse(fs.readFileSync('package.json', 'utf8')).scripts.build, /^npm run website-only && .* && node scripts\/website-only\.mjs \.vercel-static$/);
});

test('it is never built for another company, and the live website is never a practice copy', () => {
  assert.deepEqual(settingProblems({}), []);
  assert.deepEqual(settingProblems({ TENANT_SLUG: 'legacy-ai' }), []);
  assert.match(settingProblems({ TENANT_SLUG: 'psi' })[0], /never built for another company/);
  const live = { SITE_PRACTICE: 'true', VERCEL_ENV: 'production', VERCEL_PROJECT_PRODUCTION_URL: 'legacyai.space' };
  assert.match(settingProblems(live)[0], /real inquiries would be lost/);
  assert.deepEqual(settingProblems({ ...live, VERCEL_PROJECT_PRODUCTION_URL: 'legacy-ai-website-practice.vercel.app' }), []);
});
