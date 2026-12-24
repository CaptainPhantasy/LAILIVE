// Builds the console's own page. Run from the repository root: node console/build.mjs
// The console is its own install: none of this is in a client's build (build-vercel.mjs),
// and nothing of a client's site is in this one except the typefaces.
import { build } from 'esbuild';
import { cpSync, mkdirSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = path => fileURLToPath(new URL(path, import.meta.url));
rmSync(here('.static'), { recursive: true, force: true });
mkdirSync(here('.static/fonts'), { recursive: true });
cpSync(here('public'), here('.static'), { recursive: true });
for (const font of ['fraunces.css', 'fraunces-0.woff2', 'fraunces-1.woff2', 'inter.css', 'inter-0.woff2', 'mono.css', 'mono-0.woff2']) cpSync(here(`../dist/fonts/${font}`), here(`.static/fonts/${font}`));
await build({ entryPoints: [here('src/app.js')], outfile: here('.static/app.js'), bundle: true, minify: true, format: 'esm', platform: 'browser', target: 'es2022' });
console.log('Console page built.');
