// Platform health: the newest result of each scheduled check, open incidents, and
// 30 days of activity for the company this deployment runs as. Read-only.
// From PR 49 (health card), restyled for the console's health rail: on phones and
// tablets the checks fold under the summary; on desktop they are always shown.
import { icon } from './icons.js';

const el = (tag, attrs = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === 'text') node.textContent = value;
    else if (value !== false && value != null) node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...children.filter(Boolean));
  return node;
};
const when = value => value ? new Date(value).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'never';
const money = cents => `$${(Number(cents) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

import { plainCheck, nextRun, healthRows, toneOf } from './health-model.js';
export { toneOf };

const clock = value => new Date(value).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

export function summarize(data) {
  if (!data.checks.length) return 'Monitoring has stopped: no checks have run in the last three days.';
  const failing = healthRows(data).filter(row => !row.ok).length;
  return failing
    ? `${failing} of ${Math.max(data.checks.length, failing)} checks failing · last run ${when(data.lastRun)}`
    : `All ${data.checks.length} checks passing · last run ${when(data.lastRun)}`;
}

export function mountHealthPanel(root, { onSignedOut = () => {}, onData = () => {}, wide = () => false, now = Date.now } = {}) {
  root.classList.add('health');
  const summary = el('p', { class: 'health-summary', role: 'status', 'aria-live': 'polite' }, el('span', { class: 'mark mark-none', 'aria-hidden': 'true' }), el('span', { text: 'Reading the latest checks…' }));
  const list = el('ul', { class: 'health-list', 'aria-label': 'Latest checks, failing first' });
  const skeleton = el('div', { class: 'health-skeleton', 'aria-hidden': 'true' }, el('span'), el('span'), el('span'));
  const activity = el('p', { class: 'note health-activity' });
  const schedule = el('p', { class: 'note health-schedule' });
  const details = el('details', { class: 'health-details' }, el('summary', { text: 'Every check' }), list, activity);
  const refresh = el('button', { class: 'btn btn-quiet btn-small', type: 'button' }, icon('refresh', { size: 18 }), el('span', { text: 'Reload' }));
  const company = el('p', { class: 'health-for' });
  root.replaceChildren(
    el('div', { class: 'health-head' }, el('h2', {}, icon('pulse'), el('span', { text: 'Platform health' })), refresh),
    company, summary, skeleton, details, schedule);
  const sync = () => { if (wide()) details.open = true; };
  sync();
  addEventListener('resize', sync);
  let loading = false;
  let running = '';

  const item = row => {
    const plain = plainCheck(row);
    const state = row.ok ? 'OK' : row.since ? `Failing since ${when(row.since)}` : 'Failing';
    return el('li', { class: `health-item ${row.ok ? 'is-good' : 'is-bad'}` },
      el('span', { class: `mark ${row.ok ? 'mark-done' : 'mark-alert'}`, 'aria-hidden': 'true' }),
      el('div', {},
        el('strong', { text: plain.name }),
        el('small', { text: state + (row.at ? ` · checked ${when(row.at)}` : '') }),
        !row.ok && plain.impact ? el('small', { class: 'impact', text: plain.impact }) : null,
        !row.ok && row.detail ? el('small', { class: 'health-detail', text: row.detail }) : null));
  };

  async function load() {
    if (loading) return;
    loading = true;
    root.setAttribute('aria-busy', 'true'); refresh.disabled = true;
    try {
      let response;
      try { response = await fetch('/api/admin/health', { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } }); }
      catch { throw new Error('The server could not be reached. Reload in a moment.'); }
      if (response.status === 401 || response.status === 403) { onSignedOut(response.status); return; }
      // Read the body only as JSON we expect; an error page is not shown as text.
      const data = await response.json().catch(() => null);
      if (!response.ok || !data || !Array.isArray(data.checks)) throw new Error(data?.error || 'Platform health could not be read. Reload in a moment.');
      const tone = toneOf(data);
      summary.replaceChildren(el('span', { class: `mark ${tone === 'good' ? 'mark-done' : 'mark-alert'}`, 'aria-hidden': 'true' }), el('span', { text: summarize(data) }));
      summary.dataset.tone = tone;
      const rows = healthRows(data);
      list.replaceChildren(...rows.map(item));
      const a = data.activity30d || {};
      const parts = [a.calls != null && `${a.calls} calls`, a.documentsSent != null && `${a.documentsSent} documents sent`, a.paidCents != null && `${money(a.paidCents)} marked paid`, a.inquiries != null && `${a.inquiries} inquiries`].filter(Boolean);
      activity.textContent = parts.length ? `Last 30 days: ${parts.join(' · ')}.` : '';
      details.hidden = !rows.length && !parts.length;
      // Which Easy Street version answered, so the owner can tell what is live.
      running = data.running?.version ? `${data.running.platform || 'Easy Street'} ${data.running.version} (${data.running.commit}, ${data.running.environment})` : '';
      onData(data);
    } catch (error) {
      summary.replaceChildren(el('span', { class: 'mark mark-alert', 'aria-hidden': 'true' }), el('span', { text: error.message }));
      summary.dataset.tone = 'error';
      onData(null);
    } finally {
      loading = false; skeleton.hidden = true;
      schedule.textContent = `Checks run every hour at :41. Reload shows the newest results; the next run is at ${clock(nextRun(now()))}.${running ? ` This deployment runs ${running}.` : ''}`;
      root.removeAttribute('aria-busy'); refresh.disabled = false;
    }
  }
  refresh.addEventListener('click', load);
  load();
  return { refresh: load, setCompany: name => { company.textContent = name ? `${name}: the company this deployment runs as` : ''; } };
}
