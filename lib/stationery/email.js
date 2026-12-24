// Branded HTML email for Legacy AI, in the stationery's own system: white paper,
// the forest lockup, one forest accent, hairline rules, Georgia headings over an
// Arial body, and the same two-line contact footer as the printed documents.
// Built from tables with inline styles so Gmail, Outlook and phone clients show
// it the same way. The plain-text body always travels alongside it.

const FOREST = '#244337', INK = '#1D2822', MUTED = '#4C5C51', RULE = '#ABB7AC', PALE = '#E9EDE6';
// Whose email it is. Legacy AI's own theme is the approved one; a client company's carries its
// own name, logo, contact lines and three colors (primary for headings and rules, secondary for
// the button to press, tertiary for links). `theme` is left out for Legacy AI's own mail.
const OWN = { accent: FOREST, action: FOREST, link: FOREST };
export const themeOf = ({ name, colors, logo = null, contact }) => ({ name, accent: colors.primary, action: colors.secondary, link: colors.tertiary, logo, contact });
const SERIF = "Georgia, 'Times New Roman', serif";
const SANS = 'Arial, Helvetica, sans-serif';

export const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const URL_PATTERN = /\bhttps:\/\/[^\s<>"']+/g;
// Escape a line of plain text and turn its https links into links.
function linkify(line, theme) {
  let out = '', last = 0;
  for (const match of line.matchAll(URL_PATTERN)) {
    const url = match[0].replace(/[.,;:)]+$/, '');
    out += esc(line.slice(last, match.index));
    out += `<a href="${esc(url)}" style="color:${theme.link};text-decoration:underline;word-break:break-all">${esc(url)}</a>`;
    last = match.index + url.length;
  }
  return out + esc(line.slice(last));
}

const paragraphStyle = `margin:0 0 14px 0;font-family:${SANS};font-size:15px;line-height:22px;color:${INK}`;

// Plain-text body to HTML blocks: blank-line paragraphs, "- " lists, and a
// "Label:" line followed by a lone link becomes a button.
export function bodyBlocks(body, theme = OWN) {
  const link = line => linkify(line, theme);
  const blocks = String(body ?? '').replace(/\r\n/g, '\n').split(/\n\s*\n/).map(block => block.split('\n').map(line => line.trimEnd())).filter(lines => lines.some(Boolean));
  return blocks.map(lines => {
    if (lines.every(line => /^\s*- /.test(line))) {
      return `<ul style="margin:0 0 14px 0;padding-left:20px">${lines.map(line => `<li style="font-family:${SANS};font-size:15px;line-height:22px;color:${INK};margin:0 0 4px 0">${link(line.replace(/^\s*- /, ''))}</li>`).join('')}</ul>`;
    }
    const last = lines[lines.length - 1].trim();
    if (lines.length >= 2 && /^https:\/\/\S+$/.test(last) && lines[lines.length - 2].trim().endsWith(':')) {
      const label = lines[lines.length - 2].trim().replace(/:$/, '');
      const before = lines.slice(0, -2);
      return `${before.length ? `<p style="${paragraphStyle}">${before.map(link).join('<br>')}</p>` : ''}${button(shortLabel(label), last, { theme })}`;
    }
    return `<p style="${paragraphStyle}">${lines.map(link).join('<br>')}</p>`;
  }).join('');
}
const shortLabel = label => label.length > 60 ? 'Open' : label;

export function button(label, url, { secondary = false, theme = OWN } = {}) {
  const edge = secondary ? theme.accent : theme.action, fill = secondary ? '#FFFFFF' : edge, color = secondary ? edge : '#FFFFFF';
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 16px 0"><tr><td style="background:${fill};border:1px solid ${edge};border-radius:3px"><a href="${esc(url)}" style="display:inline-block;padding:11px 20px;font-family:${SANS};font-size:14px;font-weight:bold;letter-spacing:0.3px;color:${color};text-decoration:none">${esc(label)}</a></td></tr></table>`;
}

export function summaryTable(rows, theme = OWN) {
  const filled = rows.filter(([, value]) => value);
  if (!filled.length) return '';
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:6px 0 20px 0;border-top:1px solid ${RULE}">${filled.map(([label, value], index) => {
    const last = index === filled.length - 1 && /total|due/i.test(label);
    return `<tr><td style="padding:9px 0;border-bottom:1px solid ${last ? theme.accent : RULE};font-family:${SANS};font-size:11px;font-weight:bold;letter-spacing:1px;text-transform:uppercase;color:${MUTED}">${esc(label)}</td><td align="right" style="padding:9px 0;border-bottom:1px solid ${last ? theme.accent : RULE};font-family:${SANS};font-size:${last ? 18 : 15}px;font-weight:${last ? 'bold' : 'normal'};color:${last ? theme.accent : INK}">${esc(value)}</td></tr>`;
  }).join('')}</table>`;
}

export const DEFAULT_CONTACT = { website: 'legacyai.space', email: 'douglas@legacyai.space', phone: '812-412-3454', place: 'Brown County, Indiana' };

// A client's logo in an email, 52 pixels tall at most, with the name beside it unless the logo
// is a wide one that already spells it. Mail programs that hide pictures show the name.
function clientMark({ name, logo, accent }) {
  const words = `<span style="font-family:${SERIF};font-size:19px;line-height:23px;color:${accent}">${esc(name)}</span>`;
  if (!logo) return words;
  const scale = Math.min(200 / logo.width, 52 / logo.height), width = Math.max(1, Math.round(logo.width * scale)), height = Math.max(1, Math.round(logo.height * scale));
  const wide = logo.width / logo.height >= 1.8;
  const picture = `<img src="${esc(logo.url)}" width="${width}" height="${height}" alt="${wide ? esc(name) : ''}" style="display:block;border:0;width:${width}px;height:${height}px">`;
  return wide ? picture : `<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td valign="middle" style="padding-right:12px">${picture}</td><td valign="middle">${words}</td></tr></table>`;
}

// A complete email page.
//   origin    public site origin, for the hosted lockup image
//   label     small caps line above the heading, e.g. "Quote Q-014"
//   heading   serif heading; omitted for routine notices
//   content   inner HTML (use bodyBlocks, summaryTable, button)
//   preheader inbox preview text
//   theme     a client company's own look (themeOf); left out for Legacy AI's own mail
export function emailPage({ origin = 'https://legacyai.space', label = '', heading = '', content = '', preheader = '', note = '', theme = null, contact = theme ? theme.contact : DEFAULT_CONTACT } = {}) {
  const { accent, link } = theme || OWN, own = !theme;
  const mark = own ? `<img src="${esc(`${new URL(origin).origin}/brand/legacy-ai-lockup-email.png`)}" width="138" height="23" alt="Legacy AI" style="display:block;border:0;width:138px;height:auto">` : clientMark(theme);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${esc(heading || label || (own ? 'Legacy AI' : theme.name))}</title></head>
<body style="margin:0;padding:0;background:#F4F5F2">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:#F4F5F2">${esc(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#F4F5F2"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;background:#FFFFFF;border:1px solid #DDE2DA${own ? '' : `;border-top:4px solid ${accent}`}">
<tr><td style="padding:28px 36px 0 36px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
<td valign="middle">${mark}</td>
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
<tr><td style="font-family:${SANS};font-size:12px;font-weight:bold;color:${link}">${contact.website ? `<a href="https://${esc(contact.website)}" style="color:${link};text-decoration:none">${esc(contact.website)}</a>` : esc(theme?.name)}</td><td align="right" style="font-family:${SANS};font-size:12px;color:${MUTED}">${esc(contact.place)}</td></tr>
<tr><td colspan="2" style="padding-top:4px;font-family:${SANS};font-size:12px;color:${MUTED}">${[contact.email, contact.phone].filter(Boolean).map(esc).join(' &nbsp;&middot;&nbsp; ')}</td></tr>
</table>
</td></tr>
</table>
</td></tr></table>
</body></html>`;
}

// Wrap any plain-text notice (owner reports, reminders, drafts for review) in
// the branded page without changing its words.
export function brandedNotice({ subject, body, origin, theme = null }) {
  return emailPage({ origin, theme, label: '', heading: '', content: `<p style="margin:0 0 18px 0;font-family:${SERIF};font-size:21px;line-height:27px;color:${INK}">${esc(subject)}</p>${bodyBlocks(body, theme || undefined)}`, preheader: String(body ?? '').split('\n').find(Boolean) || subject });
}

export const COLORS = { FOREST, INK, MUTED, RULE, PALE };
