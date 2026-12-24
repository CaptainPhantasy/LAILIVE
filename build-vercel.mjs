import { build } from 'esbuild';
import { cpSync, mkdirSync, rmSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { activeSlug } from './lib/company-record.js';
import { CLIENT_ASSETS, clientFrontPage, missingClientSettings } from './lib/client-build.js';

// Vercel serves only public assets; the site is deployed exclusively there. Legacy AI's own
// deployment publishes its website and the workspace. A client company's publishes only what
// that company and its customers use: the workspace, its details page, booking and the chat.
const source = path.resolve('dist');
const target = path.resolve('.vercel-static');
const client = activeSlug() === 'legacy-ai' ? '' : activeSlug();
if (client && process.env.VERCEL_ENV === 'production') {
  const missing = missingClientSettings(process.env);
  if (missing.length) {
    console.error(`This is ${client}'s own copy and it is not set up yet. Add these settings to its project, then build again:\n${missing.map(({ name, why }) => `  ${name}: ${why}`).join('\n')}`);
    process.exit(1);
  }
}
rmSync(target, { recursive: true, force: true });
mkdirSync(target, { recursive: true });
for (const entry of readdirSync(source)) {
  if (entry === 'design.css' || (client && !CLIENT_ASSETS.includes(entry))) continue;
  cpSync(path.join(source, entry), path.join(target, entry), { recursive: true });
}
if (client) {
  // Its workspace is all there is at this address, so the sign-in page has no site to go back to.
  const signIn = path.join(target, 'owner/index.html'), html = readFileSync(signIn, 'utf8');
  writeFileSync(signIn, html.replace('<p class="muted"><a class="text-link" href="/">Back to the site</a></p>', ''));
  writeFileSync(path.join(target, 'index.html'), clientFrontPage());
  writeFileSync(path.join(target, 'robots.txt'), 'User-agent: *\nDisallow: /\n');
}
console.log(client ? `Prepared ${client}'s own workspace, booking and company pages.` : 'Prepared Vercel public assets; Board uses the native /api/board function.');

const bundle = (entry, outfile) => build({ entryPoints: [entry], outfile: `.vercel-static/${outfile}`, bundle: true, minify: true, format: 'esm', platform: 'browser', target: 'es2022' });
await bundle('src/owner/app.js', 'owner/app.js');
await bundle('src/company/app.js', 'company/app.js');
if (!client) {
  await bundle('src/admin/app.js', 'admin/app.js');
  await bundle('dist/receptionist/signalwire-browser.js', 'receptionist/signalwire-browser.js');
}
