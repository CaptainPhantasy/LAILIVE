#!/usr/bin/env node
// The whole website on this computer, with made-up records and no way out.
//
//   npm run practice            http://127.0.0.1:4391, this computer only
//
// Every page in dist/ and every function in api/ is the real one, routed the way vercel.json
// routes it. SITE_PRACTICE is on, so records are kept in memory and AI answers are made up
// (lib/practice.js). As a second lock, any connection to another computer is refused here and
// listed at /__practice/outside.
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { apiRoutes, matchApi, headersFor, rewriteFor, staticFile } from './proving-ground/routes.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.pdf': 'application/pdf', '.ico': 'image/x-icon' };

export async function start({ port = 4391, log = console.log } = {}) {
  process.env.SITE_PRACTICE = 'true';
  const outside = [];
  const refuse = where => { outside.push(where); return Object.assign(new Error(`The practice copy reaches nothing outside: ${where}`), { code: 'EPRACTICE' }); };
  globalThis.fetch = async input => { throw refuse(`fetch ${new URL(String(input?.url || input)).host}`); };
  // Everything else that leaves a program (a database, a mail server) opens a socket.
  net.Socket.prototype.connect = function (...args) {
    const [options] = Array.isArray(args[0]) ? args[0] : args;
    const where = typeof options === 'object' ? `${options.host || options.path || 'localhost'}:${options.port || ''}` : `${args[1] || 'localhost'}:${options}`;
    const error = refuse(`socket ${where}`);
    process.nextTick(() => this.destroy(error));
    return this;
  };

  const config = JSON.parse(fs.readFileSync(path.join(root, 'vercel.json'), 'utf8')), routes = apiRoutes(root), dist = path.join(root, 'dist');
  const { build } = await import('esbuild');
  const voice = Buffer.from((await build({ entryPoints: [path.join(dist, 'receptionist/signalwire-browser.js')], bundle: true, minify: true, write: false, format: 'esm', platform: 'browser', target: 'es2022', logLevel: 'silent' })).outputFiles[0].contents);
  const server = http.createServer(async (req, res) => {
    try {
      const origin = `http://${req.headers.host}`, url = new URL(req.url, origin);
      if (url.pathname === '/__practice/outside') { res.writeHead(200, { 'Content-Type': TYPES['.json'], 'Cache-Control': 'no-store' }); return res.end(JSON.stringify(outside)); }
      const extra = headersFor(config, url.pathname);
      let route = matchApi(routes, url.pathname), target = url;
      if (!route) {
        const file = staticFile(dist, url.pathname);
        if (file) {
          res.writeHead(200, { 'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream', ...extra });
          return res.end(file.endsWith(path.join('receptionist', 'signalwire-browser.js')) ? voice : fs.readFileSync(file));
        }
        const moved = rewriteFor(config, url);
        if (moved) { target = new URL(moved, origin); route = matchApi(routes, target.pathname); }
      }
      if (!route) { res.writeHead(404, { 'Content-Type': TYPES['.txt'] }); return res.end('Not found.'); }
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const headers = new Headers(); for (const [name, value] of Object.entries(req.headers)) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
      if (!headers.has('x-forwarded-for')) headers.set('x-forwarded-for', '127.0.0.1');
      const module = await import(pathToFileURL(route.file).href);
      const answer = await module.default.fetch(new Request(target, { method: req.method, headers, ...(['GET', 'HEAD'].includes(req.method) ? {} : { body: Buffer.concat(chunks) }) }));
      res.writeHead(answer.status, { ...extra, ...Object.fromEntries(answer.headers) });
      if (answer.body && req.method !== 'HEAD') for await (const chunk of answer.body) res.write(chunk);
      res.end();
    } catch (error) {
      log(`[practice] ${error?.stack || error}`);
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': TYPES['.txt'] });
      res.end('The practice copy could not answer.');
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  const address = `http://127.0.0.1:${server.address().port}`;
  log(`Practice copy: ${address}`);
  return { address, outside, close: () => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }) };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) await start({ port: Number(process.env.PORT ?? 4391) });
