import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { readBounded } from './owner-login.js';

// A company's own logo, kept in that company's own database so its documents never depend on
// another site being up. PNG and JPEG only: the PDF needs one of those, and the Company
// details page turns any picture the owner picks (WebP and SVG too) into a PNG first.
export const LOGO_PATH = '/api/company/logo';
export const LOGO_MAX_BYTES = 600_000;
const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
const fail = (status, message) => Object.assign(new Error(message), { status });

// The picture's kind and size, read from its own bytes, never from what the sender says.
export function readPicture(bytes) {
  const b = Buffer.from(bytes);
  if (b.length > 24 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) && b.toString('latin1', 12, 16) === 'IHDR') {
    return { mime: 'image/png', width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  }
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
    let at = 2;
    while (at + 9 < b.length) {
      if (b[at] !== 0xff) return null;
      const marker = b[at + 1], size = b.readUInt16BE(at + 2);
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { mime: 'image/jpeg', width: b.readUInt16BE(at + 7), height: b.readUInt16BE(at + 5) };
      if (size < 2) return null;
      at += 2 + size;
    }
  }
  return null;
}

const ready = new WeakMap();
export function ensureLogoTable(db) {
  if (!ready.has(db)) ready.set(db, (async () => {
    await db.execute(sql.raw('CREATE TABLE IF NOT EXISTS legacy_company_logo (id text PRIMARY KEY, mime text NOT NULL, width integer NOT NULL, height integer NOT NULL, bytes text NOT NULL, version text NOT NULL, source text NOT NULL DEFAULT \'\', updated_at timestamptz NOT NULL DEFAULT now())'));
    await db.execute(sql.raw('ALTER TABLE legacy_company_logo ENABLE ROW LEVEL SECURITY'));
  })().catch(error => { ready.delete(db); throw error; }));
  return ready.get(db);
}

// { mime, width, height, version, bytes } or null. A company with no logo has its name set
// in type instead, so a read that fails is thrown for the caller to decide on.
export async function readLogo(db, { withBytes = false } = {}) {
  await ensureLogoTable(db);
  const row = (await db.execute(withBytes
    ? sql`SELECT mime,width,height,version,source,bytes FROM legacy_company_logo WHERE id='logo'`
    : sql`SELECT mime,width,height,version,source FROM legacy_company_logo WHERE id='logo'`)).rows[0];
  if (!row) return null;
  return { mime: row.mime, width: Number(row.width), height: Number(row.height), version: row.version, source: row.source, ...(withBytes ? { bytes: Buffer.from(row.bytes, 'base64') } : {}) };
}

export async function saveLogo(db, bytes, { source = 'owner' } = {}) {
  const buffer = Buffer.from(bytes);
  if (buffer.length > LOGO_MAX_BYTES) throw fail(413, 'That picture is too large. Pick one under 600 KB.');
  const picture = readPicture(buffer);
  if (!picture) throw fail(400, 'That file is not a picture this page can use. Pick a PNG or JPEG.');
  if (picture.width < 16 || picture.height < 16) throw fail(400, 'That picture is too small to print. Pick a larger one.');
  if (picture.width > 4000 || picture.height > 4000) throw fail(400, 'That picture is too large. Pick one under 4,000 pixels wide.');
  await ensureLogoTable(db);
  const version = createHash('sha256').update(buffer).digest('hex').slice(0, 16);
  await db.execute(sql`INSERT INTO legacy_company_logo(id,mime,width,height,bytes,version,source) VALUES ('logo',${picture.mime},${picture.width},${picture.height},${buffer.toString('base64')},${version},${source}) ON CONFLICT (id) DO UPDATE SET mime=excluded.mime,width=excluded.width,height=excluded.height,bytes=excluded.bytes,version=excluded.version,source=excluded.source,updated_at=now()`);
  return { ...picture, version, source };
}

// GET is public: a customer's mail program fetches the logo in an email. It holds nothing but
// the picture. Only the signed-in owner may change it.
export function createCompanyLogoHandler({ getDb, requireOwner } = {}) {
  return async request => {
    try {
      if (request.method === 'GET' || request.method === 'HEAD') {
        const logo = await readLogo(getDb(), { withBytes: true });
        if (!logo) return new Response('', { status: 404, headers: { 'Cache-Control': 'no-store' } });
        const kept = new URL(request.url).searchParams.get('v') === logo.version;
        return new Response(request.method === 'HEAD' ? null : logo.bytes, { headers: { 'Content-Type': logo.mime, 'Content-Length': String(logo.bytes.length), 'X-Content-Type-Options': 'nosniff', 'Cache-Control': kept ? 'public, max-age=31536000, immutable' : 'public, max-age=300' } });
      }
      await requireOwner(request);
      if (request.method === 'DELETE') {
        await ensureLogoTable(getDb());
        await getDb().execute(sql`DELETE FROM legacy_company_logo WHERE id='logo'`);
        return json({ ok: true, logo: null });
      }
      if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
      if (!String(request.headers.get('content-type') || '').startsWith('application/json')) return json({ error: 'JSON required.' }, 415);
      const raw = await readBounded(request, Math.ceil(LOGO_MAX_BYTES * 1.4));
      if (raw === null) return json({ error: 'That picture is too large. Pick one under 600 KB.' }, 413);
      let body; try { body = JSON.parse(raw || '{}'); } catch { return json({ error: 'Bad request.' }, 400); }
      const encoded = /^data:image\/(?:png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/.exec(String(body?.picture || ''))?.[1];
      if (!encoded) throw fail(400, 'That file is not a picture this page can use. Pick a PNG or JPEG.');
      const saved = await saveLogo(getDb(), Buffer.from(encoded, 'base64'), { source: body.source === 'website' ? 'website' : 'owner' });
      return json({ ok: true, logo: { url: `${LOGO_PATH}?v=${saved.version}`, width: saved.width, height: saved.height } });
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : 500;
      return json({ error: status === 500 ? 'The logo could not be saved. Try again in a minute.' : error.message }, status);
    }
  };
}
