#!/usr/bin/env node
// Pull request check: an edit to Easy Street must raise package.json's version and add a
// CHANGELOG.md entry for that version, so every deployment can be named by its version.
// Run in CI as: node scripts/check-version-bump.mjs <base-ref>   (2026-12-11)
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// Files whose change alone does not need a new version: notes and the CI files themselves.
const EXEMPT = [/^docs\//, /^README\.md$/i, /^\.github\//, /\.md$/i];
const parse = value => (/^(\d+)\.(\d+)\.(\d+)$/.exec(String(value || '')) || []).slice(1).map(Number);
export const newer = (head, base) => {
  const [a, b] = [parse(head), parse(base)];
  if (a.length !== 3) return false;
  if (b.length !== 3) return true;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
};

// The decision, kept apart from git so it can be tested: what is missing, in plain words.
export function versionProblems({ baseVersion, headVersion, changedFiles, changelog }) {
  const code = changedFiles.filter(file => !EXEMPT.some(rule => rule.test(file)));
  if (!code.length) return [];
  const problems = [];
  if (!newer(headVersion, baseVersion)) problems.push(`package.json "version" must go above ${baseVersion || 'the base version'} (it is ${headVersion || 'missing'}).`);
  const heading = new RegExp(`^##\\s*\\[?${String(headVersion || '').replace(/\./g, '\\.')}\\]?(\\s|$)`, 'm');
  if (!changedFiles.includes('CHANGELOG.md') || !heading.test(changelog || '')) problems.push(`CHANGELOG.md needs a "## ${headVersion || 'x.y.z'}" entry saying what changed.`);
  return problems;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const base = process.argv[2] || 'origin/main';
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });
  const baseVersion = (() => { try { return JSON.parse(git('show', `${base}:package.json`)).version; } catch { return undefined; } })();
  const headVersion = JSON.parse(readFileSync('package.json', 'utf8')).version;
  const changedFiles = git('diff', '--name-only', `${base}...HEAD`).split('\n').filter(Boolean);
  let changelog = ''; try { changelog = readFileSync('CHANGELOG.md', 'utf8'); } catch { /* missing is reported */ }
  const problems = versionProblems({ baseVersion, headVersion, changedFiles, changelog });
  if (problems.length) { console.error(`Version check failed:\n- ${problems.join('\n- ')}`); process.exit(1); }
  console.log(`Version check passed: ${baseVersion || 'none'} -> ${headVersion}.`);
}
