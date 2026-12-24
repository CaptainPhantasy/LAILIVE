import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { websiteProblems, settingProblems, LIST } from '../scripts/website-only.mjs';

// Douglas Talley, December 24 2026: this repository is his website, and nothing else goes in it.
const root = process.cwd();
function copy(t) {
  const place = fs.mkdtempSync(path.join(os.tmpdir(), 'website-'));
  t.after(() => fs.rmSync(place, { recursive: true, force: true }));
  for (const entry of fs.readdirSync(root)) if (!['node_modules', '.git', '.vercel-static', '.vercel'].includes(entry)) fs.cpSync(path.join(root, entry), path.join(place, entry), { recursive: true });
  return { place, put: (file, text) => { fs.mkdirSync(path.dirname(path.join(place, file)), { recursive: true }); fs.writeFileSync(path.join(place, file), text); } };
}

test('everything in the repository is on the website\'s list, and everything on the list is here', () => {
  assert.deepEqual(websiteProblems(root), []);
  const missing = [...[...LIST.pages, ...LIST.publicFiles].map(name => `dist/${name}`), ...LIST.addresses.map(name => `api/${name}.js`), ...LIST.libraries.map(name => `lib/${name}`), ...LIST.tools].filter(file => !fs.existsSync(file));
  assert.deepEqual(missing, []);
  assert.deepEqual(LIST.timedJobs, []);
});

test('anything that is not on the list stops the build, wherever it is put and whatever it is called', t => {
  const { place, put } = copy(t), problems = () => websiteProblems(place);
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
  const add = (file, text) => `${fs.readFileSync(path.join(root, file), 'utf8')}\n${text}\n`;
  stops('dist/pricing/index.html', '<h1>Pricing</h1>', /dist\/pricing\/index\.html: this page is not on the list/);
  stops('dist/book/more.html', '<h1>More</h1>', /this page is not on the list/);
  stops('dist/areas/nowhere/index.html', '<h1>Nowhere</h1>', /this page is not on the list/);
  stops('dist/book/more.js', 'export {}', /this public file is not on the list/);
  stops('api/more.js', 'export default {}', /the address \/api\/more is not on the list/);
  stops('api/book/[id].js', 'export default {}', /is not on the list/);
  stops('lib/more.js', 'export {}', /this file is not on the list/);
  stops('extra/readme.txt', 'x', /this file is not on the list/);
  stops('docs/tool.js', 'x', /this file is not on the list/);
  stops('lib/site-facts.js', add('lib/site-facts.js', "export const q = 'SELECT id FROM other_records'"), /the record table other_records is not on the list/);
  stops('lib/site-facts.js', add('lib/site-facts.js', 'export const go = env => fetch(env.OTHER_URL)'), /the setting OTHER_URL is not on the list/);
  stops('lib/site-facts.js', add('lib/site-facts.js', "export const go = env => fetch(env['OTHER_URL'])"), /the setting OTHER_URL is not on the list/);
  stops('lib/site-facts.js', add('lib/site-facts.js', "export const go = () => fetch('https://other.example/x')"), /the website other\.example is not on the list/);
  stops('lib/site-facts.js', add('lib/site-facts.js', "import other from 'other-package';"), /the package other-package is not on the list/);
  stops('dist/book/index.html', add('dist/book/index.html', '<script src="https://other.example/widget.js"></script>'), /sends the visitor to, other\.example/);
  stops('dist/book/index.html', add('dist/book/index.html', '<iframe title="x" src="//other.example/"></iframe>'), /other\.example/);
  stops('dist/book/index.html', add('dist/book/index.html', '<form method="post" action="https://other.example/send"></form>'), /other\.example/);
  stops('dist/book/index.html', add('dist/book/index.html', '<meta http-equiv="refresh" content="0;url=https://other.example/">'), /other\.example/);
  const config = JSON.parse(fs.readFileSync('vercel.json', 'utf8')), pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  stops('vercel.json', JSON.stringify({ ...config, crons: [{ path: '/api/version', schedule: '0 * * * *' }] }), /the timed job \/api\/version is not on the list/);
  stops('vercel.json', JSON.stringify({ ...config, rewrites: [...config.rewrites, { source: '/more/:p*', destination: 'https://other.example/:p*' }] }), /other\.example\/:p\*" is not on the list/);
  stops('vercel.json', JSON.stringify({ ...config, redirects: [{ source: '/more', destination: '/book' }] }), /"\/more -> \/book" is not on the list/);
  stops('package.json', JSON.stringify({ ...pkg, dependencies: { ...pkg.dependencies, 'other-package': '1.0.0' } }), /the package other-package is not on the list/);
  stops('package.json', JSON.stringify({ ...pkg, scripts: { ...pkg.scripts, build: 'node build-vercel.mjs' } }), /build no longer runs this check/);
});

test('the build itself stops before it makes anything, and says why', t => {
  const { place, put } = copy(t);
  put('dist/pricing/index.html', '<h1>Pricing</h1>');
  const run = spawnSync('npm', ['run', 'build'], { cwd: place, encoding: 'utf8' });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /STOPPED\. This is Legacy AI's website, and only what is on its list belongs here/);
  assert.ok(!fs.existsSync(path.join(place, '.vercel-static')), 'nothing was prepared for publishing');
});

test('what is about to be published is checked too', t => {
  const { place } = copy(t);
  assert.deepEqual(websiteProblems(path.join(place, 'dist'), { published: true }).filter(line => !line.startsWith('design.css')), []);
  fs.writeFileSync(path.join(place, 'dist/more.html'), '<h1>More</h1>');
  assert.match(websiteProblems(path.join(place, 'dist'), { published: true }).join(), /more\.html: this page is not on the list/);
});

test('it is built only on its own hosting, and the live website is never a practice copy', () => {
  assert.deepEqual(settingProblems({}), []);
  assert.deepEqual(settingProblems({ VERCEL_ENV: 'production', VERCEL_PROJECT_ID: LIST.hosting }), []);
  assert.match(settingProblems({ VERCEL_ENV: 'production', VERCEL_PROJECT_ID: 'prj_other' })[0], /is not the website's/);
  assert.deepEqual(settingProblems({ VERCEL_ENV: 'production', VERCEL_PROJECT_ID: 'prj_other', SITE_PRACTICE: 'true', VERCEL_PROJECT_PRODUCTION_URL: 'legacy-ai-website-practice.vercel.app' }), []);
  assert.match(settingProblems({ SITE_PRACTICE: 'true', VERCEL_ENV: 'production', VERCEL_PROJECT_ID: LIST.hosting })[0], /real inquiries would be lost/);
});
