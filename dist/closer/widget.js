/* The website chat for a Legacy AI client. Add it with one line:
   <script src="https://<your deployment>/closer/widget.js" data-name="Your Company" defer></script>
   Optional: data-color="#1f4d3a" (your brand color), data-greeting="How can we help?",
   data-side="left" (launcher in the bottom-left corner). A page can open it with
   window.LegacyCloser.open(), and tuck the launcher away while something of its
   own sits in that corner with window.LegacyCloser.tuck(true).
   It answers from the company's own facts and books onto the company's real calendar. */
(() => {
  'use strict';
  const script = document.currentScript;
  if (!script || window.__legacyCloser) return;
  window.__legacyCloser = true;

  const endpoint = new URL('/api/closer', script.src).href;
  // Styles load as a file, not inline, so a page with a strict style policy
  // still shows the chat correctly.
  const cssHref = new URL('/closer/widget.css', script.src).href;
  const name = (script.dataset.name || '').trim().slice(0, 60);
  const hex = value => /^#[0-9a-f]{3,8}$/i.test(value || '');
  const color = hex(script.dataset.color) ? script.dataset.color : '#1f3d33';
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
  host.style.display = 'none';
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `
<link rel="stylesheet" href="${cssHref}">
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
  wrap.style.setProperty('--brand', color);
  // Shown once its styles are in, so it never flashes unstyled.
  const sheet = root.querySelector('link');
  sheet.addEventListener('load', () => { host.style.display = ''; });
  sheet.addEventListener('error', () => { host.remove(); });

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
  window.LegacyCloser = { open: () => setOpen(true), tuck: on => wrap.classList.toggle('tucked', Boolean(on)) };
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
    // The company's own brand color, when the page did not set one.
    if (!hex(script.dataset.color) && hex(info.color)) wrap.style.setProperty('--brand', info.color);
    if (!state.messages.length) render();
  }).catch(() => {});
})();
