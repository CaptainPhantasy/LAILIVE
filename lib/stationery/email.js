// Branded HTML email for Legacy AI, in the stationery's own system: white paper,
// the forest lockup, one forest accent, hairline rules, Georgia headings over an
// Arial body, and the same two-line contact footer as the printed documents.
// Built from tables with inline styles so Gmail, Outlook and phone clients show
// it the same way. The plain-text body always travels alongside it.

const FOREST = '#244337', INK = '#1D2822', MUTED = '#4C5C51', RULE = '#ABB7AC', PALE = '#E9EDE6';
const SERIF = "Georgia, 'Times New Roman', serif";
const SANS = 'Arial, Helvetica, sans-serif';

export const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const URL_PATTERN = /\bhttps:\/\/[^\s<>"']+/g;
// Escape a line of plain text and turn its https links into links.
function linkify(line) {
  let out = '', last = 0;
  for (const match of line.matchAll(URL_PATTERN)) {
    const url = match[0].replace(/[.,;:)]+$/, '');
    out += esc(line.slice(last, match.index));
    out += `<a href="${esc(url)}" style="color:${FOREST};text-decoration:underline;word-break:break-all">${esc(url)}</a>`;
    last = match.index + url.length;
  }
  return out + esc(line.slice(last));
}

const paragraphStyle = `margin:0 0 14px 0;font-family:${SANS};font-size:15px;line-height:22px;color:${INK}`;

// Plain-text body to HTML blocks: blank-line paragraphs, "- " lists, and a
// "Label:" line followed by a lone link becomes a button.
export function bodyBlocks(body) {
  const blocks = String(body ?? '').replace(/\r\n/g, '\n').split(/\n\s*\n/).map(block => block.split('\n').map(line => line.trimEnd())).filter(lines => lines.some(Boolean));
  return blocks.map(lines => {
    if (lines.every(line => /^\s*- /.test(line))) {
      return `<ul style="margin:0 0 14px 0;padding-left:20px">${lines.map(line => `<li style="font-family:${SANS};font-size:15px;line-height:22px;color:${INK};margin:0 0 4px 0">${linkify(line.replace(/^\s*- /, ''))}</li>`).join('')}</ul>`;
    }
    const last = lines[lines.length - 1].trim();
    if (lines.length >= 2 && /^https:\/\/\S+$/.test(last) && lines[lines.length - 2].trim().endsWith(':')) {
      const label = lines[lines.length - 2].trim().replace(/:$/, '');
      const before = lines.slice(0, -2);
      return `${before.length ? `<p style="${paragraphStyle}">${before.map(linkify).join('<br>')}</p>` : ''}${button(shortLabel(label), last)}`;
    }
    return `<p style="${paragraphStyle}">${lines.map(linkify).join('<br>')}</p>`;
  }).join('');
}
const shortLabel = label => label.length > 60 ? 'Open' : label;

export function button(label, url, { secondary = false } = {}) {
  const fill = secondary ? '#FFFFFF' : FOREST, color = secondary ? FOREST : '#FFFFFF';
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 16px 0"><tr><td style="background:${fill};border:1px solid ${FOREST};border-radius:3px"><a href="${esc(url)}" style="display:inline-block;padding:11px 20px;font-family:${SANS};font-size:14px;font-weight:bold;letter-spacing:0.3px;color:${color};text-decoration:none">${esc(label)}</a></td></tr></table>`;
}

export function summaryTable(rows) {
  const filled = rows.filter(([, value]) => value);
  if (!filled.length) return '';
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:6px 0 20px 0;border-top:1px solid ${RULE}">${filled.map(([label, value], index) => {
    const last = index === filled.length - 1 && /total|due/i.test(label);
    return `<tr><td style="padding:9px 0;border-bottom:1px solid ${last ? FOREST : RULE};font-family:${SANS};font-size:11px;font-weight:bold;letter-spacing:1px;text-transform:uppercase;color:${MUTED}">${esc(label)}</td><td align="right" style="padding:9px 0;border-bottom:1px solid ${last ? FOREST : RULE};font-family:${SANS};font-size:${last ? 18 : 15}px;font-weight:${last ? 'bold' : 'normal'};color:${last ? FOREST : INK}">${esc(value)}</td></tr>`;
  }).join('')}</table>`;
}

export const DEFAULT_CONTACT = { website: 'legacyai.space', email: 'douglas@legacyai.space', phone: '812-412-3454', place: 'Brown County, Indiana' };

// A complete email page.
//   origin    public site origin, for the hosted lockup image
//   label     small caps line above the heading, e.g. "Quote Q-014"
//   heading   serif heading; omitted for routine notices
//   content   inner HTML (use bodyBlocks, summaryTable, button)
//   preheader inbox preview text
export function emailPage({ origin = 'https://legacyai.space', label = '', heading = '', content = '', preheader = '', note = '', contact = DEFAULT_CONTACT } = {}) {
  const logo = `${new URL(origin).origin}/brand/legacy-ai-lockup-email.png`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${esc(heading || label || 'Legacy AI')}</title></head>
<body style="margin:0;padding:0;background:#F4F5F2">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:#F4F5F2">${esc(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#F4F5F2"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;background:#FFFFFF;border:1px solid #DDE2DA">
<tr><td style="padding:28px 36px 0 36px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
<td valign="middle"><img src="${esc(logo)}" width="138" height="23" alt="Legacy AI" style="display:block;border:0;width:138px;height:auto"></td>
<td valign="middle" align="right" style="font-family:${SANS};font-size:10px;font-weight:bold;letter-spacing:1.4px;text-transform:uppercase;color:${MUTED}">${esc(label)}</td>
</tr></table>
<div style="border-top:1px solid ${RULE};margin-top:14px;font-size:0;line-height:0">&nbsp;</div>
</td></tr>
<tr><td style="padding:24px 36px 12px 36px">
${heading ? `<h1 style="margin:0 0 16px 0;font-family:${SERIF};font-size:30px;line-height:34px;font-weight:normal;color:${INK}">${esc(heading)}</h1>` : ''}
${content}
${note ? `<p style="margin:8px 0 0 0;font-family:${SANS};font-size:12px;line-height:18px;color:${MUTED}">${esc(note)}</p>` : ''}
</td></tr>
<tr><td style="padding:0 36px 26px 36px">
<div style="border-top:1px solid ${RULE};margin:10px 0 10px 0;font-size:0;line-height:0">&nbsp;</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
<tr><td style="font-family:${SANS};font-size:12px;font-weight:bold;color:${FOREST}"><a href="https://${esc(contact.website)}" style="color:${FOREST};text-decoration:none">${esc(contact.website)}</a></td><td align="right" style="font-family:${SANS};font-size:12px;color:${MUTED}">${esc(contact.place)}</td></tr>
<tr><td colspan="2" style="padding-top:4px;font-family:${SANS};font-size:12px;color:${MUTED}">${esc(contact.email)} &nbsp;&middot;&nbsp; ${esc(contact.phone)}</td></tr>
</table>
</td></tr>
</table>
</td></tr></table>
</body></html>`;
}

// Wrap any plain-text notice (owner reports, reminders, drafts for review) in
// the branded page without changing its words.
export function brandedNotice({ subject, body, origin }) {
  return emailPage({ origin, label: '', heading: '', content: `<p style="margin:0 0 18px 0;font-family:${SERIF};font-size:21px;line-height:27px;color:${INK}">${esc(subject)}</p>${bodyBlocks(body)}`, preheader: String(body ?? '').split('\n').find(Boolean) || subject });
}

export const COLORS = { FOREST, INK, MUTED, RULE, PALE };
