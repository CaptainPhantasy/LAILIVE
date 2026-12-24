// Routing the way the Vercel deployment does it, read from the same sources:
// the api/ tree (one function per file, [param] and [...rest] segments) and
// vercel.json (response headers, rewrites). Pure functions, so they are tested
// without starting a server.
import fs from 'node:fs';
import path from 'node:path';

// api/book.js -> /api/book ; api/x/[...path].js -> /api/x/* ; api/x/[id].js -> /api/x/:id
export function apiRoutes(root) {
  const routes = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!/\.(js|mjs)$/.test(entry.name)) continue;
      const relative = path.relative(root, full).replace(/\.(js|mjs)$/, '').split(path.sep);
      if (relative.at(-1) === 'index') relative.pop();
      const segments = relative.map(part => part.startsWith('[...') ? { rest: true } : part.startsWith('[') ? { param: true } : { literal: part });
      routes.push({ file: full, segments, rank: segments.reduce((score, segment) => score * 3 + (segment.literal ? 2 : segment.param ? 1 : 0), 0) });
    }
  };
  walk(path.join(root, 'api'));
  return routes;
}

// A literal file beats a [param], which beats a [...rest], as on Vercel.
export function matchApi(routes, pathname) {
  const parts = pathname.replace(/\/+$/, '').split('/').filter(Boolean);
  let best = null;
  for (const route of routes) {
    const { segments } = route;
    const last = segments.at(-1);
    if (last?.rest ? parts.length <= segments.length - 1 : parts.length !== segments.length) continue;
    if (!segments.every((segment, index) => segment.rest || segment.param || segment.literal === parts[index])) continue;
    if (!best || segments.length > best.segments.length || (segments.length === best.segments.length && route.rank > best.rank)) best = route;
  }
  return best;
}

// vercel.json "source" patterns use path-to-regexp syntax; the ones in this project
// are literals and (.*) groups.
const sourcePattern = source => new RegExp(`^${source.replace(/[.+?^${}|[\]\\]/g, match => (match === '.' ? '\\.' : `\\${match}`)).replace(/\(\\\.\*\)/g, '(.*)').replace(/:[A-Za-z_]+\*/g, '.*').replace(/:[A-Za-z_]+/g, '[^/]+')}$`);
export function headersFor(config, pathname) {
  const found = {};
  // Lower-case names, so a header the function sets itself replaces the configured one
  // instead of being sent beside it (on Vercel the function's value is what arrives).
  for (const rule of config.headers || []) if (sourcePattern(rule.source).test(pathname)) for (const { key, value } of rule.headers) found[key.toLowerCase()] = value;
  return found;
}

// The first matching rewrite, with its named parts filled in and the link's own query kept,
// as the function receives it on Vercel.
export function rewriteFor(config, url) {
  for (const rule of config.rewrites || []) {
    const names = [];
    const pattern = new RegExp(`^${rule.source.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\/:([A-Za-z_]+)(\*)?/g, (_, name, many) => { names.push(name); return many ? '(?:/(.*))?' : '/([^/]+)'; })}$`);
    const found = url.pathname.match(pattern);
    if (!found) continue;
    const to = names.reduce((text, name, index) => text.replace(new RegExp(`:${name}\\*?`, 'g'), () => found[index + 1] ?? ''), rule.destination);
    const own = url.search.slice(1);
    return own ? `${to}${to.includes('?') ? '&' : '?'}${own}` : to;
  }
  return null;
}

// Static files the way the deployment serves them: no clean URLs and no trailing
// slash redirect are configured, so /book and /book/ both answer with
// book/index.html, and a path with no file is a 404.
export function staticFile(root, pathname) {
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch { return null; }
  const file = path.join(root, decoded);
  if (file !== root && !file.startsWith(root + path.sep)) return null;
  if (!fs.existsSync(file)) return null;
  if (fs.statSync(file).isDirectory()) { const index = path.join(file, 'index.html'); return fs.existsSync(index) ? index : null; }
  return file;
}
