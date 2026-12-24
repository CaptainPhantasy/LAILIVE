import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

// Vercel builds on every push cost build minutes (about $17 of $25 in the week of Dec 2).
// The ignore step builds production always and a preview only when asked for.
const run = env => spawnSync('sh', ['scripts/vercel-ignore.sh'], { env: { PATH: process.env.PATH, ...env } }).status;

test('production always builds; a preview builds only when its commit asks with [preview]', () => {
  assert.equal(run({ VERCEL_ENV: 'production', VERCEL_GIT_COMMIT_MESSAGE: 'Merge pull request #88' }), 1);
  assert.equal(run({ VERCEL_ENV: 'preview', VERCEL_GIT_COMMIT_MESSAGE: 'Contact page: fix a typo' }), 0);
  assert.equal(run({ VERCEL_ENV: 'preview', VERCEL_GIT_COMMIT_MESSAGE: 'Home page layout [preview]' }), 1);
});

test('only the website\'s own hosting builds it, or a practice copy', () => {
  const { hosting } = JSON.parse(readFileSync('scripts/website-list.json', 'utf8'));
  assert.equal(run({ VERCEL_ENV: 'production', VERCEL_PROJECT_ID: hosting }), 1, 'legacyai.space');
  assert.equal(run({ VERCEL_ENV: 'production', VERCEL_PROJECT_ID: 'prj_other' }), 0);
  assert.equal(run({ VERCEL_ENV: 'preview', VERCEL_PROJECT_ID: 'prj_other', VERCEL_GIT_COMMIT_MESSAGE: 'x [preview]' }), 0);
  assert.equal(run({ VERCEL_ENV: 'production', VERCEL_PROJECT_ID: 'prj_other', SITE_PRACTICE: 'true' }), 1);
});

test('vercel.json runs the ignore step, and production builds still run the tests first', () => {
  const config = JSON.parse(readFileSync('vercel.json', 'utf8'));
  assert.equal(config.ignoreCommand, 'sh scripts/vercel-ignore.sh');
  assert.match(config.buildCommand, /VERCEL_ENV\\?" = production \]; then npm run test:build; fi && npm run build$/);
  assert.ok(config.buildCommand.length <= 256);
});
