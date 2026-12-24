// Accepted quotes in the Private workspace (lib/quote-work.js): the billing sentence and
// its plain-words box, each accepted quote with its drafted jobs and invoices, and the
// forms that accept a sent quote and record a payment. The page's own helpers are passed
// in (ctx), so these use the same buttons, status line and refresh as everything else.

const money = cents => `$${(Number(cents) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const when = value => value ? new Date(value).toLocaleString('en-US', { timeZone: 'America/Indiana/Indianapolis', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
const STATUS = { draft: 'draft, not sent', sent: 'sent', signed: 'signed', cancelled: 'discarded', sending: 'sending' };

// One POST to the quote-work endpoint; refreshes the page and returns what it said.
export async function work(ctx, body) {
  const said = await ctx.api('/api/owner/quote-work', { method: 'POST', body: JSON.stringify(body) }).then(r => r.json());
  await ctx.refresh();
  return said.text;
}

function field(ctx, label, type, attrs = {}) {
  const wrap = ctx.node('label', label);
  const input = document.createElement(type === 'select' ? 'select' : 'input');
  if (type !== 'select') input.type = type;
  Object.assign(input, attrs);
  wrap.append(input);
  return { wrap, input };
}

// Amount and how it was paid, for an invoice that is out. A credit is the owner's own.
export function paymentForm(ctx, invoice) {
  const owed = invoice.owedCents ?? Math.max(0, Number(invoice.amountCents) - Number(invoice.paidCents || 0));
  const f = ctx.fold('Record a payment', 'choices'), r = ctx.row();
  const amount = field(ctx, `Amount received (up to ${money(owed)})`, 'text', { inputMode: 'decimal', placeholder: (owed / 100).toFixed(2) });
  const method = field(ctx, 'How', 'select');
  for (const [value, label] of [['cash', 'Cash'], ['check', 'Check'], ['card', 'Card, in person'], ['transfer', 'Bank transfer'], ['other', 'Other']]) { const o = document.createElement('option'); o.value = value; o.textContent = label; method.input.append(o); }
  r.append(amount.wrap, method.wrap, ctx.action('Record it', () => {
    const dollars = Number(String(amount.input.value).replace(/[$,\s]/g, ''));
    if (!(dollars > 0)) return { text: 'Enter the amount received, like 250 or 250.00.', error: true };
    return work(ctx, { action: 'payment', id: invoice.documentId || invoice.id, amount: dollars, method: method.input.value });
  }));
  f.append(r);
  return f;
}

// Accepting a sent quote for the customer: the option they chose and the extras they
// ticked, as the customer would on the sign-off page.
export function acceptForm(ctx, doc) {
  const items = Array.isArray(doc.items) ? doc.items : [];
  const options = [...new Set(items.filter(item => item.choice && !item.optional).map(item => item.choice))];
  const extras = items.map((item, index) => ({ item, index })).filter(({ item }) => item.optional);
  const f = ctx.fold('Accept for the customer…', 'choices');
  f.append(ctx.node('p', 'Use this when the customer said yes by phone, email or in person. Their job and invoice are drafted; nothing is sent to them.'));
  const picks = [];
  if (options.length > 1) {
    const set = document.createElement('fieldset'); set.append(ctx.node('legend', 'Which option did they choose?'));
    options.forEach((name, n) => { const label = document.createElement('label'); const radio = document.createElement('input'); radio.type = 'radio'; radio.name = `choice-${doc.id}`; radio.value = name; if (!n) radio.checked = true; label.append(radio, ` ${name}`); set.append(label); picks.push(radio); });
    f.append(set);
  }
  const ticks = [];
  if (extras.length) {
    const set = document.createElement('fieldset'); set.append(ctx.node('legend', 'Extras they want'));
    extras.forEach(({ item, index }) => { const label = document.createElement('label'); const box = document.createElement('input'); box.type = 'checkbox'; box.value = String(index); label.append(box, ` ${item.description}`); set.append(label); ticks.push(box); });
    f.append(set);
  }
  const r = ctx.row();
  let honour = false;
  const button = ctx.action('Accept and draft the work', async () => {
    const selection = { choice: picks.find(radio => radio.checked)?.value || '', optional: ticks.filter(box => box.checked).map(box => Number(box.value)) };
    try { return await work(ctx, { action: 'accept', id: doc.id, selection, honour }); }
    catch (error) {
      if (error.data?.needsHonour) { honour = true; button.textContent = 'Honour the old price and accept'; }
      throw error;
    }
  });
  r.append(button);
  f.append(r);
  return f;
}

// The billing sentence, and a box to change it in plain words.
export function renderBilling(ctx, container, data) {
  container.replaceChildren();
  const said = ctx.node('p', data?.sentence || 'Your billing setting could not be loaded.');
  said.className = 'billing-sentence';
  const box = document.createElement('input'); box.type = 'text'; box.maxLength = 300; box.placeholder = 'Tell me how you bill, like: take a 25% deposit';
  const label = ctx.node('label', 'Change it in your own words'); label.append(box);
  const r = ctx.row();
  r.append(label, ctx.action('Save', async () => { if (!box.value.trim()) return { text: 'Type what you want, like: send my invoices when a job is done.', error: true }; const text = await work(ctx, { action: 'billing', words: box.value }); box.value = ''; return text; }));
  const help = ctx.node('p', 'For example: "Take a 25% deposit", "$500 deposit", "No deposit", "Bill when the quote is accepted", "Bill when the job is done", "Send my invoices when a job is done", "Send the deposit with the accepted quote", "Don\'t send anything automatically".');
  help.className = 'muted';
  container.append(said, r, help);
}

export function renderWork(ctx, container, data, documents = []) {
  container.replaceChildren();
  const accepted = data?.accepted || [];
  if (!accepted.length) { container.append(ctx.node('p', 'No accepted quotes yet. When a customer signs a quote, or you accept one under Documents, it shows here.')); return 0; }
  const review = id => documents.find(doc => doc.id === id)?.reviewUrl;
  for (const quote of accepted) {
    const a = ctx.node('article', '');
    a.append(ctx.node('h3', `${quote.reference || 'Quote'}${quote.revision > 1 ? ` (revision ${quote.revision})` : ''} · ${quote.customer || quote.recipient}`));
    const by = quote.acceptedBy === 'customer' ? `accepted by ${quote.signer || 'the customer'} on the sign-off link` : `accepted by you (${quote.via})`;
    a.append(ctx.node('p', `${money(quote.totalCents)} · ${by}, ${when(quote.acceptedAt)}${quote.choice ? ` · ${quote.choice}` : ''}${quote.extrasChosen.length ? ` · with ${quote.extrasChosen.join(', ')}` : ''} · ${quote.pricing === 'time_and_materials' ? 'time and materials' : 'fixed price'}${quote.visits > 1 ? ` · ${quote.visits} visits, billed ${quote.billing === 'visit' ? 'per visit' : quote.billing === 'stage' ? 'per stage' : 'at the end'}` : ''}`));
    const actions = ctx.node('div', ''); actions.className = 'item-actions';
    if (quote.status === 'awaiting_honour') {
      a.append(ctx.node('p', `The customer accepted after the quote's date${quote.validThrough ? ` (valid through ${quote.validThrough})` : ''}. Nothing is drafted until you choose.`));
      actions.append(ctx.action('Honour the old price', () => work(ctx, { action: 'honour', id: quote.quote })), ctx.action('Send an updated price', () => work(ctx, { action: 'revise', id: quote.quote })));
      a.append(actions); container.append(a); continue;
    }
    // Jobs: a draft is scheduled (it then goes to the dispatcher) or discarded.
    for (const job of quote.jobs) {
      const line = ctx.node('p', `Job ${job.jobId}${quote.visits > 1 && job.visit ? ` (visit ${job.visit})` : ''}: ${job.status === 'draft' ? 'draft, not on the schedule' : job.status.replace('_', ' ')}${job.scheduledAt ? ` · ${when(job.scheduledAt)}` : ''}`);
      a.append(line);
      if (job.status === 'draft') {
        const r = ctx.row();
        const at = document.createElement('input'); at.type = 'datetime-local'; at.setAttribute('aria-label', `When ${job.jobId} is`);
        r.append(at, ctx.action('Schedule job', () => {
          if (!at.value) return { text: 'Pick the day and time first, then press Schedule job.', error: true };
          // The picker gives a local time without a zone; it is read as Indiana time.
          return work(ctx, { action: 'schedule', id: job.id, at: indianaIso(at.value) });
        }), ctx.action('Discard', () => work(ctx, { action: 'discard', kind: 'job', id: job.id })));
        a.append(r);
      }
    }
    // Invoices: drafts are reviewed, edited, sent or discarded; sent ones take payments.
    for (const invoice of quote.invoices) {
      const kind = invoice.kind === 'deposit' ? 'Deposit request' : invoice.kind === 'difference' ? 'Extra invoice' : 'Invoice';
      const owed = Math.max(0, invoice.amountCents - invoice.paidCents);
      const state = invoice.status === 'draft' ? STATUS.draft : invoice.invoiceStatus === 'paid' ? 'paid' : invoice.invoiceStatus === 'open' ? `sent, ${money(owed)} owed${invoice.paidCents ? ` (${money(invoice.paidCents)} paid so far)` : ''}` : invoice.invoiceStatus === 'void' ? `closed (void or written off), nothing owed${invoice.paidCents ? `; ${money(invoice.paidCents)} was paid before it closed` : ''}` : STATUS[invoice.status] || invoice.status;
      a.append(ctx.node('p', `${kind}${invoice.reference ? ` ${invoice.reference}` : ''}: ${money(invoice.amountCents)} · ${state}`));
      if (invoice.status === 'draft') {
        const r = ctx.row();
        const url = review(invoice.id);
        if (url) { const open = ctx.node('a', 'Review or edit'); open.href = url; open.target = '_blank'; open.rel = 'noopener noreferrer'; r.append(open); }
        r.append(ctx.confirmAction('Send', `Press again: email it to ${quote.recipient}`, () => work(ctx, { action: 'send', id: invoice.id })), ctx.action('Discard', () => work(ctx, { action: 'discard', kind: 'document', id: invoice.id })));
        a.append(r);
      } else if (invoice.invoiceStatus === 'open') a.append(paymentForm(ctx, { ...invoice, owedCents: owed }));
    }
    // Extra work a technician found on a fixed price waits here for the owner.
    for (const extra of quote.extras) {
      a.append(ctx.node('p', `Extra on ${extra.jobId}: ${extra.description}, ${money(extra.cents)} · ${extra.status === 'pending' ? 'waiting for you' : extra.status}${extra.addedBy === 'technician' ? ' (added by the technician)' : ''}`));
      if (extra.status === 'pending') { const r = ctx.row(); r.append(ctx.action('Approve and bill it', () => work(ctx, { action: 'approve-extra', id: extra.id })), ctx.action('Decline', () => work(ctx, { action: 'decline-extra', id: extra.id }))); a.append(r); }
    }
    for (const credit of quote.credits) {
      a.append(ctx.node('p', `A revision lowered the price by ${money(credit.cents)} after the invoice went out.`));
      const r = ctx.row(); r.append(ctx.confirmAction(`Give a ${money(credit.cents)} credit`, `Press again: credit ${money(credit.cents)}`, () => work(ctx, { action: 'credit', id: credit.document, amount: credit.cents / 100 }))); a.append(r);
    }
    // Add work, change the price, or undo the acceptance.
    const more = ctx.fold('More', 'choices'), r = ctx.row();
    const live = quote.jobs.filter(job => !['cancelled', 'done'].includes(job.status));
    if (live.length) {
      const what = field(ctx, 'Extra work', 'text', { maxLength: 200, placeholder: 'What it is' });
      const qty = field(ctx, 'How many', 'text', { inputMode: 'decimal', value: '1' });
      const price = field(ctx, 'Price each', 'text', { inputMode: 'decimal', placeholder: '0.00' });
      r.append(what.wrap, qty.wrap, price.wrap, ctx.action(`Add to ${live[0].jobId}`, () => what.input.value.trim() ? work(ctx, { action: 'extra', id: live[0].id, description: what.input.value, qty: qty.input.value, unitPrice: String(price.input.value).replace(/[$,\s]/g, '') }) : { text: 'Say what the extra work is first.', error: true }));
    }
    const r2 = ctx.row();
    r2.append(ctx.action('Change the price (new revision)', () => work(ctx, { action: 'revise', id: quote.quote })));
    let confirm = false;
    const reopen = ctx.action('Reopen (undo the acceptance)', async () => {
      try { return await work(ctx, { action: 'reopen', id: quote.quote, confirm }); }
      catch (error) { if (error.data?.needsConfirm) { confirm = true; reopen.textContent = 'Press again: reopen and cancel'; reopen.classList.add('armed'); } throw error; }
    });
    r2.append(reopen);
    more.append(r, r2);
    actions.append(more);
    a.append(actions);
    container.append(a);
  }
  return accepted.length;
}

// A datetime-local value ("2026-12-22T10:00") read as Indiana time, as an ISO instant.
export function indianaIso(local) {
  const [date, time = '00:00'] = String(local).split('T');
  const guess = new Date(`${date}T${time}:00Z`);
  // Indiana is UTC-5 in winter and UTC-4 in summer; find which by asking the clock.
  for (const offset of [5, 4]) {
    const at = new Date(guess.getTime() + offset * 3600000);
    const shown = at.toLocaleString('en-CA', { timeZone: 'America/Indiana/Indianapolis', hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).replace(', ', 'T').replace(/^24/, '00');
    if (shown === `${date}T${time}`) return at.toISOString();
  }
  return new Date(guess.getTime() + 5 * 3600000).toISOString();
}
