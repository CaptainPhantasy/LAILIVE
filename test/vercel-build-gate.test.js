import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

// Vercel builds on every push cost build minutes (about $17 of $25 in the week of Dec 2).
// The ignore step builds production always and a preview only when asked for.
const run = env => spawnSync('sh', ['scripts/vercel-ignore.sh'], { env: { PATH: process.env.PATH, ...env } }).status;

test('production always builds; a preview builds only when its commit asks with [preview]', () => {
  assert.equal(run({ VERCEL_ENV: 'production', VERCEL_GIT_COMMIT_MESSAGE: 'Merge pull request #88' }), 1);
  assert.equal(run({ VERCEL_ENV: 'preview', VERCEL_GIT_COMMIT_MESSAGE: 'Darla: keep the first reading for retries' }), 0);
  assert.equal(run({ VERCEL_ENV: 'preview', VERCEL_GIT_COMMIT_MESSAGE: 'Owner page layout [preview]' }), 1);
});

test('hosting that belongs to another company never builds this website', () => {
  assert.equal(run({ VERCEL_ENV: 'production', TENANT_SLUG: 'psi' }), 0);
  assert.equal(run({ VERCEL_ENV: 'preview', TENANT_SLUG: 'psi', VERCEL_GIT_COMMIT_MESSAGE: 'x [preview]' }), 0);
  assert.equal(run({ VERCEL_ENV: 'production', TENANT_SLUG: 'legacy-ai' }), 1);
});

test('vercel.json runs the ignore step, and production builds still run the tests first', () => {
  const config = JSON.parse(readFileSync('vercel.json', 'utf8'));
  assert.equal(config.ignoreCommand, 'sh scripts/vercel-ignore.sh');
  assert.match(config.buildCommand, /VERCEL_ENV\\?" = production \]; then npm run test:build; fi && npm run build$/);
  assert.ok(config.buildCommand.length <= 256);
});
