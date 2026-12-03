/* The website chat for a Legacy AI client. Add it with one line:
   <script src="https://<your deployment>/closer/widget.js" data-name="Your Company" defer></script>
   Optional: data-color="#1f4d3a" (your brand color), data-greeting="How can we help?",
   data-side="left" (launcher in the bottom-left corner). A page can open it with
   window.LegacyCloser.open().
   It answers from the company's own facts and books onto the company's real calendar. */
(() => {
  'use strict';
  const script = document.currentScript;
  if (!script || window.__legacyCloser) return;
  window.__legacyCloser = true;

  const endpoint = new URL('/api/closer', script.src).href;
  const name = (script.dataset.name || '').trim().slice(0, 60);
  const color = /^#[0-9a-f]{3,8}$/i.test(script.dataset.color || '') ? script.dataset.color : '#1f3d33';
  const ownGreeting = (script.dataset.greeting || '').trim().slice(0, 200);
  const left = script.dataset.side === 'left';
  // What the header and greeting promise follows what the company has on:
  // booking is mentioned only once the chat says the calendar is connected.
  let bookingOn = false;
  const greetingText = () => ownGreeting || (bookingOn ? 'Hi, how can we help? Ask about our services and prices, or book a visit.' : 'Hi, how can we help? Ask about our services and prices, or leave a message for the owner.');
  const store = (() => { try { return window.sessionStorage; } catch { return null; } })();
  const KEY = 'legacy-closer-v1';
  const MAX = 16;

  const randomId = () => { const bytes = new Uint8Array(12); crypto.getRandomValues(bytes); return 'v' + Array.from(bytes, b => b.toString(36).padStart(2, '0')).join('').slice(0, 23); };
  let state = { session: randomId(), messages: [], open: false };
  try { const saved = JSON.parse(store?.getItem(KEY) || 'null'); if (saved && /^[A-Za-z0-9_-]{8,64}$/.test(saved.session) && Array.isArray(saved.messages)) state = { ...state, ...saved, open: false }; } catch { /* start fresh */ }
  const save = () => { try { store?.setItem(KEY, JSON.stringify({ session: state.session, messages: state.messages.slice(-MAX) })); } catch { /* storage full or blocked */ } };

  const host = document.createElement('div');
  host.setAttribute('data-legacy-closer', '');
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `
<style>
  :host { all: initial; }
  * { box-sizing: border-box; }
  .wrap { --brand: ${color}; --ink: #1c1f1d; --muted: #5c645f; --line: #e3e6e3; --paper: #ffffff; --soft: #f4f6f4;
    font: 15px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; color: var(--ink);
    position: fixed; right: 20px; bottom: 20px; z-index: 2147483000; }
  .wrap.left { right: auto; left: 20px; }
  .wrap.left .panel { right: auto; left: 0; transform-origin: bottom left; }
  .launch { display: inline-flex; align-items: center; gap: 10px; height: 52px; padding: 0 20px 0 16px; border: 0; border-radius: 26px;
    background: var(--brand); color: #fff; font: 600 15px/1 inherit; font-family: inherit; cursor: pointer;
    box-shadow: 0 6px 20px rgba(0,0,0,.18), 0 1px 3px rgba(0,0,0,.12);
    transition: transform 200ms cubic-bezier(.2,.8,.2,1), box-shadow 200ms cubic-bezier(.2,.8,.2,1); }
  .launch:hover { transform: translateY(-2px); box-shadow: 0 10px 26px rgba(0,0,0,.22), 0 2px 4px rgba(0,0,0,.12); }
  .launch:active { transform: translateY(0) scale(.98); }
  .launch:focus-visible, button:focus-visible, textarea:focus-visible { outline: 3px solid color-mix(in srgb, var(--brand) 45%, #fff); outline-offset: 2px; }
  .launch svg { width: 22px; height: 22px; }
  .panel { position: absolute; right: 0; bottom: 0; width: 380px; height: min(600px, calc(100vh - 40px)); display: flex; flex-direction: column;
    background: var(--paper); border-radius: 16px; overflow: hidden; box-shadow: 0 18px 50px rgba(0,0,0,.22), 0 2px 6px rgba(0,0,0,.1);
    opacity: 0; transform: translateY(12px) scale(.98); transform-origin: bottom right; pointer-events: none; visibility: hidden;
    transition: opacity 240ms cubic-bezier(.2,.8,.2,1), transform 240ms cubic-bezier(.2,.8,.2,1), visibility 0s linear 240ms; }
  .wrap.open .panel { opacity: 1; transform: none; pointer-events: auto; visibility: visible; transition-delay: 0s; }
  .wrap.open .launch { opacity: 0; pointer-events: none; transform: scale(.9); }
  header { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 16px 16px 14px 20px; background: var(--brand); color: #fff; }
  header h2 { margin: 0; font: 600 16px/1.25 inherit; font-family: inherit; }
  header p { margin: 2px 0 0; font-size: 13px; opacity: .85; }
  .close { flex: none; width: 36px; height: 36px; border: 0; border-radius: 10px; background: transparent; color: #fff; cursor: pointer; display: grid; place-items: center;
    transition: background 180ms ease-out; }
  .close:hover { background: rgba(255,255,255,.14); }
  .close svg { width: 18px; height: 18px; }
  .log { flex: 1; overflow-y: auto; padding: 18px 16px 8px; display: flex; flex-direction: column; gap: 10px; background: var(--soft); overscroll-behavior: contain; }
  .msg { max-width: 85%; padding: 10px 14px; border-radius: 14px; white-space: pre-wrap; word-wrap: break-word; animation: rise 200ms cubic-bezier(.2,.8,.2,1); }
  .msg.assistant { align-self: flex-start; background: var(--paper); border: 1px solid var(--line); border-bottom-left-radius: 4px; }
  .msg.user { align-self: flex-end; background: var(--brand); color: #fff; border-bottom-right-radius: 4px; }
  .msg.note { align-self: center; max-width: 100%; background: transparent; color: var(--muted); font-size: 13px; padding: 2px 8px; }
  .booked { align-self: flex-start; display: inline-flex; align-items: center; gap: 6px; font-size: 13px; font-weight: 600; color: var(--brand); padding: 0 4px; animation: rise 200ms cubic-bezier(.2,.8,.2,1); }
  .booked svg { width: 16px; height: 16px; }
  .typing { align-self: flex-start; display: inline-flex; gap: 4px; padding: 12px 14px; background: var(--paper); border: 1px solid var(--line); border-radius: 14px; border-bottom-left-radius: 4px; }
  .typing i { width: 6px; height: 6px; border-radius: 50%; background: var(--muted); animation: dot 1s infinite ease-in-out; }
  .typing i:nth-child(2) { animation-delay: .15s; } .typing i:nth-child(3) { animation-delay: .3s; }
  form { display: flex; align-items: flex-end; gap: 8px; padding: 12px; border-top: 1px solid var(--line); background: var(--paper); }
  textarea { flex: 1; min-height: 44px; max-height: 120px; resize: none; padding: 11px 14px; border: 1px solid var(--line); border-radius: 12px; font: inherit; color: inherit; background: var(--paper);
    transition: border-color 180ms ease-out; }
  textarea:focus { border-color: var(--brand); outline: none; }
  .send { flex: none; width: 44px; height: 44px; border: 0; border-radius: 12px; background: var(--brand); color: #fff; cursor: pointer; display: grid; place-items: center;
    transition: transform 180ms cubic-bezier(.2,.8,.2,1), opacity 180ms ease-out; }
  .send:hover { transform: translateY(-1px); }
  .send:disabled { opacity: .45; cursor: default; transform: none; }
  .send svg { width: 20px; height: 20px; }
  .fine { margin: 0; padding: 0 14px 10px; background: var(--paper); color: var(--muted); font-size: 11.5px; text-align: center; }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
  @keyframes rise { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }
  @keyframes dot { 0%, 80%, 100% { opacity: .3; transform: translateY(0); } 40% { opacity: 1; transform: translateY(-3px); } }
  /* Phones: the chat takes the whole screen, with the input above the keyboard. */
  @media (max-width: 520px) {
    .wrap { right: 16px; bottom: 16px; }
    .wrap.left { right: auto; left: 16px; }
    .wrap.open { inset: 0; }
    .panel { position: fixed; inset: 0; width: 100%; height: 100%; height: 100dvh; border-radius: 0; transform: translateY(24px); transform-origin: bottom center; }
    header { padding-top: max(14px, env(safe-area-inset-top)); }
    form { padding-bottom: max(12px, env(safe-area-inset-bottom)); }
    textarea { font-size: 16px; }
  }
  /* Tablets: a taller panel with more room to read. */
  @media (min-width: 521px) and (max-width: 1024px) { .panel { width: 420px; height: min(680px, calc(100vh - 40px)); } }
  /* Wide screens: a little more room, still anchored to the corner. */
  @media (min-width: 1600px) { .wrap { right: 32px; bottom: 32px; } .wrap.left { right: auto; left: 32px; } .panel { width: 420px; height: min(660px, calc(100vh - 64px)); } }
  @media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation: none !important; transition: none !important; } }
</style>
<div class="wrap">
  <button class="launch" type="button" aria-expanded="false" aria-controls="panel">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12Z"/></svg>
    <span>Chat with us</span>
  </button>
  <section class="panel" id="panel" role="dialog" aria-modal="false" aria-labelledby="title">
    <header>
      <div><h2 id="title"></h2><p id="promise">Answers any time</p></div>
      <button class="close" type="button" aria-label="Close chat">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>
      </button>
    </header>
    <div class="log" role="log" aria-live="polite" aria-relevant="additions"></div>
    <form>
      <label class="sr" for="say">Your message</label>
      <textarea id="say" rows="1" maxlength="1000" placeholder="Type your question" autocomplete="off"></textarea>
      <button class="send" type="submit" aria-label="Send">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h13M13 6l6 6-6 6"/></svg>
      </button>
    </form>
    <p class="fine">An AI assistant answers here. A visit is booked only when it says so.</p>
  </section>
</div>`;

  const $ = selector => root.querySelector(selector);
  const wrap = $('.wrap'), launch = $('.launch'), panel = $('.panel'), log = $('.log'), form = $('form'), input = $('textarea'), send = $('.send');
  $('#title').textContent = name || 'Chat with us';
  wrap.classList.toggle('left', left);

  const bubble = (role, text) => { const item = document.createElement('div'); item.className = `msg ${role}`; item.textContent = text; log.appendChild(item); log.scrollTop = log.scrollHeight; return item; };
  const bookedMark = () => { const item = document.createElement('div'); item.className = 'booked'; item.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>'; item.append('On the calendar'); log.appendChild(item); log.scrollTop = log.scrollHeight; };
  const render = () => { log.textContent = ''; bubble('assistant', greetingText()); for (const message of state.messages) bubble(message.role, message.content); };
  render();

  const setOpen = open => {
    state.open = open;
    wrap.classList.toggle('open', open);
    launch.setAttribute('aria-expanded', String(open));
    if (open) { setTimeout(() => input.focus(), 60); log.scrollTop = log.scrollHeight; } else launch.focus();
  };
  launch.addEventListener('click', () => setOpen(true));
  window.LegacyCloser = { open: () => setOpen(true) };
  $('.close').addEventListener('click', () => setOpen(false));
  root.addEventListener('keydown', event => { if (event.key === 'Escape' && state.open) setOpen(false); });

  const grow = () => { input.style.height = 'auto'; input.style.height = `${Math.min(input.scrollHeight, 120)}px`; };
  input.addEventListener('input', grow);
  input.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); form.requestSubmit(); } });

  let busy = false;
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const text = input.value.trim().slice(0, 1000);
    if (!text || busy) return;
    busy = true; send.disabled = true;
    input.value = ''; grow();
    state.messages.push({ role: 'user', content: text });
    state.messages = state.messages.slice(-MAX);
    save();
    bubble('user', text);
    const typing = document.createElement('div'); typing.className = 'typing'; typing.setAttribute('aria-label', 'Typing'); typing.innerHTML = '<i></i><i></i><i></i>'; log.appendChild(typing); log.scrollTop = log.scrollHeight;
    let answer = '', booked = false;
    try {
      const response = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session: state.session, messages: state.messages }) });
      const body = await response.json().catch(() => ({}));
      answer = typeof body.reply === 'string' ? body.reply : '';
      booked = body.booked === true;
    } catch { /* shown below */ }
    typing.remove();
    if (answer) {
      state.messages.push({ role: 'assistant', content: answer.slice(0, 1000) });
      state.messages = state.messages.slice(-MAX);
      save();
      bubble('assistant', answer);
      if (booked) bookedMark();
    } else {
      // The question stays in the box so the visitor can send it again.
      state.messages.pop(); save();
      log.lastElementChild?.remove();
      input.value = text; grow();
      bubble('note', 'The chat could not answer just now. Please try again in a moment.');
    }
    busy = false; send.disabled = false; input.focus();
  });

  (document.body || document.documentElement).appendChild(host);

  // Ask once what the company has on, then set the header, the greeting and
  // the name (when the page gave none). A failure keeps the plain wording.
  fetch(endpoint, { headers: { accept: 'application/json' } }).then(response => response.ok ? response.json() : null).then(info => {
    if (!info) return;
    bookingOn = info.bookingOn === true;
    $('#promise').textContent = bookingOn ? 'Answers and booking, any time' : 'Answers and messages, any time';
    if (!name && typeof info.name === 'string' && info.name.trim()) $('#title').textContent = info.name.trim().slice(0, 60);
    if (!state.messages.length) render();
  }).catch(() => {});
})();
