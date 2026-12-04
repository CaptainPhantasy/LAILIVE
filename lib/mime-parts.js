// The files attached to an email, read from its raw source (RFC 5322 / MIME).
// Only what the receipt intake needs: multipart bodies walked to any depth, base64 and
// quoted-printable decoded, and a file's name read from its headers. Nothing is fetched
// and nothing is executed; a part that cannot be decoded is left out.

const unfold = block => block.replace(/\r?\n[ \t]+/g, ' ');

function headersOf(block) {
  const headers = {};
  for (const line of unfold(block).split(/\r?\n/)) {
    const at = line.indexOf(':');
    if (at > 0) headers[line.slice(0, at).trim().toLowerCase()] ||= line.slice(at + 1).trim();
  }
  return headers;
}

// "=?UTF-8?B?...?=" and "=?UTF-8?Q?...?=" in a file name.
const decodeWords = value => String(value || '').replace(/=\?([^?]+)\?([bq])\?([^?]*)\?=/gi, (whole, charset, kind, data) => {
  try {
    const bytes = kind.toLowerCase() === 'b' ? Buffer.from(data, 'base64') : Buffer.from(data.replace(/_/g, ' ').replace(/=([0-9a-f]{2})/gi, (m, hex) => String.fromCharCode(parseInt(hex, 16))), 'latin1');
    return new TextDecoder(charset).decode(bytes);
  } catch { return whole; }
});

// A header parameter: name="x", name=x, or the RFC 2231 form name*=UTF-8''x.
function param(header, name) {
  const text = String(header || '');
  const extended = new RegExp(`;\\s*${name}\\*=(?:[\\w-]*'[\\w-]*')?([^;]+)`, 'i').exec(text);
  if (extended) { try { return decodeURIComponent(extended[1].trim()); } catch { return extended[1].trim(); } }
  const plain = new RegExp(`;\\s*${name}=(?:"((?:[^"\\\\]|\\\\.)*)"|([^;\\s]+))`, 'i').exec(text);
  return plain ? decodeWords((plain[1] ?? plain[2]).replace(/\\(.)/g, '$1')) : '';
}

function decodeBody(body, encoding) {
  const how = String(encoding || '7bit').toLowerCase();
  if (how === 'base64') return Buffer.from(body.replace(/[^A-Za-z0-9+/=]/g, ''), 'base64');
  if (how === 'quoted-printable') return Buffer.from(body.replace(/=\r?\n/g, '').replace(/=([0-9A-Fa-f]{2})/g, (m, hex) => String.fromCharCode(parseInt(hex, 16))), 'latin1');
  return Buffer.from(body, 'latin1');
}

function walk(source, depth, out) {
  if (depth > 8 || out.length >= 40) return;
  const split = /\r?\n\r?\n/.exec(source);
  const head = split ? source.slice(0, split.index) : source;
  const body = split ? source.slice(split.index + split[0].length) : '';
  const headers = headersOf(head);
  const type = (headers['content-type'] || 'text/plain').split(';')[0].trim().toLowerCase();
  if (type.startsWith('multipart/')) {
    const boundary = param(headers['content-type'], 'boundary');
    if (!boundary) return;
    const pieces = body.split(new RegExp(`(?:^|\\r?\\n)--${boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:--)?[ \\t]*(?:\\r?\\n|$)`));
    for (const piece of pieces.slice(1)) if (piece.trim()) walk(piece, depth + 1, out);
    return;
  }
  if (type === 'message/rfc822') return walk(body, depth + 1, out);
  const disposition = headers['content-disposition'] || '';
  const filename = (param(disposition, 'filename') || param(headers['content-type'], 'name')).replace(/[\r\n]+/g, ' ').trim();
  const attached = /^\s*attachment/i.test(disposition) || Boolean(filename);
  if (!attached && type.startsWith('text/')) return;
  let bytes;
  try { bytes = decodeBody(body, headers['content-transfer-encoding']); } catch { return; }
  if (!bytes.length) return;
  out.push({ filename: filename.slice(0, 200), mime: type, bytes, inline: /^\s*inline/i.test(disposition) || Boolean(headers['content-id'] && !/^\s*attachment/i.test(disposition)) });
}

// Every file part of the message: { filename, mime, bytes (Buffer), inline }.
export function attachedFiles(source) {
  const out = [];
  try { walk(String(source || ''), 0, out); } catch { /* an unreadable message has no files */ }
  return out;
}
