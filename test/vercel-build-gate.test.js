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

test('vercel.json runs the ignore step, and production builds still run the tests first', () => {
  const config = JSON.parse(readFileSync('vercel.json', 'utf8'));
  assert.equal(config.ignoreCommand, 'sh scripts/vercel-ignore.sh');
  assert.match(config.buildCommand, /then npm run test:build; fi && npm run build$/);
  // One merge builds every company's copy. The tests run once, on Legacy AI's own, and a
  // client's copy only builds. A missing or empty name counts as Legacy AI's.
  const runsTests = env => spawnSync('sh', ['-c', config.buildCommand.replaceAll('npm run', 'echo')], { env: { PATH: process.env.PATH, ...env } }).stdout.toString().includes('test:build');
  assert.equal(runsTests({ VERCEL_ENV: 'production' }), true);
  assert.equal(runsTests({ VERCEL_ENV: 'production', TENANT_SLUG: '' }), true);
  assert.equal(runsTests({ VERCEL_ENV: 'production', TENANT_SLUG: 'legacy-ai' }), true);
  assert.equal(runsTests({ VERCEL_ENV: 'production', TENANT_SLUG: 'psi' }), false);
  assert.equal(runsTests({ VERCEL_ENV: 'preview' }), false);
  assert.ok(config.buildCommand.length <= 256);
});
