// The monthly report page a client company receives, in that company's own name and
// colour rather than Legacy AI's. Tables and inline styles, so Gmail, Outlook and phone
// clients show it alike; the plain-text body always travels with it. The platform's
// name is left out of client mail until the owner chooses to show it.
import { esc, bodyBlocks } from './email.js';
import { readableAccent } from './colors.js';
export { readableAccent };

const INK = '#1D2822', MUTED = '#4C5C51', RULE = '#D5DBD3', GROUND = '#F4F5F2';
const SERIF = "Georgia, 'Times New Roman', serif";
const SANS = 'Arial, Helvetica, sans-serif';

export function clientReportPage({ company, domain = '', colour, heading, body, preheader = '' }) {
  const accent = readableAccent(colour);
  const site = domain ? `<a href="https://${esc(domain)}" style="color:${accent};text-decoration:none">${esc(domain)}</a>` : '';
  const blocks = bodyBlocks(body, { accent, action: accent, link: accent });
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${esc(heading)}</title></head>
<body style="margin:0;padding:0;background:${GROUND}">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:${GROUND}">${esc(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${GROUND}"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;background:#FFFFFF;border:1px solid ${RULE};border-top:4px solid ${accent}">
<tr><td style="padding:26px 36px 0 36px;font-family:${SERIF};font-size:20px;line-height:26px;color:${accent}">${esc(company)}</td></tr>
<tr><td style="padding:18px 36px 8px 36px">
<h1 style="margin:0 0 16px 0;font-family:${SERIF};font-size:28px;line-height:34px;font-weight:normal;color:${INK}">${esc(heading)}</h1>
${blocks}
</td></tr>
<tr><td style="padding:0 36px 26px 36px">
<div style="border-top:1px solid ${RULE};margin:6px 0 10px 0;font-size:0;line-height:0">&nbsp;</div>
<p style="margin:0;font-family:${SANS};font-size:12px;line-height:18px;color:${MUTED}">${esc(company)}${site ? ` &nbsp;&middot;&nbsp; ${site}` : ''}</p>
</td></tr>
</table>
</td></tr></table>
</body></html>`;
}
