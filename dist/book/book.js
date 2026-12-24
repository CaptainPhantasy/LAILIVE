// Book Online: shows the free times the company's real calendar has, and books
// one only after the visitor reviews it and presses Confirm.
(() => {
  'use strict';
  const ZONE = 'America/Indianapolis';
  const $ = id => document.getElementById(id);
  const dayKey = iso => new Date(iso).toLocaleDateString('en-CA', { timeZone: ZONE });
  const timeOf = iso => new Date(iso).toLocaleTimeString('en-US', { timeZone: ZONE, hour: 'numeric', minute: '2-digit' });
  const addDays = (key, n) => { const d = new Date(`${key}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  const today = new Date().toLocaleDateString('en-CA', { timeZone: ZONE });
  const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, c => (c ^ crypto.getRandomValues(new Uint8Array(1))[0] & 15 >> c / 4).toString(16)));

  let wanted = (() => { const value = new URLSearchParams(location.search).get('slot') || ''; return Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : ''; })();
  const state = { from: wanted && dayKey(wanted) > today ? dayKey(wanted) : today, slots: [], day: '', slot: null, requestId: uuid(), bookingOn: false, phone: '', review: null, texting: null };
  const main = document.querySelector('main');

  const closedText = () => state.phone ? `Online booking is not open right now. Call ${state.phone}, or leave a message and we will get back to you.` : 'Online booking is not open right now. Leave a message and we will get back to you.';
  const showError = text => { const el = $('error'); el.textContent = text || ''; el.hidden = !text; };
  // The confirm step books exactly what its summary shows; any change of time
  // takes the visitor back to the form so the summary is never stale.
  const confirmError = text => { const el = $('confirm-error'); el.textContent = text || ''; el.hidden = !text; };
  const dropReview = () => { if (!state.review) return; state.review = null; confirmError(''); $('confirm').hidden = true; $('form').hidden = false; };
  // On a phone the details rise as a sheet over the bottom of the page; the
  // chat launcher steps aside so it never covers Review or Confirm.
  const phone = window.matchMedia('(max-width: 599px)');
  const tuckChat = () => window.LegacyCloser?.tuck?.(phone.matches && Boolean(state.slot));
  phone.addEventListener?.('change', tuckChat);
  const setChosen = () => {
    const chosen = $('chosen');
    chosen.textContent = state.slot ? state.slot.label : 'Choose a day and a time.';
    chosen.classList.toggle('set', Boolean(state.slot));
    $('review').disabled = !state.slot;
    document.body.classList.toggle('picked', Boolean(state.slot));
    tuckChat();
  };

  const renderSlots = () => {
    const grid = $('slots'), empty = $('empty');
    grid.textContent = '';
    const list = state.slots.filter(slot => dayKey(slot.start) === state.day);
    empty.hidden = list.length > 0;
    if (!list.length) empty.textContent = state.bookingOn ? 'No open times this day. Try another day.' : closedText();
    // Booking off: the chat on this page takes a message for the owner.
    $('message').hidden = state.bookingOn || !window.LegacyCloser;
    list.forEach((slot, index) => {
      const button = document.createElement('button');
      button.type = 'button'; button.className = 'slot'; button.setAttribute('role', 'option');
      button.style.animationDelay = `${Math.min(index, 8) * 20}ms`;
      button.textContent = timeOf(slot.start);
      button.setAttribute('aria-selected', String(state.slot?.start === slot.start));
      button.addEventListener('click', () => { if (state.checking) return; dropReview(); state.slot = slot; state.requestId = uuid(); $('times-error').hidden = true; renderSlots(); setChosen(); showError(''); });
      grid.appendChild(button);
    });
  };

  const renderDays = () => {
    const list = $('day-list');
    list.textContent = '';
    for (let i = 0; i < 7; i++) {
      const key = addDays(state.from, i);
      const date = new Date(`${key}T12:00:00Z`);
      const count = state.slots.filter(slot => dayKey(slot.start) === key).length;
      const button = document.createElement('button');
      button.type = 'button'; button.className = 'day'; button.setAttribute('role', 'option');
      button.disabled = count === 0;
      button.setAttribute('aria-selected', String(key === state.day));
      button.setAttribute('aria-label', `${date.toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' })}, ${count} open`);
      const small = document.createElement('small'); small.textContent = date.toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short' });
      const big = document.createElement('b'); big.textContent = String(date.getUTCDate());
      const month = document.createElement('small'); month.textContent = date.toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short' });
      button.append(small, big, month);
      button.addEventListener('click', () => { if (state.checking) return; dropReview(); state.day = key; state.slot = null; renderDays(); renderSlots(); setChosen(); });
      list.appendChild(button);
    }
    $('prev').disabled = state.from <= today;
  };

  const load = async () => {
    main.setAttribute('aria-busy', 'true');
    dropReview();
    let body = {};
    try { body = await (await fetch(`/api/book?from=${state.from}`, { headers: { accept: 'application/json' } })).json(); } catch { body = { error: 'Booking could not load. Please try again.' }; }
    if (body.company) {
      $('company').textContent = body.company.name;
      document.title = `Book online · ${body.company.name}`;
      if (/^#[0-9a-f]{3,8}$/i.test(body.company.color || '')) document.documentElement.style.setProperty('--brand', body.company.color);
      state.phone = typeof body.company.phone === 'string' ? body.company.phone : '';
      if (!body.bookingOn) $('sub').textContent = closedText();
    }
    // The words come from the server, which keeps them with the yes. No words, no box. Words
    // that changed since the page was opened clear the box, so a yes is always to what is shown.
    if (body.texting?.wording && body.texting.version) {
      if (state.texting?.version !== body.texting.version) $('text-ok').checked = false;
      state.texting = body.texting;
      $('consent-words').textContent = body.texting.wording;
      // An older answer without the field says nothing either way, so the note stays hidden.
      $('consent-note').hidden = body.texting.started !== false;
      if (/^\/[^/]/.test(body.texting.terms || '')) $('terms-link').href = body.texting.terms;
      if (/^\/[^/]/.test(body.texting.privacy || '')) $('privacy-link').href = body.texting.privacy;
      $('consent').hidden = false;
    }
    state.bookingOn = Boolean(body.bookingOn);
    state.slots = Array.isArray(body.slots) ? body.slots : [];
    const first = state.slots[0];
    state.day = first ? dayKey(first.start) : state.from;
    state.slot = null;
    // A link the owner got from Darla picks its time when it is still open.
    if (wanted) {
      const match = state.slots.find(slot => slot.start === wanted);
      if (match) { state.day = dayKey(match.start); state.slot = match; }
      else showError('That time has just been taken. Choose another one.');
      wanted = '';
    }
    renderDays(); renderSlots(); setChosen();
    if (body.error) { $('empty').hidden = false; $('empty').textContent = body.error; }
    main.setAttribute('aria-busy', 'false');
  };

  $('prev').addEventListener('click', () => { if (!state.checking && state.from > today) { const back = addDays(state.from, -7); state.from = back < today ? today : back; load(); } });
  $('next').addEventListener('click', () => { if (state.checking) return; state.from = addDays(state.from, 7); load(); });

  const field = id => $(id).value.trim();
  // Details a Darla booking link carries in, for the owner to check and confirm.
  const params = new URLSearchParams(location.search);
  for (const id of ['name', 'email', 'phone', 'need']) { const value = (params.get(id) || '').slice(0, id === 'need' ? 500 : id === 'email' ? 254 : 120); if (value) $(id).value = value; }
  $('form').addEventListener('submit', event => {
    event.preventDefault();
    if (!state.slot) return;
    if (field('name').length < 2) return showError('Please enter your full name.'), $('name').focus();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(field('email'))) return showError('Please enter a full email address.'), $('email').focus();
    const texts = Boolean(state.texting) && $('text-ok').checked;
    if (texts && !/^(?:\+?1)?[2-9]\d{2}[2-9]\d{6}$/.test(field('phone').replace(/[\s().-]/g, ''))) return showError('To get texts, enter a 10-digit phone number, or untick the texts box.'), $('phone').focus();
    showError('');
    state.review = { requestId: state.requestId, slotStart: state.slot.start, label: state.slot.label, name: field('name'), email: field('email'), phone: field('phone'), need: field('need'), textConsent: texts, textVersion: texts ? state.texting.version : '' };
    const review = state.review;
    const summary = $('summary'); summary.textContent = '';
    for (const [term, value] of [['When', review.label], ['Name', review.name], ['Email', review.email], ['Phone', review.phone], ['Texts', review.textConsent ? 'Yes, text me about this appointment' : ''], ['Need', review.need]]) {
      if (!value) continue;
      const dt = document.createElement('dt'); dt.textContent = term;
      const dd = document.createElement('dd'); dd.textContent = value;
      summary.append(dt, dd);
    }
    confirmError('');
    $('form').hidden = true; $('confirm').hidden = false; $('book').focus();
  });
  $('change').addEventListener('click', () => { if (state.checking) return; state.slot = null; state.review = null; $('confirm').hidden = true; $('form').hidden = false; renderSlots(); setChosen(); showError(''); });
  $('back').addEventListener('click', () => { state.review = null; $('confirm').hidden = true; $('form').hidden = false; });

  // One booking key per chosen time, kept across retries and corrections.
  // A Confirm books it; after an answer that never arrived (or arrived
  // unreadable) the page only asks the server what happened to that key, and
  // tells the visitor what the server recorded.
  const read = async request => {
    try {
      const response = await request;
      const body = await response.json().catch(() => null);
      return body && typeof body === 'object' ? { status: response.status, body } : { unknown: true };
    } catch { return { unknown: true }; }
  };
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const unsettled = r => r.unknown || r.body.pending;
  $('book').addEventListener('click', async () => {
    const review = state.review;
    if (!review) return;
    const button = $('book'), back = $('back');
    // While a booking's outcome is open, the time cannot be changed, so a
    // second key is never started beside it.
    state.checking = true;
    button.disabled = true; back.disabled = true; button.textContent = 'Booking';
    let result = await read(fetch('/api/book', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ requestId: review.requestId, slotStart: review.slotStart, name: review.name, email: review.email, phone: review.phone, need: review.need, ...(review.textConsent ? { textConsent: true, textVersion: review.textVersion } : {}), confirmed: true }) }));
    for (let tries = 0; unsettled(result) && state.review === review && tries < 24; tries++) {
      button.textContent = 'Checking';
      confirmError('Checking that booking with the calendar. This can take a minute; please keep this page open.');
      await wait(tries < 3 ? 2000 : 4000);
      result = await read(fetch(`/api/book?request=${encodeURIComponent(review.requestId)}`, { headers: { accept: 'application/json' } }));
    }
    state.checking = false;
    button.disabled = false; back.disabled = false; button.textContent = 'Confirm booking';
    if (state.review !== review) return;
    if (unsettled(result)) {
      // Still no word after the checks: nothing more is pressed or booked here.
      state.review = null; confirmError('');
      $('confirm').hidden = true; $('form').hidden = false;
      showError(`We couldn't confirm that booking yet. ${state.phone ? `Please call us at ${state.phone}` : 'Please contact us'} before booking another time.`);
      return;
    }
    const { status, body } = result;
    // Recorded as not booked: the same summary and key may try again.
    if (body.failed) { confirmError(body.error); button.focus(); return; }
    state.review = null; confirmError('');
    if (body.booked) {
      $('confirm').hidden = true; $('done').hidden = false; $('change').hidden = true;
      $('done-text').textContent = `${body.label}.${body.invitationRequested ? ' We asked our calendar to send an invitation to your email.' : ''}${body.text === 'now' ? ' A text with the time is on its way.' : body.text === 'later' ? ` We will text you the time after ${body.textAfter}.` : ''}`;
      return;
    }
    $('confirm').hidden = true; $('form').hidden = false;
    showError(body.error || 'That time could not be booked. Please choose another time.');
    // A real conflict reloads the times; a booking held for the owner to
    // check does not invite another one.
    // On a phone the details sheet closes with the reload, so the reason is
    // shown above the times too.
    if (status === 409 && !body.held) { const note = $('times-error'); note.textContent = body.error || ''; note.hidden = !body.error; load(); }
  });

  $('again').addEventListener('click', () => { $('done').hidden = true; $('form').hidden = false; $('change').hidden = false; $('form').reset(); state.requestId = uuid(); load(); });
  $('message').addEventListener('click', () => window.LegacyCloser?.open());
  load();
})();
