// The console's own install, run locally beside made-up client installs. Every page and
// function in console/ is loaded unchanged. Swapped, at the edges only: the database
// (in-memory, gone on exit), the identity token its host would sign (signed here with a key
// made for this run), and the clients' https addresses (answered by local installs).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { registerHooks } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { apiRoutes, headersFor, matchApi, staticFile } from './routes.mjs';
import { createOutside } from './outside.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const local = file => pathToFileURL(path.join(here, file)).href;
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };

/** clients: [{ address: 'https://…', local: 'http://127.0.0.1:…' }] */
export async function startConsole({ port, setupPhrase, clients, log = console.log }) {
  for (const name of Object.keys(process.env)) if (/_SECRET$|_KEY$|_TOKEN$|^VERCEL|^NEON|^DATABASE/.test(name) && name !== 'WALK_SIGNING_KEY') delete process.env[name];
  const server = http.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, 'localhost', resolve); });
  const origin = `http://localhost:${server.address().port}`;
  Object.assign(process.env, { DATABASE_URL: 'postgres://proving-ground.invalid/in-memory', CONSOLE_ORIGIN: origin, CONSOLE_SETUP_CODE: setupPhrase });
  registerHooks({ resolve: (specifier, context, next) => specifier === 'pg' ? { url: local('pg-shim.mjs'), shortCircuit: true } : specifier === '@vercel/oidc' ? { url: local('identity-shim.mjs'), shortCircuit: true } : next(specifier, context) });
  const answers = async (url, { method, headers, body, realFetch }) => {
    const client = clients.find(item => item.address === url.origin);
    return client ? realFetch(`${client.local}${url.pathname}${url.search}`, { method, headers, body, redirect: 'manual' }) : null;
  };
  const outside = createOutside({ log, answers });
  globalThis.fetch = outside.fetch;
  outside.guard();
  execFileSync(process.execPath, ['console/build.mjs'], { cwd: root, stdio: 'ignore' });
  const config = JSON.parse(fs.readFileSync(path.join(root, 'console', 'vercel.json'), 'utf8'));
  const routes = apiRoutes(path.join(root, 'console'));
  // The browser posts a pass to the client's https address; here that is a local port.
  const toLocal = text => clients.reduce((value, client) => value.split(client.address + '/api/administrator/enter').join(`${client.local}/api/administrator/enter`), text);

  async function respond(req, res) {
    const url = new URL(req.url, origin);
    const extra = headersFor(config, url.pathname);
    extra['content-security-policy'] = extra['content-security-policy'].replace('form-action https:', `form-action ${clients.map(client => client.local).join(' ')}`);
    const route = matchApi(routes, url.pathname);
    if (route) {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const body = ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks);
      const module = await import(pathToFileURL(route.file).href);
      const response = await module.default.fetch(new Request(url, { method: req.method, headers: Object.entries(req.headers).filter(([name]) => !['connection', 'content-length', 'transfer-encoding'].includes(name)).map(([name, value]) => [name, String(value)]), body }));
      const cookies = response.headers.getSetCookie();
      res.writeHead(response.status, { ...extra, ...Object.fromEntries([...response.headers].filter(([name]) => name !== 'set-cookie' && name !== 'content-length')), ...(cookies.length ? { 'set-cookie': cookies } : {}) });
      return res.end(toLocal(await response.text()));
    }
    const file = staticFile(path.join(root, 'console', '.static'), url.pathname);
    if (!file) { res.writeHead(404, { 'content-type': 'text/plain', ...extra }); return res.end('The page could not be found\n\nNOT_FOUND\n'); }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', ...extra });
    return res.end(fs.readFileSync(file));
  }
  server.on('request', (req, res) => { res.setHeader('Connection', 'close'); respond(req, res).catch(error => { log(`[console error] ${error?.stack || error}`); if (!res.headersSent) res.writeHead(500); res.end('Console error. See the terminal.'); }); });
  return { server, origin };
}
