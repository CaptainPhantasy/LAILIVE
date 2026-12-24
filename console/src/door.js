// The way in: sign in with a passkey, or add one with a set-up phrase or a recovery code.
// Also the page where the administrator looks after passkeys, codes and sign-ins.
import { askDialog } from '../../src/shared/dialog.js';
import { el, when } from '../../src/shared/format.js';
import { icon } from '../../src/shared/icons.js';
import { createPasskey, passkeysWork, touchPasskey } from './passkey.js';
import { eventWords } from './model.js';

const $ = id => document.getElementById(id);
const deviceName = () => /iPhone/.test(navigator.userAgent) ? 'iPhone' : /iPad/.test(navigator.userAgent) ? 'iPad' : /Mac/.test(navigator.userAgent) ? 'Mac' : /Android/.test(navigator.userAgent) ? 'Android phone' : /Windows/.test(navigator.userAgent) ? 'Windows PC' : 'My device';

export function createDoor({ api, show, onSignedIn }) {
  const session = (action, body = {}) => api('/api/session', { method: 'POST', body: JSON.stringify({ action, ...body }) });
  const say = (text, kind = '') => { $('door-status').textContent = text; $('door-status').dataset.kind = kind; };

  /** One fresh passkey touch for one named thing. The server refuses it for anything else. */
  async function touch(purpose) {
    const { id, options } = await session('touch-options', { purpose });
    return { id, response: await touchPasskey(options) };
  }

  const button = (label, run, { primary = true, name = '' } = {}) => {
    const node = el('button', { type: 'button', class: `btn ${primary ? 'btn-primary' : 'btn-quiet'}` }, name ? icon(name) : null, el('span', { text: label }));
    node.addEventListener('click', async () => {
      node.disabled = true; say('');
      try { await run(); } catch (error) { say(error.message, 'error'); } finally { node.disabled = false; }
    });
    return node;
  };
  const heading = (title, note) => { $('door-title').textContent = title; $('door-note').textContent = note; say(''); };

  function askSecret({ label, hint, action, field, back }) {
    const input = el('input', { id: 'door-secret', type: field === 'phrase' ? 'password' : 'text', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', 'aria-describedby': 'door-hint' });
    const submit = el('button', { type: 'submit', class: 'btn btn-primary', text: 'Continue' });
    const form = el('form', { class: 'door-form' }, el('div', { class: 'field' }, el('label', { for: 'door-secret', text: label }), input, el('p', { id: 'door-hint', class: 'hint', text: hint })), el('div', { class: 'door-actions' }, submit, back ? button('Back', async () => back(), { primary: false }) : null));
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (!input.value.trim()) { say(`Type the ${field === 'phrase' ? 'set-up phrase' : 'recovery code'} first.`, 'error'); input.focus(); return; }
      submit.disabled = true; say('Checking…');
      try { await session(action, { [field]: input.value }); input.value = ''; addFirst(); }
      catch (error) { say(error.message, 'error'); input.focus(); }
      finally { submit.disabled = false; }
    });
    $('door-body').replaceChildren(form);
    input.focus();
  }

  function setUp(state, back) {
    heading(back ? 'Use a new set-up phrase' : 'Set up your sign-in', 'You sign in here with Face ID, Touch ID or a security key like a YubiKey. Any one of them is enough, and you can add the others later. There is no password. The set-up phrase only proves, once, that this console is yours.');
    if (!state.phraseReady) {
      $('door-body').replaceChildren(el('div', { class: 'callout' }, icon('alert'), el('div', {}, el('p', { text: state.phraseTooShort ? 'The set-up phrase in your hosting settings is too short. Make it at least 16 characters.' : back ? 'The set-up phrase in your hosting settings was already used. Put a new one there to use this.' : 'There is no set-up phrase in your hosting settings yet.' }), el('p', { text: 'In Vercel, open this project, then Settings, then Environment Variables. Add CONSOLE_SETUP_CODE with a phrase you make up, mark it Sensitive, save, and redeploy.' }))), el('div', { class: 'door-actions' }, button('Check again', async () => start()), back ? button('Back', async () => back(), { primary: false }) : null));
      return;
    }
    askSecret({ label: 'Set-up phrase', hint: 'The one you typed into your hosting settings. It works once.', action: 'use-setup-phrase', field: 'phrase', back });
  }

  function addFirst() {
    heading('Add your passkey', 'This device will ask for Face ID, Touch ID or a security key. One is enough to start: a YubiKey can be added any time later. You have ten minutes.');
    const name = el('input', { id: 'door-name', value: deviceName(), maxlength: '60', autocomplete: 'off' });
    $('door-body').replaceChildren(el('div', { class: 'field' }, el('label', { for: 'door-name', text: 'Name this passkey' }), name, el('p', { class: 'hint', text: 'So you can tell it from the next one.' })),
      el('div', { class: 'door-actions' }, button('Add passkey', async () => { const { recoveryCodes } = await register(name.value); if (recoveryCodes) showCodes(recoveryCodes, onSignedIn); else onSignedIn(); }, { name: 'key' })));
    $('door-title').focus();
  }
  async function register(name, confirm, securityKey = false) {
    const { id, options } = await session('add-passkey-options', { ...(confirm ? { confirm } : {}), ...(securityKey ? { securityKey } : {}) });
    return session('add-passkey', { id, name, response: await createPasskey(options, { securityKey }) });
  }

  function signInView(state) {
    heading('Sign in', 'Use Face ID, Touch ID or your security key, whichever you added for this console.');
    const recover = () => { heading('Use a recovery code', 'It lets you add a new passkey, once. Then remove the one you lost.'); askSecret({ label: 'Recovery code', hint: 'Four groups of four, from the list you saved.', action: 'use-recovery-code', field: 'code', back: () => signInView(state) }); };
    $('door-body').replaceChildren(el('div', { class: 'door-actions' }, button('Sign in with your passkey', async () => {
      const { id, options } = await session('sign-in-options');
      await session('sign-in', { id, response: await touchPasskey(options) });
      onSignedIn();
    }, { name: 'key' })),
    el('details', { class: 'door-more' }, el('summary', { text: 'I can\'t use my passkey' }), el('div', { class: 'door-actions' }, button('Use a recovery code', async () => recover(), { primary: false }), button('Use a new set-up phrase', async () => setUp(state, () => signInView(state)), { primary: false }))));
  }

  function showCodes(list, then) {
    show('codes');
    $('codes-list').replaceChildren(...list.map(code => el('li', { class: 'mono', text: code })));
    const copy = $('codes-copy'), done = $('codes-done');
    copy.lastElementChild.textContent = 'Copy all';
    copy.onclick = async () => { try { await navigator.clipboard.writeText(list.join('\n')); copy.lastElementChild.textContent = 'Copied'; } catch { copy.lastElementChild.textContent = 'Select and copy them'; } };
    done.onclick = () => { $('codes-list').replaceChildren(); then(); };
    $('codes-title').focus();
  }

  async function start(message = '') {
    const state = await api('/api/session');
    if (state.signedIn) return onSignedIn(state);
    show('door');
    if (!passkeysWork()) { heading('This browser can\'t sign in here', 'The console needs a browser that supports passkeys. Safari, Chrome, Edge and Firefox all do in their current versions.'); $('door-body').replaceChildren(); return undefined; }
    if (state.adding) addFirst(); else if (state.setUp) signInView(state); else setUp(state);
    if (message) say(message, 'error');
    return undefined;
  }

  // ---------- Sign-in and security ----------
  const note = (text, kind = '') => { $('security-status').textContent = text; $('security-status').dataset.kind = kind; };
  async function security() {
    const state = await api('/api/session');
    if (!state.signedIn) return start('Your sign-in ended. Sign in again.');
    show('security');
    $('keys-list').replaceChildren(...state.passkeys.map(key => el('li', {},
      el('div', {}, el('b', { text: key.name }), el('small', { text: `Added ${when(key.addedAt)} · last used ${key.lastUsedAt ? when(key.lastUsedAt) : 'never'}${key.synced ? ' · also on your other devices' : ''}` })),
      state.passkeys.length > 1 ? el('button', { type: 'button', class: 'btn btn-danger-quiet btn-small', 'aria-label': `Remove the passkey ${key.name}`, text: 'Remove', onclick: () => removeKey(key) }) : null)));
    $('recovery-note').textContent = `${state.recoveryCodesLeft} of 8 left. Making new ones cancels the old ones.`;
    $('sessions-note').textContent = `This sign-in ends ${when(state.expiresAt)}. ${state.otherSessions ? `You are also signed in on ${state.otherSessions} other browser${state.otherSessions === 1 ? '' : 's'}.` : 'You are not signed in anywhere else.'}`;
    $('end-others').hidden = !state.otherSessions;
    $('event-log').replaceChildren(...(state.events.length ? state.events.map(event => el('li', {}, el('div', {}, el('b', { text: eventWords(event) }), el('small', { text: when(event.at) })))) : [el('li', { text: 'Nothing yet.' })]));
    return undefined;
  }
  const guarded = run => async () => { note(''); try { await run(); } catch (error) { if (error.status === 401) return start('Your sign-in ended. Sign in again.'); note(error.message, 'error'); } return undefined; };
  const removeKey = key => guarded(async () => {
    if (!(await askDialog({ title: `Remove ${key.name}?`, body: 'It can no longer sign in or open clients, and every other browser is signed out. You will be asked for a passkey to confirm.', confirmLabel: 'Remove', tone: 'danger' }))) return;
    await session('remove-passkey', { passkey: key.id, confirm: await touch('remove-passkey') });
    await security(); note(`${key.name} was removed.`, 'good');
  })();
  const addKey = (title, body, value, securityKey) => guarded(async () => {
    const name = await askDialog({ title, body, confirmLabel: 'Continue', input: { label: 'Name it', value, hint: 'So you can tell it from the others.', validate: text => (text ? '' : 'Give it a name.') } });
    if (!name) return;
    const confirm = await touch('add-passkey');
    note(securityKey ? 'Confirmed. Now plug in or tap the new security key.' : 'Confirmed. Now make the new passkey.');
    await register(name, confirm, securityKey);
    await security(); note(`${name} was added.`, 'good');
  });
  $('add-key').addEventListener('click', addKey('Add this device', 'You are asked twice: first for a passkey you already have, to confirm it is you, then for the new one.', deviceName(), false));
  $('add-security-key').addEventListener('click', addKey('Add a security key', 'A YubiKey or another FIDO2 key. You are asked twice: first for a passkey you already have, to confirm it is you, then for the key itself. It asks for its PIN and a touch. If it has no PIN yet, your browser helps you make one.', 'YubiKey', true));
  $('new-codes').addEventListener('click', guarded(async () => {
    if (!(await askDialog({ title: 'Make new recovery codes?', body: 'The old codes stop working right away. You will be asked for your passkey to confirm.', confirmLabel: 'Make new codes' }))) return;
    const { recoveryCodes } = await session('new-recovery-codes', { confirm: await touch('new-recovery-codes') });
    showCodes(recoveryCodes, security);
  }));
  $('end-others').addEventListener('click', guarded(async () => { await session('sign-out-others'); await security(); note('Every other browser is signed out.', 'good'); }));

  return { start, touch, security, signOut: () => session('sign-out') };
}
