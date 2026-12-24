// Plain words for the scheduled checks (lib/monitoring.js, lib/service-checks.js), and
// what a client would notice when one fails. Pure, so the tests can run it in Node.
const host = value => { try { return new URL(value).hostname; } catch { return value; } };
const path = value => { try { const u = new URL(value); return u.pathname === '/' ? '' : u.pathname; } catch { return ''; } };

export function plainCheck(check) {
  const target = String(check.target || '');
  if (check.kind === 'http') return { name: path(target) ? `Web page ${path(target)}` : `Website ${host(target)}`, impact: 'Visitors may see an error instead of the page.' };
  if (check.kind === 'tls') return { name: `Security certificate for ${target}`, impact: 'Browsers may warn visitors that the site is not safe.' };
  if (/^Email sending/.test(target)) return { name: 'Email sending', impact: 'Quotes, invoices and replies may not be delivered.' };
  const phone = /^Phone line (\+?\d+)/.exec(target);
  if (phone) return { name: `Phone line ${phone[1]}`, impact: 'Callers may not reach the receptionist.' };
  if (/^AI credits/.test(target)) return { name: 'AI credit', impact: 'Email answers, research briefs and the Board stop until it is topped up.' };
  if (/^Owner email intake/.test(target)) return { name: 'Email to Darla', impact: 'Emails sent to Darla wait unanswered.' };
  return { name: target.replace(/\s*\([^)]*\)\s*$/, '') || 'Check', impact: '' };
}

// The monitor runs every hour at minute 41 (vercel.json cron "41 * * * *", UTC; every
// US zone is offset by whole hours, so it is :41 locally too).
export function nextRun(now = Date.now()) {
  const next = new Date(now);
  next.setUTCSeconds(0, 0);
  if (next.getUTCMinutes() >= 41) next.setUTCHours(next.getUTCHours() + 1);
  next.setUTCMinutes(41);
  return next;
}

// Failing first; an open incident folds into its own check row instead of a second list.
export function healthRows(data) {
  const open = new Map((data.incidents || []).map(incident => [`${incident.kind}|${incident.target}`, incident]));
  const rows = (data.checks || []).map(check => ({ ...check, since: open.get(`${check.kind}|${check.target}`)?.since || null }));
  for (const incident of data.incidents || []) if (!rows.some(row => row.kind === incident.kind && row.target === incident.target)) rows.push({ kind: incident.kind, target: incident.target, ok: false, detail: incident.detail, at: null, since: incident.since });
  return rows.sort((a, b) => Number(a.ok) - Number(b.ok) || plainCheck(a).name.localeCompare(plainCheck(b).name));
}

// 'good' | 'bad' | 'stopped'
export const toneOf = data => !data?.checks?.length ? 'stopped' : data.failing || data.incidents?.length ? 'bad' : 'good';
