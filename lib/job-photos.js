import { randomUUID, createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import { sql } from 'drizzle-orm';

// Before and after photos for a job: the checklist the technician works through on the
// job page, and the pictures kept with the job.
//
// Storage is the database, the same way the app already keeps quote photos
// (legacy_quote_photos): the picture as base64 text in its own table, served only
// through a signed link. No file store or outside service is involved. Pictures are
// shrunk on the phone before they are sent (dist/job-photos.js), and the server
// refuses anything over 2.5 MB, the limit quote photos already use.
export const PHOTO_SLOTS = ['before', 'after'];
export const MAX_PHOTO_BYTES = 2500000;
export const MAX_PHOTOS_PER_SLOT = 6;
// The whole upload request: one picture plus the form around it.
export const MAX_UPLOAD_BYTES = 3600000;

const esc = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// What the bytes are, from the bytes themselves; the name and type the phone sent are not trusted.
export function photoType(bytes) {
  if (!bytes || bytes.length < 12) return '';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return '';
}

// Whether the picture is whole. A file can keep its first bytes and still be cut short (a
// dropped connection, a failed conversion on the phone); such a file would show as a broken
// thumbnail and must not count as the job's photo. No image library is used: each format is
// checked by its own structure. A PNG is read chunk by chunk with its checksums and its
// pixel data is unpacked and measured. A JPEG must run from its start marker through its
// frame and scan headers to its end marker. A WebP must be as long as its header says and
// hold an image chunk.
const CRC = (() => { const table = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; table[n] = c >>> 0; } return table; })();
const crc32 = bytes => { let c = 0xffffffff; for (const byte of bytes) c = CRC[(c ^ byte) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function wholePng(bytes) {
  let at = 8, header = null, ended = false; const data = [];
  while (at + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(at), type = bytes.subarray(at + 4, at + 8).toString('latin1');
    if (at + 12 + length > bytes.length) return false;
    if (crc32(bytes.subarray(at + 4, at + 8 + length)) !== bytes.readUInt32BE(at + 8 + length)) return false;
    if (type === 'IHDR') header = { width: bytes.readUInt32BE(at + 8), height: bytes.readUInt32BE(at + 12), depth: bytes[at + 16], colour: bytes[at + 17], interlace: bytes[at + 20] };
    if (type === 'IDAT') data.push(bytes.subarray(at + 8, at + 8 + length));
    at += 12 + length;
    if (type === 'IEND') { ended = true; break; }
  }
  if (!header || !ended || !data.length || !header.width || !header.height || header.width > 20000 || header.height > 20000) return false;
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[header.colour];
  if (!channels) return false;
  try {
    const pixels = inflateSync(Buffer.concat(data), { maxOutputLength: 400000000 });
    // Interlaced pictures pack their rows differently; unpacking cleanly is the check for those.
    return header.interlace ? pixels.length > 0 : pixels.length === header.height * (1 + Math.ceil(header.width * channels * header.depth / 8));
  } catch { return false; }
}
function wholeJpeg(bytes) {
  if (bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) return false;
  let at = 2, frame = false;
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) return false;
    const marker = bytes[at + 1];
    if (marker === 0xff) { at += 1; continue; }
    if (marker >= 0xd0 && marker <= 0xd7 || marker === 0x01) { at += 2; continue; }
    const length = bytes.readUInt16BE(at + 2);
    if (length < 2 || at + 2 + length > bytes.length) return false;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) { if (length < 8 || !bytes.readUInt16BE(at + 5) && !bytes.readUInt16BE(at + 7)) return false; frame = true; }
    // The scan follows; with a frame before it and the end marker at the end, the picture is complete.
    if (marker === 0xda) return frame;
    at += 2 + length;
  }
  return false;
}
function wholeWebp(bytes) {
  if (bytes.readUInt32LE(4) + 8 !== bytes.length + (bytes.length % 2 ? 1 : 0) && bytes.readUInt32LE(4) + 8 !== bytes.length) return false;
  const kind = bytes.subarray(12, 16).toString('latin1');
  return ['VP8 ', 'VP8L', 'VP8X'].includes(kind) && bytes.length >= 20 + bytes.readUInt32LE(16);
}
export function photoIsWhole(bytes, mime = photoType(bytes)) {
  try { return mime === 'image/png' ? wholePng(bytes) : mime === 'image/jpeg' ? wholeJpeg(bytes) : mime === 'image/webp' ? wholeWebp(bytes) : false; }
  catch { return false; }
}

export async function ensureJobPhotoSchema(db) {
  await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS legacy_job_photos (id uuid PRIMARY KEY, job uuid NOT NULL, slot text NOT NULL CHECK (slot IN ('before','after')), mime text NOT NULL, photo text NOT NULL, bytes integer NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`));
  // One row per upload: the page gives each camera form its own id, and a resend of the same
  // upload (a lost reply on a weak signal, a refreshed page) meets this constraint instead of
  // becoming a second photo. A form sent without an id is recognised by its picture instead.
  await db.execute(sql.raw('ALTER TABLE legacy_job_photos ADD COLUMN IF NOT EXISTS upload_key text'));
  await db.execute(sql.raw('CREATE UNIQUE INDEX IF NOT EXISTS legacy_job_photos_upload_idx ON legacy_job_photos(job, upload_key)'));
  await db.execute(sql.raw('CREATE INDEX IF NOT EXISTS legacy_job_photos_job_idx ON legacy_job_photos(job, slot, created_at)'));
  await db.execute(sql.raw('ALTER TABLE legacy_job_photos ENABLE ROW LEVEL SECURITY'));
}

// The photos kept with a job, oldest first, without the picture data.
export async function listJobPhotos(db, jobId) {
  try { return (await db.execute(sql`SELECT id, slot, mime, bytes, created_at FROM legacy_job_photos WHERE job=${jobId}::uuid ORDER BY created_at, id`)).rows; }
  catch (error) { if (['42P01', '42703'].includes(error?.code || error?.cause?.code)) return []; throw error; }
}
export const photoCounts = photos => ({ before: photos.filter(photo => photo.slot === 'before').length, after: photos.filter(photo => photo.slot === 'after').length });

// How many photos each listed job has, for the owner's list. A deployment that has never
// stored a photo has no table and every job simply has none.
export async function photoCountsFor(db, jobIds) {
  const counts = new Map();
  if (!jobIds.length) return counts;
  try {
    const rows = (await db.execute(sql`SELECT job, slot, count(*)::int AS n FROM legacy_job_photos WHERE job IN (${sql.join(jobIds.map(id => sql`${id}::uuid`), sql`, `)}) GROUP BY 1, 2`)).rows;
    for (const row of rows) { const entry = counts.get(row.job) || { before: 0, after: 0 }; entry[row.slot] = Number(row.n); counts.set(row.job, entry); }
  } catch (error) { if (!['42P01', '42703'].includes(error?.code || error?.cause?.code)) throw error; }
  return counts;
}

// Saves one photo. Returns { ok, error }; the words in error are shown to the technician.
// uploadId is the id the page gave this upload; sending the same upload again returns the
// photo already kept (replayed: true) and stores nothing new.
export async function saveJobPhoto(db, { jobId, slot, bytes, uploadId = '' }) {
  if (!PHOTO_SLOTS.includes(slot)) return { ok: false, status: 400, error: 'Choose whether this is a before or an after photo.' };
  if (!bytes || bytes.length < 100) return { ok: false, status: 400, error: 'No photo arrived. Take the photo again.' };
  if (bytes.length > MAX_PHOTO_BYTES) return { ok: false, status: 413, error: 'That photo is too large to keep (over 2.5 MB). Take it again; the page shrinks it before sending when the camera button is used.' };
  const mime = photoType(bytes);
  if (!mime) return { ok: false, status: 400, error: 'That file is not a photo this page can keep. Use the camera, or a JPEG, PNG or WebP picture.' };
  if (!photoIsWhole(bytes, mime)) return { ok: false, status: 400, error: 'That photo did not arrive whole, so it was not kept. Take it again, or choose another photo.' };
  await ensureJobPhotoSchema(db);
  const id = randomUUID();
  const key = /^[A-Za-z0-9-]{16,64}$/.test(String(uploadId)) ? `id:${uploadId}` : `sha:${createHash('sha256').update(slot).update(bytes).digest('hex')}`;
  // One job at a time: the lock is held until this upload is counted and written, so two phones
  // on one job cannot both take the last place, and a resend waits for the first send to finish.
  return db.transaction(async tx => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`job-photos:${jobId}`}, 0))`);
    const already = (await tx.execute(sql`SELECT id, mime, bytes, slot FROM legacy_job_photos WHERE job=${jobId}::uuid AND upload_key=${key}`)).rows[0];
    if (already) return { ok: true, id: already.id, mime: already.mime, bytes: Number(already.bytes), replayed: true };
    const kept = Number((await tx.execute(sql`SELECT count(*)::int AS n FROM legacy_job_photos WHERE job=${jobId}::uuid AND slot=${slot}`)).rows[0].n);
    if (kept >= MAX_PHOTOS_PER_SLOT) return { ok: false, status: 409, error: `This job already has ${MAX_PHOTOS_PER_SLOT} ${slot} photos, which is the most it keeps.` };
    await tx.execute(sql`INSERT INTO legacy_job_photos(id,job,slot,mime,photo,bytes,upload_key) VALUES (${id}::uuid,${jobId}::uuid,${slot},${mime},${bytes.toString('base64')},${bytes.length},${key})`);
    return { ok: true, id, mime, bytes: bytes.length, replayed: false };
  });
}

// One stored photo of a job as a response, or null. The job id comes from the signed link,
// so a link for one job can never read another job's photos.
export async function jobPhotoResponse(db, { jobId, photoId }) {
  if (!/^[a-f0-9-]{36}$/.test(String(photoId || ''))) return null;
  let row;
  try { row = (await db.execute(sql`SELECT mime, photo FROM legacy_job_photos WHERE id=${photoId}::uuid AND job=${jobId}::uuid`)).rows[0]; }
  catch (error) { if (['42P01', '42703'].includes(error?.code || error?.cause?.code)) return null; throw error; }
  if (!row) return null;
  return new Response(Buffer.from(row.photo, 'base64'), { headers: { 'Content-Type': row.mime, 'Cache-Control': 'private, max-age=300', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'", 'Content-Disposition': 'inline' } });
}

// The checklist as the technician reads it: the four status steps with the two photo
// steps in the places they belong. `required` is false for a job made before photos were
// part of the job; such a job shows its steps and can still take photos, but is never held up.
export function jobChecklist(status, counts, required) {
  const order = ['scheduled', 'en_route', 'on_site', 'working', 'done'], at = order.indexOf(status);
  const reached = step => at >= order.indexOf(step);
  const photo = (slot, n, open) => ({ key: `${slot}_photos`, label: `${slot === 'before' ? 'Before' : 'After'} photo${required ? '' : ' (optional)'}`, done: n > 0, detail: n ? `${n} kept` : open ? (required ? 'needed' : 'none yet') : '' });
  return [
    { key: 'en_route', label: 'En route', done: reached('en_route') },
    { key: 'on_site', label: 'On site', done: reached('on_site') },
    photo('before', counts.before, reached('on_site')),
    { key: 'working', label: 'Working', done: reached('working') },
    photo('after', counts.after, reached('working')),
    { key: 'done', label: 'Done', done: reached('done') },
  ];
}

// Why the next step cannot be taken yet, in the technician's words; '' when it can.
export function photoHold(status, counts, required) {
  if (!required) return '';
  if (status === 'on_site' && !counts.before) return 'Take a before photo first. It is part of this job, so the work is on record from the start.';
  if (status === 'working' && !counts.after) return 'Take an after photo first. The job is not done until the finished work is on record.';
  return '';
}

// The photo part of the job page: what is kept, and a camera button for each kind.
export function photoSection({ status, counts, photos, required, tokenValue, canAdd = true }) {
  const src = id => `?token=${encodeURIComponent(tokenValue)}&amp;photo=${id}`;
  const group = slot => {
    const kept = photos.filter(photo => photo.slot === slot), name = slot === 'before' ? 'Before' : 'After';
    const open = canAdd && (slot === 'before' ? status !== 'done' : ['working', 'done'].includes(status)) && kept.length < MAX_PHOTOS_PER_SLOT;
    const waiting = slot === 'after' && !['working', 'done'].includes(status);
    return `<section class="photos" aria-label="${name} photos"><h2>${name} photos${required ? '' : ' <small>(optional)</small>'}</h2>
      ${kept.length ? `<div class="grid">${kept.map((photo, index) => `<a href="${src(photo.id)}"><img src="${src(photo.id)}" alt="${name} photo ${index + 1} of ${kept.length}" loading="lazy" width="160" height="120"></a>`).join('')}</div>` : `<p class="none">${waiting ? 'Taken when the work is under way.' : 'None yet.'}</p>`}
      ${open ? `<form method="post" enctype="multipart/form-data" class="add" data-photo-form><input type="hidden" name="token" value="${esc(tokenValue)}"><input type="hidden" name="action" value="photo"><input type="hidden" name="slot" value="${slot}"><input type="hidden" name="upload_id" value="${randomUUID()}">
        <label class="camera">Take ${kept.length ? 'another' : 'a'} ${slot} photo<input type="file" name="photo" accept="image/*" capture="environment" required></label>
        <p class="ready" data-photo-ready role="status"></p><button>Keep this ${slot} photo</button></form>` : ''}</section>`;
  };
  return `${group('before')}${group('after')}`;
}

// Read-only photos for another page (the customer's sign-off page): pictures only, no buttons.
export function photoGallery({ photos, href }) {
  if (!photos.length) return '';
  const group = slot => { const kept = photos.filter(photo => photo.slot === slot); return kept.length ? `<h3>${slot === 'before' ? 'Before' : 'After'}</h3><div class="grid">${kept.map((photo, index) => `<a href="${href(photo.id)}"><img src="${href(photo.id)}" alt="${slot === 'before' ? 'Before' : 'After'} photo ${index + 1} of ${kept.length}" loading="lazy" width="160" height="120"></a>`).join('')}</div>` : ''; };
  return `<section class="photos"><h2>Photos from the job</h2>${group('before')}${group('after')}</section>`;
}
export const PHOTO_STYLES = '.steps{list-style:none;padding:0;margin:16px 0;border:1px solid #ccc;border-radius:8px}.steps li{display:flex;justify-content:space-between;gap:12px;padding:12px 14px;border-bottom:1px solid #e3e3e3}.steps li:last-child{border-bottom:0}.steps .state{font-size:15px;color:#555;white-space:nowrap}.steps li.done .state{color:#1f6b45;font-weight:600}.steps li.need .state{color:#9b2f25;font-weight:600}.photos{margin:22px 0}.photos h2,.photos h3{font-size:1.1em;margin:0 0 8px}.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(104px,1fr));gap:8px}.grid img{display:block;width:100%;height:104px;object-fit:cover;border-radius:6px;border:1px solid #ccc;background:#f2f2f2}.none{color:#555;margin:0 0 8px}.add{margin-top:10px}.camera{display:block;padding:16px;border:2px dashed #888;border-radius:8px;text-align:center;font-weight:600;cursor:pointer}.camera input{display:block;width:100%;margin-top:10px;font:16px system-ui}.camera:focus-within{outline:3px solid #1d4035;outline-offset:2px}.ready{font-size:15px;color:#555;margin:8px 0 0;min-height:1.2em}.hold{padding:12px 14px;border-left:4px solid #9b2f25;background:#f6e7e4}@media(min-width:900px){.grid{grid-template-columns:repeat(auto-fill,minmax(150px,1fr))}.grid img{height:140px}}';
