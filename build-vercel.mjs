import { build } from 'esbuild';
import { cpSync, mkdirSync, rmSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { activeSlug } from './lib/company-record.js';
import { clientBuildProblems, missingClientSettings, publishClient } from './lib/client-build.js';

// Vercel serves only public assets; the site is deployed exclusively there. Legacy AI's own
// deployment publishes its website and the workspace. A client company's publishes Easy Street
// and nothing else (lib/client-build.js).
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
if (client) publishClient(source, target);
else for (const entry of readdirSync(source)) {
  if (entry === 'design.css') continue;
  cpSync(path.join(source, entry), path.join(target, entry), { recursive: true });
}
console.log(client ? `Prepared ${client}'s own Easy Street, separate from any website.` : 'Prepared Vercel public assets; Board uses the native /api/board function.');

const bundle = (entry, outfile) => build({ entryPoints: [entry], outfile: `.vercel-static/${outfile}`, bundle: true, minify: true, format: 'esm', platform: 'browser', target: 'es2022' });
await bundle('src/owner/app.js', 'owner/app.js');
await bundle('src/company/app.js', 'company/app.js');
if (!client) {
  await bundle('src/admin/app.js', 'admin/app.js');
  await bundle('dist/receptionist/signalwire-browser.js', 'receptionist/signalwire-browser.js');
}

if (client) {
  const problems = clientBuildProblems(target);
  if (problems.length) {
    rmSync(target, { recursive: true, force: true });
    console.error(`This is ${client}'s own copy of Easy Street, and this build would have published more than that. Nothing was published:\n${problems.map(line => `  ${line}`).join('\n')}`);
    process.exit(1);
  }
}
