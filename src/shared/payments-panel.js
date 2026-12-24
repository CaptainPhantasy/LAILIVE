// The Payments panel, shared by the owner workspace and the platform console.
// Three steps in the owner's words: add a Stripe key, test it, switch it on.
// The key field is cleared after every save; the server only ever sends back
// the key's ending, so nothing secret is held in the page. The box asks browsers and
// password managers not to fill a saved sign-in password into it (new-password).
const STATES = {
  none: ['Not set up', 'idle'],
  saved: ['Key saved, not tested', 'idle'],
  failed: ['Test did not pass', 'bad'],
  tested: ['Ready to switch on', 'ready'],
  on: ['On', 'good'],
  paused: ['Off for new invoices', 'idle'],
  reenter: ['Enter the key again', 'bad'],
  environment: ['Set by the server', 'good'],
};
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
const when = value => value ? new Date(value).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
const ACTION_WORDS = { key_added: 'Key added', key_replaced: 'Old key retired', key_removed: 'Key removed', test_passed: 'Test passed', test_failed: 'Test did not pass', switched_on: 'Switched on', switched_off: 'Switched off', test_link_made: '$1 check link made', test_payment_received: '$1 check payment received' };

export function mountPaymentsPanel(root, { endpoint, who = 'you' }) {
  root.classList.add('pay');
  const live = el('p', { class: 'pay-live', role: 'status', 'aria-live': 'polite' });
  const pill = el('span', { class: 'pay-pill' });
  const facts = el('dl', { class: 'pay-facts' });
  const checks = el('ul', { class: 'pay-checks' });
  const log = el('ol', { class: 'pay-log' });
  const keyInput = el('input', { id: `${endpoint.replace(/\W/g, '')}-key`, name: 'stripe-key', type: 'password', autocomplete: 'new-password', 'data-1p-ignore': 'true', 'data-lpignore': 'true', 'data-bwignore': 'true', 'data-form-type': 'other', spellcheck: 'false', autocapitalize: 'off', placeholder: 'rk_test_… or rk_live_…', maxlength: '260', required: true });
  const show = el('button', { type: 'button', class: 'pay-quiet', 'aria-pressed': 'false', text: 'Show' });
  show.addEventListener('click', () => { const hidden = keyInput.type === 'password'; keyInput.type = hidden ? 'text' : 'password'; show.textContent = hidden ? 'Hide' : 'Show'; show.setAttribute('aria-pressed', String(hidden)); });
  const save = el('button', { type: 'submit', class: 'pay-primary', text: 'Save and test' });
  const test = el('button', { type: 'button', text: 'Test again' });
  const on = el('button', { type: 'button', class: 'pay-primary', text: 'Switch payments on' });
  const off = el('button', { type: 'button', text: 'Switch off' });
  const check = el('button', { type: 'button', text: 'Make a $1 test payment' });
  const remove = el('button', { type: 'button', class: 'pay-danger', text: 'Remove key' });
  const checkOut = el('p', { class: 'pay-checklink' });
  const stateRow = el('div', { class: 'pay-actions' }, on, off, check, remove);
  let busy = false;

  async function call(body, waiting, done = '') {
    if (busy) return null;
    busy = true; root.setAttribute('aria-busy', 'true');
    for (const button of root.querySelectorAll('button')) button.disabled = true;
    live.className = 'pay-live'; live.textContent = waiting;
    try {
      const response = await fetch(endpoint, { method: body ? 'POST' : 'GET', headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) }, credentials: 'same-origin', cache: 'no-store', ...(body ? { body: JSON.stringify(body) } : {}) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'That did not work. Try again in a minute.');
      render(data);
      if (done && !data.result && !data.testLink) { live.className = 'pay-live pay-good'; live.textContent = done; }
      else if (!body && !['reenter', 'environment'].includes(data.state)) { live.className = 'pay-live'; live.textContent = ''; }
      return data;
    } catch (error) {
      live.className = 'pay-live pay-bad'; live.textContent = error.message;
      return null;
    } finally {
      busy = false; root.removeAttribute('aria-busy');
      for (const button of root.querySelectorAll('button')) button.disabled = false;
      sync(root.dataset.state);
    }
  }
  function sync(state) {
    const hasKey = ['saved', 'failed', 'tested', 'on', 'paused'].includes(state);
    test.hidden = !hasKey; remove.hidden = !hasKey;
    on.hidden = !['tested', 'paused'].includes(state); off.hidden = state !== 'on';
    check.hidden = !(state === 'on' && root.dataset.mode === 'test');
    save.textContent = hasKey ? 'Replace key and test' : 'Save and test';
    stateRow.hidden = ![on, off, check, remove].some(button => !button.hidden);
  }
  function render(data) {
    const [label, tone] = STATES[data.state] || STATES.none;
    root.dataset.state = data.state; root.dataset.mode = data.mode || '';
    pill.textContent = data.state === 'on' ? `On, ${data.mode} mode` : label;
    pill.className = `pay-pill pay-${tone}`;
    facts.replaceChildren(
      ...(data.keyHint ? [el('dt', { text: 'Key' }), el('dd', { class: 'pay-mono', text: data.keyHint })] : []),
      ...(data.mode ? [el('dt', { text: 'Mode' }), el('dd', { text: data.mode === 'live' ? 'Live: real payments' : 'Test: no real money moves. Customer invoices go out without a pay link; only invoices to your own address get a test one.' })] : []),
      ...(data.testedAt ? [el('dt', { text: 'Last test' }), el('dd', { text: when(data.testedAt) })] : []),
      ...(data.enabledAt ? [el('dt', { text: 'Switched on' }), el('dd', { text: when(data.enabledAt) })] : []),
      ...(data.testPaidAt ? [el('dt', { text: '$1 check' }), el('dd', { text: `Received ${when(data.testPaidAt)}` })] : []),
    );
    checks.replaceChildren(...(data.checks?.items || []).map(item => el('li', { class: item.ok ? 'pay-ok' : 'pay-no' }, el('span', { class: 'pay-mark', 'aria-hidden': 'true' }), el('span', {}, el('b', { text: item.label }), ' ', item.message))));
    checks.hidden = !data.checks?.items?.length;
    log.replaceChildren(...(data.recent || []).map(entry => el('li', {}, el('span', { text: ACTION_WORDS[entry.action] || entry.action }), el('span', { class: 'pay-muted', text: `${entry.actor} · ${when(entry.at)}` }))));
    if (data.state === 'reenter') { live.className = 'pay-live pay-bad'; live.textContent = 'The server’s secret changed, so the saved key can no longer be read. Paste the key again; nothing was charged.'; }
    else if (data.state === 'environment') { live.className = 'pay-live'; live.textContent = 'Stripe is set up on the server. Add a key here to manage it from this screen instead.'; }
    else if (data.result) { live.className = `pay-live ${data.result.passed ? 'pay-good' : 'pay-bad'}`; live.textContent = data.result.summary; }
    if (data.testLink) { checkOut.replaceChildren('Open ', el('a', { href: data.testLink, target: '_blank', rel: 'noopener noreferrer', text: 'the $1 test payment' }), ' and pay with card 4242 4242 4242 4242, any future date and any CVC. This panel shows it within a few seconds.'); poll(); }
    sync(data.state);
  }
  let polling;
  function poll() {
    clearInterval(polling);
    let tries = 0;
    polling = setInterval(async () => {
      tries += 1;
      const response = await fetch(endpoint, { credentials: 'same-origin', cache: 'no-store' }).catch(() => null);
      const data = response?.ok ? await response.json() : null;
      if (data?.testPaidAt) { clearInterval(polling); render(data); checkOut.textContent = ''; live.className = 'pay-live pay-good'; live.textContent = 'Test payment received. Pay links and payment notices both work.'; }
      if (tries > 90) clearInterval(polling);
    }, 4000);
  }

  const form = el('form', { class: 'pay-form', onsubmit: async event => {
    event.preventDefault();
    const key = keyInput.value.trim();
    if (!key) return;
    const data = await call({ action: 'save', key }, 'Saving the key and testing it with Stripe…');
    if (data) { keyInput.value = ''; keyInput.type = 'password'; show.textContent = 'Show'; }
  } },
    el('label', { for: keyInput.id, text: 'Stripe secret or restricted key' }),
    el('div', { class: 'pay-keyrow' }, keyInput, show),
    el('p', { class: 'pay-muted', text: 'Best: a restricted key with Payment Links, Prices, Products and Webhook Endpoints set to Write. Find it in Stripe under Developers, then API keys. It is stored encrypted and never shown again.' }),
    el('div', { class: 'pay-actions' }, save, test));
  test.addEventListener('click', () => call({ action: 'test' }, 'Testing the key with Stripe…'));
  on.addEventListener('click', () => call({ action: 'enable' }, 'Registering payment notices with Stripe…', root.dataset.mode === 'test' ? 'Test payments are on. Make the $1 test payment below. Customer invoices carry no pay link until you replace this with a live key.' : 'Payments are on. New invoices carry a pay link, and Easy Street hears each payment.'));
  off.addEventListener('click', () => call({ action: 'disable' }, 'Switching payments off…', 'Payments are off for new invoices. Invoices already sent can still be paid, and those payments are still recorded.'));
  check.addEventListener('click', () => call({ action: 'test_link' }, 'Making a $1 test payment link…'));
  remove.addEventListener('click', () => { if (confirmRemove()) call({ action: 'remove' }, 'Removing the key…', 'The key is removed. Its ending stays in the log.'); });
  let armed = false, armTimer;
  function confirmRemove() {
    if (armed) { armed = false; clearTimeout(armTimer); remove.textContent = 'Remove key'; return true; }
    armed = true; remove.textContent = 'Press again to remove';
    armTimer = setTimeout(() => { armed = false; remove.textContent = 'Remove key'; }, 4000);
    return false;
  }

  root.replaceChildren(
    el('div', { class: 'pay-head' }, el('h2', { text: 'Payments' }), pill),
    el('p', { class: 'pay-lede', text: `Customers pay invoices online by card. Add ${who === 'you' ? 'your' : 'the company’s'} Stripe key, test it, and switch it on. No developer needed.` }),
    el('div', { class: 'pay-grid' },
      el('div', { class: 'pay-steps' },
        el('ol', { class: 'pay-flow' },
          el('li', {}, el('b', { text: 'Add the key' }), el('span', { text: 'Paste it once. It is encrypted at once.' })),
          el('li', {}, el('b', { text: 'Test it' }), el('span', { text: 'Easy Street asks Stripe what the key may do.' })),
          el('li', {}, el('b', { text: 'Switch on' }), el('span', { text: 'Easy Street registers its own payment notices.' }))),
        form,
        stateRow,
        checkOut,
        live),
      el('div', { class: 'pay-side' }, el('div', { class: 'pay-status' }, facts, checks), el('div', { class: 'pay-history' }, el('h3', { text: 'Recent changes' }), log))));
  call(null, 'Loading payment settings…');
}
