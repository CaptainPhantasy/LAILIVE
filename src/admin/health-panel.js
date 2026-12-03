// Platform health card: the newest result of each scheduled check, open incidents,
// and 30 days of this company's activity. Read-only; reuses the console's row styles.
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
const label = kind => ({ http: 'Page', tls: 'Certificate', service: 'Service' }[kind] || kind);
const money = cents => `$${(Number(cents) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function summarize(data) {
  if (!data.checks.length) return 'No checks have run in the last three days.';
  return data.failing
    ? `${data.failing} of ${data.checks.length} checks failing · last run ${when(data.lastRun)}`
    : `All ${data.checks.length} checks passing · last run ${when(data.lastRun)}`;
}

export function mountHealthPanel(root, { onSignedOut = () => {} } = {}) {
  root.classList.add('fs');
  const summary = el('p', { class: 'fs-live', role: 'status', 'aria-live': 'polite' });
  const list = el('div', { class: 'fs-rows', role: 'list' });
  const open = el('div', { class: 'fs-rows', role: 'list', 'aria-label': 'Open incidents' });
  const activity = el('p', { class: 'note' });
  const refresh = el('button', { class: 'secondary', type: 'button', text: 'Check again' });
  root.replaceChildren(
    el('div', { class: 'fs-head' },
      el('div', {}, el('h2', { text: 'Platform health' }), el('p', { class: 'note', text: 'The latest result of each scheduled check, and any problem still open. Failures are emailed to you once per incident.' })),
      refresh),
    summary, list, open, activity);

  async function load() {
    root.setAttribute('aria-busy', 'true'); summary.classList.remove('error');
    try {
      const response = await fetch('/api/admin/health', { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } });
      if (response.status === 401 || response.status === 403) { onSignedOut(); return; }
      const data = await response.json();
      if (!response.ok) throw new Error(data?.error || 'Platform health could not be read.');
      summary.textContent = summarize(data);
      if (data.failing) summary.classList.add('error');
      list.replaceChildren(...data.checks.map(check => el('div', { class: 'fs-row', role: 'listitem' },
        el('div', { class: 'fs-name' }, el('span', { text: check.target }), el('small', { text: label(check.kind) })),
        el('span', { class: `fs-pill ${check.ok ? 'fs-good' : 'fs-bad'}`, text: check.ok ? 'OK' : 'Failing' }),
        el('div', { class: 'fs-used' }, el('span', { text: check.detail || '' }), el('small', { text: when(check.at) })),
        el('span', {}))));
      // Open incidents stay listed even when their last check fell out of the window.
      open.replaceChildren(...(data.incidents || []).map(incident => el('div', { class: 'fs-row', role: 'listitem' },
        el('div', { class: 'fs-name' }, el('span', { text: incident.target }), el('small', { text: `Open incident · ${label(incident.kind)}` })),
        el('span', { class: 'fs-pill fs-bad', text: 'Open' }),
        el('div', { class: 'fs-used' }, el('span', { text: incident.detail || '' }), el('small', { text: `since ${when(incident.since)}` })),
        el('span', {}))));
      const a = data.activity30d || {};
      const parts = [a.calls != null && `${a.calls} calls`, a.documentsSent != null && `${a.documentsSent} documents sent`, a.paidCents != null && `${money(a.paidCents)} marked paid`, a.inquiries != null && `${a.inquiries} inquiries`].filter(Boolean);
      activity.textContent = parts.length ? `Last 30 days on this deployment: ${parts.join(' · ')}.` : '';
    } catch (error) { summary.textContent = error.message; summary.classList.add('error'); }
    finally { root.removeAttribute('aria-busy'); }
  }
  refresh.addEventListener('click', load);
  load();
  return { refresh: load };
}
