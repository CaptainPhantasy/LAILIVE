// The Legacy AI document kit's JSON contract, ported from
// tenants/legacy-ai/document-kit/Legacy-AI-Document-Kit/generate.py.
//
// normalizeDocument() accepts exactly the input shape the kit's examples use
// (quote, invoice, letter, brief) and returns the display-ready record the
// layout draws. Rules, error wording and arithmetic follow generate.py: money is
// exact decimal (BigInt, never floats), each line is rounded half-up to cents
// before summing, tax must be supplied, and invoices show credit and payment
// adjustments. Keep this file in step with generate.py.

export const KINDS = ['quote', 'invoice', 'letter', 'brief'];
export const TITLES = { quote: 'Quote', invoice: 'Invoice', letter: 'Letter', brief: 'Project brief' };
export const CURRENCY_SYMBOLS = { USD: '$', CAD: 'CA$', EUR: '€', GBP: '£', AUD: 'A$', NZD: 'NZ$', CHF: 'CHF ' };
const COMMON_FIELDS = ['kind', 'sample', 'title', 'reference', 'date', 'client', 'subject', 'intro', 'sections', 'signoff', 'next_step'];
const FINANCIAL_FIELDS = ['until', 'currency', 'items', 'tax', 'terms'];
const INVOICE_FIELDS = ['paid', 'credit', 'payment'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export class InputError extends Error {
  constructor(message) { super(message); this.name = 'InputError'; this.status = 400; }
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function objectFields(value, allowed, path) {
  if (!isObject(value)) throw new InputError(`${path} must be an object.`);
  const unknown = Object.keys(value).filter(key => !allowed.includes(key)).sort();
  if (unknown.length) throw new InputError(`Unknown field in ${path}: ${unknown.join(', ')}`);
  return value;
}

// Control characters and lone surrogates cannot be written to Word or PDF.
const BAD_TEXT = /[\x00-\x08\x0b\x0c\x0e-\x1f￾￿]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
export function string(value, path) {
  if (typeof value !== 'string') throw new InputError(`${path} must be text.`);
  if (BAD_TEXT.test(value)) throw new InputError(`${path} contains characters that cannot be written to Word.`);
  return value.trim();
}

function requiredText(obj, key, path = 'document') {
  const result = string(obj[key] ?? '', `${path}.${key}`);
  if (!result) throw new InputError(`${path}.${key} is required.`);
  return result;
}

function rows(value, path) {
  if (!Array.isArray(value)) throw new InputError(`${path} must be a list.`);
  return value;
}

function textList(value, path) {
  const values = rows(value, path).map((entry, index) => string(entry, `${path}[${index}]`));
  if (values.some(entry => !entry)) throw new InputError(`${path} contains an empty entry. Remove it or add the text.`);
  return values;
}

// A calendar date as { year, month, day } so comparisons never shift with time zones.
export function isoDate(value, path) {
  const text = string(value, path);
  const match = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(text);
  if (!match) throw new InputError(`${path} must use YYYY-MM-DD.`);
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const check = new Date(Date.UTC(year, month - 1, day));
  if (year < 1 || check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    throw new InputError(`${path} is not a valid calendar date.`);
  }
  return { year, month, day, ordinal: year * 10000 + month * 100 + day };
}

export const displayDate = value => `${MONTHS[value.month - 1]} ${value.day}, ${value.year}`;

// Decimal values are carried as BigInt numerators over 10^SCALE.
const SCALE = 6n;
const ONE = 10n ** SCALE;
const CENT = 10n ** (SCALE - 2n);
function decimalValue(value, path, places) {
  if (!(typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))) || typeof value === 'boolean') {
    throw new InputError(`${path} must be a nonnegative number.`);
  }
  // JSON numbers are accepted the way generate.py accepts parsed decimals; a
  // float is formatted without exponent so 0.1 stays 0.1.
  const text = typeof value === 'number' ? numberText(value) : value.trim();
  const pattern = new RegExp(`^[0-9]{1,12}(?:\\.[0-9]{1,${places}})?$`);
  if (!pattern.test(text)) throw new InputError(`${path} must be nonnegative, with up to 12 whole digits and ${places} decimal places.`);
  const [whole, fraction = ''] = text.split('.');
  return BigInt(whole) * ONE + BigInt((fraction + '000000').slice(0, 6));
}
function numberText(value) {
  if (Number.isInteger(value)) return String(value);
  const text = String(value);
  return /e/i.test(text) ? value.toFixed(6).replace(/0+$/, '').replace(/\.$/, '') : text;
}

const groupThousands = digits => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
// Matches generate.py money(): two decimals, or for a rate every significant
// decimal (at least two).
export function money(scaled, symbol, rate = false) {
  const negative = scaled < 0n;
  const abs = negative ? -scaled : scaled;
  const whole = groupThousands((abs / ONE).toString());
  const fraction = (abs % ONE).toString().padStart(6, '0');
  const decimals = rate ? fraction.replace(/0+$/, '').padEnd(2, '0') : fraction.slice(0, 2);
  return `${negative ? '-' : ''}${symbol}${whole}.${decimals}`;
}

const qtyDisplay = scaled => {
  const whole = (scaled / ONE).toString();
  const fraction = (scaled % ONE).toString().padStart(6, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole;
};

function financialContext(src, kind, issued) {
  const currency = requiredText(src, 'currency').toUpperCase();
  if (!(currency in CURRENCY_SYMBOLS)) throw new InputError(`currency must be one of ${Object.keys(CURRENCY_SYMBOLS).join(', ')}.`);
  const symbol = CURRENCY_SYMBOLS[currency];
  const rawItems = rows(src.items, 'items');
  if (!rawItems.length) throw new InputError('items must have at least one line.');
  if (!('tax' in src)) throw new InputError('Supply the tax amount. Use 0 only when no tax applies.');
  const tax = decimalValue(src.tax, 'tax', 2);
  const items = [];
  let subtotal = 0n;
  rawItems.forEach((raw, index) => {
    const path = `items[${index}]`;
    const item = objectFields(raw, ['description', 'detail', 'qty', 'unit', 'unit_price'], path);
    const qty = decimalValue(item.qty, `${path}.qty`, 6);
    if (qty <= 0n) throw new InputError(`${path}.qty must be greater than zero.`);
    const rate = decimalValue(item.unit_price, `${path}.unit_price`, 6);
    // qty * rate is exact at scale 12; round half up to whole cents in one step.
    const lineAmount = ((qty * rate + (ONE * CENT) / 2n) / (ONE * CENT)) * CENT;
    const unit = string(item.unit ?? '', `${path}.unit`);
    items.push({
      description: requiredText(item, 'description', path),
      detail: string(item.detail ?? '', `${path}.detail`),
      qty: `${qtyDisplay(qty)} ${unit}`.trim(),
      unit_price: money(rate, symbol, true),
      amount: money(lineAmount, symbol),
      amount_scaled: lineAmount,
    });
    subtotal += lineAmount;
  });
  const total = subtotal + tax;
  const totals = [{ label: 'Subtotal', amount: money(subtotal, symbol) }, { label: 'Tax', amount: money(tax, symbol) }];
  const adjustments = [['credit', 'Credit applied'], ['paid', 'Payment received']];
  let due = total;
  if (kind === 'invoice' && adjustments.some(([key]) => key in src)) {
    totals.push({ label: 'Invoice total', amount: money(total, symbol) });
    for (const [key, label] of adjustments) {
      if (key in src) {
        const value = decimalValue(src[key], key, 2);
        if (value) totals.push({ label, amount: '−' + money(value, symbol) });
        due -= value;
      }
    }
    if (due < 0n) totals.push({ label: 'Credit balance', amount: money(-due, symbol) });
    totals.push({ label: 'Amount due', amount: money(due > 0n ? due : 0n, symbol) });
  } else {
    totals.push({ label: kind === 'quote' ? 'Quote total' : 'Amount due', amount: money(total, symbol) });
  }
  let until = '';
  if ('until' in src && src.until !== '') {
    const deadline = isoDate(src.until, 'until');
    if (kind === 'quote' && deadline.ordinal < issued.ordinal) throw new InputError('A quote cannot expire before its issue date.');
    until = displayDate(deadline);
  }
  return {
    items, totals, currency, until,
    payment: string(src.payment ?? '', 'payment'),
    // Machine figures for email summaries and records; the layout uses the strings.
    figures: { subtotal, tax, total, due: due > 0n ? due : 0n, symbol },
  };
}

export function normalizeDocument(src) {
  if (!isObject(src)) throw new InputError('The top level of the JSON must be an object.');
  const kind = requiredText(src, 'kind');
  if (!KINDS.includes(kind)) throw new InputError(`kind must be one of ${KINDS.join(', ')}.`);
  const financial = kind === 'quote' || kind === 'invoice';
  let fields = [...COMMON_FIELDS, ...(financial ? FINANCIAL_FIELDS : [])];
  if (kind === 'letter') fields = [...fields, 'salutation'];
  objectFields(src, [...fields, ...(kind === 'invoice' ? INVOICE_FIELDS : [])], 'document');
  if (typeof (src.sample ?? false) !== 'boolean') throw new InputError('sample must be true or false.');
  const rawClient = objectFields(src.client, ['name', 'company', 'address'], 'client');
  const client = {
    name: string(rawClient.name ?? '', 'client.name'),
    company: string(rawClient.company ?? '', 'client.company'),
    address: textList(rawClient.address ?? [], 'client.address'),
  };
  if (!(client.name || client.company)) throw new InputError('Supply a client.name or a client.company.');
  const issued = isoDate(src.date ?? '', 'date');
  const reference = financial ? requiredText(src, 'reference') : string(src.reference ?? '', 'reference');
  const signoff = objectFields(src.signoff ?? {}, ['closing', 'name', 'role'], 'signoff');
  const sections = rows(src.sections ?? [], 'sections').map((section, index) => {
    const path = `sections[${index}]`;
    objectFields(section, ['heading', 'body'], path);
    const body = textList(section.body ?? [], `${path}.body`);
    if (!body.length) throw new InputError(`${path}.body must include at least one paragraph.`);
    return { heading: string(section.heading ?? '', `${path}.heading`), body };
  });
  const result = {
    kind, blank: false, sample: src.sample ?? false,
    title: string(src.title ?? TITLES[kind], 'title') || TITLES[kind],
    reference, date: displayDate(issued), issued, client, sections,
    signoff: Object.fromEntries(['closing', 'name', 'role'].map(key => [key, string(signoff[key] ?? '', `signoff.${key}`)])),
    terms: textList(src.terms ?? [], 'terms'),
    items: [], totals: [], currency: '', until: '', payment: '', figures: null,
  };
  for (const key of ['subject', 'intro', 'salutation', 'next_step']) result[key] = string(src[key] ?? '', key);
  if ((kind === 'letter' || kind === 'brief') && !(result.intro || sections.length || result.next_step)) {
    throw new InputError(`Supply intro, sections or next_step for the ${kind}.`);
  }
  if (financial) Object.assign(result, financialContext(src, kind, issued));
  return result;
}
