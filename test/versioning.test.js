import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PLATFORM_VERSION, versionInfo, versionLabel } from '../lib/version.js';
import { versionProblems, newer } from '../scripts/check-version-bump.mjs';
import versionRoute from '../api/version.js';

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));

test('one version source: package.json, read the same everywhere', () => {
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  assert.equal(PLATFORM_VERSION, pkg.version);
  assert.match(readFileSync('CHANGELOG.md', 'utf8'), new RegExp(`^## ${pkg.version.replace(/\./g, '\\.')}\\b`, 'm'), 'the changelog has an entry for this version');
});

test('the running version names the commit and the environment, and says local when Vercel did not build it', () => {
  assert.deepEqual(versionInfo({ VERCEL_GIT_COMMIT_SHA: 'abcdef1234567890', VERCEL_ENV: 'production' }, '1.2.3'), { platform: 'Legacy AI website', version: '1.2.3', commit: 'abcdef1', environment: 'production' });
  assert.deepEqual(versionInfo({}, '1.2.3'), { platform: 'Legacy AI website', version: '1.2.3', commit: 'local', environment: 'local' });
  assert.equal(versionLabel({ VERCEL_GIT_COMMIT_SHA: 'not a sha', VERCEL_ENV: 'preview' }, '1.2.3'), 'Legacy AI website 1.2.3 (local, preview)');
});

test('/api/version answers with the version and nothing else', async () => {
  const response = await versionRoute.fetch(new Request('https://legacyai.space/api/version'));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.json();
  assert.deepEqual(Object.keys(body).sort(), ['commit', 'environment', 'platform', 'version']);
  assert.equal(body.version, pkg.version);
  assert.equal((await versionRoute.fetch(new Request('https://legacyai.space/api/version', { method: 'POST' }))).status, 405);
});

test('a pull request that changes code must raise the version and add a changelog entry for it', () => {
  const changelog = '# Changelog\n\n## 1.0.1 - 2026-12-12\n\n- Fixed a thing.\n';
  assert.deepEqual(versionProblems({ baseVersion: '1.0.0', headVersion: '1.0.1', changedFiles: ['lib/board-handler.js', 'package.json', 'CHANGELOG.md'], changelog }), []);
  assert.match(versionProblems({ baseVersion: '1.0.0', headVersion: '1.0.0', changedFiles: ['lib/board-handler.js', 'CHANGELOG.md'], changelog })[0], /must go above 1\.0\.0/, 'no bump');
  assert.equal(versionProblems({ baseVersion: '1.0.0', headVersion: '1.0.1', changedFiles: ['lib/board-handler.js', 'package.json'], changelog }).length, 1, 'no changelog change');
  assert.equal(versionProblems({ baseVersion: '1.0.0', headVersion: '1.0.2', changedFiles: ['lib/board-handler.js', 'package.json', 'CHANGELOG.md'], changelog }).length, 1, 'changelog entry is for another version');
  assert.deepEqual(versionProblems({ baseVersion: '1.0.0', headVersion: '1.0.0', changedFiles: ['docs/board-port.md', 'README.md'], changelog }), [], 'notes alone need no new version');
  assert.equal(newer('1.10.0', '1.9.9'), true);
  assert.equal(newer('1.0.0', undefined), true, 'the first version passes');
  assert.equal(newer('0.9.0', '1.0.0'), false);
});
