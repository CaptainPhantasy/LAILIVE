// FlipSpeak section of a company in the platform console: that company's crew code
// state and the three things the admin does with it: issue a code (shown once),
// switch it off, switch it back on. Confirmations use the console's own dialog.
import { askDialog } from './dialog.js';
import { icon } from './icons.js';
const el = (tag, attrs = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === 'text') node.textContent = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (value !== false && value != null) node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...children.filter(Boolean));
  return node;
};
const when = value => value ? new Date(value).toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'Never';
const ENDPOINT = '/api/admin/flipspeak';

function stateOf(t) {
  if (!t.hasCode) return ['No code yet', 'idle'];
  if (!['provisioning', 'ready'].includes(t.status)) return [`Company ${t.status}`, 'bad'];
  return t.enabled ? ['On', 'good'] : ['Off', 'idle'];
}

export function mountFlipspeakPanel(root, { onSignedOut = () => {}, slug = '', onChange = () => {} } = {}) {
  root.classList.add('fs');
  const live = el('p', { class: 'fs-live', role: 'status', 'aria-live': 'polite' });
  const reveal = el('div', { class: 'fs-reveal', hidden: true });
  const list = el('div', { class: 'fs-rows', role: 'list' });
  root.replaceChildren(
    el('p', { class: 'note', text: 'Each company gets one crew code. Crews type it once on their phone, tablet or computer to use FlipSpeak. A code is shown only when you issue it; issuing a new one stops the old one at once.' }),
    reveal, list, live,
  );
  let busy = false;

  async function call(options) {
    const response = await fetch(ENDPOINT, { credentials: 'same-origin', cache: 'no-store', ...options, headers: { Accept: 'application/json', ...(options?.body ? { 'Content-Type': 'application/json' } : {}) } });
    const data = await response.json().catch(() => ({}));
    if (response.status === 401) { onSignedOut(); throw Error(data.error || 'Sign in to the platform console.'); }
    if (!response.ok) throw Error(data.error || 'That did not go through.');
    return data;
  }

  function showCode(name, code) {
    const copy = el('button', { type: 'button', class: 'btn btn-quiet' }, icon('copy'), el('span', { text: 'Copy code' }));
    copy.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(code); copy.lastChild.textContent = 'Copied'; } catch { copy.lastChild.textContent = 'Select and copy it'; }
    });
    const done = el('button', { type: 'button', class: 'btn btn-quiet', text: 'Done' });
    done.addEventListener('click', () => { reveal.hidden = true; reveal.replaceChildren(); });
    reveal.replaceChildren(
      el('p', { class: 'fs-reveal-title', text: `${name}'s new FlipSpeak code` }),
      el('p', { class: 'fs-code', text: code, 'aria-label': `Code ${code.split('').join(' ')}` }),
      el('p', { class: 'note', text: 'Write it down or copy it now. It will not be shown again; if it is lost, issue a new one.' }),
      el('div', { class: 'fs-actions' }, copy, done),
    );
    reveal.hidden = false;
    reveal.scrollIntoView({ block: 'nearest', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  }

  async function act(t, action) {
    if (busy) return;
    if (action === 'issue' && t.hasCode && !(await askDialog({ title: `Issue a new code for ${t.name}?`, body: 'Their current code stops working right away. The new code is shown once.', confirmLabel: 'Issue new code' }))) return;
    if (action === 'off' && !(await askDialog({ title: `Switch FlipSpeak off for ${t.name}?`, body: 'Their crew is signed out within a minute. You can switch it back on with the same code.', confirmLabel: 'Switch off', tone: 'danger' }))) return;
    busy = true; root.setAttribute('aria-busy', 'true');
    live.textContent = action === 'issue' ? `Issuing a code for ${t.name}…` : `Switching FlipSpeak ${action} for ${t.name}…`;
    try {
      const data = await call({ method: 'POST', body: JSON.stringify({ slug: t.slug, action }) });
      if (data.code) showCode(t.name, data.code);
      live.textContent = action === 'issue' ? `${t.name} has a new code.` : `FlipSpeak is ${action} for ${t.name}.`;
      await refresh(false);
    } catch (error) {
      live.textContent = error.message; live.classList.add('error');
    } finally {
      busy = false; root.removeAttribute('aria-busy');
      setTimeout(() => live.classList.remove('error'), 4000);
    }
  }

  function row(t) {
    const [label, tone] = stateOf(t);
    const actions = el('div', { class: 'fs-actions' });
    actions.append(el('button', { type: 'button', class: `btn ${t.hasCode ? 'btn-quiet' : 'btn-primary'}`, 'aria-label': `${t.hasCode ? 'Issue a new code' : 'Issue a code'} for ${t.name}`, text: t.hasCode ? 'New code' : 'Issue code', onclick: () => act(t, 'issue') }));
    if (t.hasCode) actions.append(t.enabled
      ? el('button', { type: 'button', class: 'btn btn-quiet', 'aria-label': `Switch FlipSpeak off for ${t.name}`, text: 'Switch off', onclick: () => act(t, 'off') })
      : el('button', { type: 'button', class: 'btn btn-primary', 'aria-label': `Switch FlipSpeak on for ${t.name}`, text: 'Switch on', onclick: () => act(t, 'on') }));
    return el('div', { class: 'fs-row', role: 'listitem' },
      el('div', { class: 'fs-name' }, el('strong', { text: 'Crew code' }), el('small', { text: t.issuedAt ? `Issued ${when(t.issuedAt)}` : 'Not issued' })),
      el('span', { class: `fs-pill fs-${tone}`, text: label }),
      el('div', { class: 'fs-used' }, el('small', { text: 'Last sign-in' }), el('span', { text: when(t.lastUsedAt) })),
      actions,
    );
  }

  async function refresh(announce = true) {
    try {
      const { tenants } = await call({});
      onChange(tenants);
      const shown = slug ? tenants.filter(t => t.slug === slug) : tenants;
      list.replaceChildren(...(shown.length ? shown.map(row) : [el('p', { class: 'note', text: 'Save the company first, then issue its crew code here.' })]));
      if (announce) live.textContent = '';
    } catch (error) { live.textContent = error.message; }
  }

  refresh();
  return { refresh };
}
