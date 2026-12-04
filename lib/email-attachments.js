// Reading the files in a raw email (RFC 822 source). Only the header block of
// each MIME part is trusted, so a header line pasted or forwarded in the text
// of a message is never taken for a file.

// Every leaf part of a message: its type, how it is disposed, its file name,
// its Content-ID, its transfer encoding and its body as sent.
export function mimeParts(source) {
  const parts = [];
  const visit = (part, depth) => {
    const text = String(part || '');
    const end = text.search(/\r?\n\r?\n/);
    const head = (end >= 0 ? text.slice(0, end) : text).replace(/\r?\n[ \t]+/g, ' ');
    const body = end >= 0 ? text.slice(end).replace(/^\r?\n\r?\n/, '') : '';
    const header = name => new RegExp(`^${name}:\\s*(.*)$`, 'im').exec(head)?.[1] || '';
    const disposition = header('Content-Disposition'), type = header('Content-Type') || 'text/plain';
    const boundary = /^multipart\//i.test(type) && (/boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(type));
    if (boundary) {
      if (depth > 5) return;
      const marker = `--${boundary[1] || boundary[2]}`.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      for (const piece of body.split(new RegExp(`(?:^|\\r?\\n)${marker}(?:--)?[ \\t]*(?:\\r?\\n|$)`)).slice(1)) if (piece.trim()) visit(piece, depth + 1);
      return;
    }
    const named = /filename\*?=(?:"([^"]+)"|([^;\s]+))/i.exec(disposition) || /name\*?=(?:"([^"]+)"|([^;\s]+))/i.exec(type);
    parts.push({
      mime: type.split(';')[0].trim().toLowerCase(),
      attached: /^attachment\b/i.test(disposition),
      filename: (named?.[1] || named?.[2] || '').slice(0, 120),
      id: header('Content-ID').replace(/^<|>$/g, '').trim(),
      encoding: header('Content-Transfer-Encoding').trim().toLowerCase(),
      body,
    });
  };
  visit(source, 0);
  return parts;
}

// The photos he attached, as base64. A photo is an image part that is marked
// as an attachment or carries a file name (Apple Mail sends an attached photo
// as "inline; filename=IMG_2041.jpeg").
// An image the message's own HTML shows by its Content-ID can be either: a
// phone photo placed in the body (Apple Mail does this with every attached
// photo) or a signature logo. They are told apart by what they are: a photo
// from a camera is a JPEG, HEIC or WebP of some size; a logo is small, or a
// PNG, GIF or SVG. So a rendered image counts as his photo only when it is a
// JPEG, HEIC, HEIF or WebP of at least 20,000 bytes, and its file name does
// not call it a logo, banner or signature. This cannot tell every banner from
// every photo, which is why the words must also ask to price the work.
const RENDERED_PHOTO_BYTES = 20000;
export function imageAttachments(source) {
  const parts = mimeParts(source);
  const decoded = part => part.encoding === 'base64' ? Buffer.from(part.body.replace(/\s+/g, ''), 'base64').toString('utf8')
    : part.encoding === 'quoted-printable' ? part.body.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/gi, (match, hex) => String.fromCharCode(parseInt(hex, 16))) : part.body;
  const html = parts.filter(part => part.mime === 'text/html' && !part.attached).map(decoded).join('\n').toLowerCase();
  return parts
    .filter(part => part.mime.startsWith('image/') && (part.attached || part.filename) && part.encoding === 'base64')
    .map(part => ({ part, base64: part.body.replace(/\s+/g, '') }))
    .filter(({ part, base64 }) => {
      if (!base64.length) return false;
      if (part.attached || !(part.id && html.includes(`cid:${part.id.toLowerCase()}`))) return true;
      // A rendered image that names itself as part of a signature is one.
      if (/logo|banner|signature|(?:^|[^a-z])sig(?:[^a-z]|$)|footer|letterhead|icon|badge/i.test(part.filename)) return false;
      return /^image\/(?:jpe?g|heic|heif|webp)$/.test(part.mime) && Math.floor(base64.length * 3 / 4) >= RENDERED_PHOTO_BYTES;
    })
    .map(({ part, base64 }) => ({ filename: part.filename || 'photo', mime: part.mime === 'image/jpg' ? 'image/jpeg' : part.mime, base64 }));
}
