const help = 'Use a specific correction such as Change "old text" to "new text", Change the total to $125, or REPLACE: followed by the complete corrected document.';
const fail = message => ({ ok: false, error: `${message} The original draft was kept. ${help}` });
// Unquoted replacement text is not protected by quotation marks, so terminal
// sentence punctuation belongs to the instruction, not the document. Quoted
// replacement text is never altered.
const stripTerminalPunctuation = value => value.replace(/[.。!！?？]+$/, '');

const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Deliberately bounded editing: use only wording supplied by the owner. Missing
// or ambiguous targets need clarification instead of a guessed rewrite/model call.
export function applyOwnerReplyEdit(original, instruction) {
  if (typeof original !== 'string' || typeof instruction !== 'string') return fail('The correction is invalid.');
  let content;
  const reply = instruction.trim();
  if (/^REPLACE:/i.test(reply)) {
    content = reply.slice(8).trim();
  } else {
    const quoted = /^(?:please\s+)?(?:change|replace|correct)\s+(?:"([^"]+)"|'([^']+)'|“([^”]+)”)\s+(?:to|with)\s+(?:"([^"]*)"|'([^']*)'|“([^”]*)”)[.!]?$/i.exec(reply);
    if (quoted) {
      const oldText = quoted[1] ?? quoted[2] ?? quoted[3];
      const newText = quoted[4] ?? quoted[5] ?? quoted[6];
      const at = original.indexOf(oldText);
      if (at < 0) return fail('The text to change was not found.');
      if (original.indexOf(oldText, at + 1) >= 0) return fail('The text to change appears more than once.');
      content = original.slice(0, at) + newText + original.slice(at + oldText.length);
    } else {
      const field = /^(?:please\s+)?(?:change|set|update|correct)\s+(?:the\s+)?([a-z][a-z0-9 _-]{0,60})\s+to\s+([^\r\n]+?)[.!]?$/i.exec(reply);
      if (field) {
        const label = field[1].trim();
        const lines = [...original.matchAll(new RegExp(`^([ \\t]*${escape(label)}[ \\t]*:[ \\t]*)([^\\r\\n]*)(?=\\r?$)`, 'gmi'))];
        if (lines.length > 1) return fail('That field appears more than once.');
        if (lines.length === 1) {
          const line = lines[0];
          content = original.slice(0, line.index) + line[1] + field[2] + original.slice(line.index + line[0].length);
        } else {
          if ((reply.match(/\s+(?:to|with)\s+/gi) || []).length !== 1) return fail('That correction has more than one possible text boundary; put the old and new text in quotes.');
          const exact = /^(?:please\s+)?(?:change|replace)\s+(.+?)\s+(?:to|with)\s+(.+)$/i.exec(reply);
          const at = exact ? original.indexOf(exact[1]) : -1;
          if (at < 0 || original.indexOf(exact[1], at + 1) >= 0) return fail('The field or exact text to change was not found exactly once.');
          content = original.slice(0, at) + stripTerminalPunctuation(exact[2]) + original.slice(at + exact[1].length);
        }
      } else {
        if ((reply.match(/\s+(?:to|with)\s+/gi) || []).length !== 1) return fail('That correction has more than one possible text boundary; put the old and new text in quotes.');
        const plain = /^(?:please\s+)?(?:change|replace)\s+(.+?)\s+(?:to|with)\s+(.+)$/i.exec(reply);
        if (!plain || /[\r\n]/.test(reply)) return fail('That correction is not specific enough.');
        const at = original.indexOf(plain[1]);
        if (at < 0 || original.indexOf(plain[1], at + 1) >= 0) return fail('The text to change was not found exactly once.');
        content = original.slice(0, at) + stripTerminalPunctuation(plain[2]) + original.slice(at + plain[1].length);
      }
    }
  }
  if (!content?.trim()) return fail('The correction would empty the document.');
  if (content.length > 10000) return fail('The corrected document is longer than 10,000 characters.');
  return { ok: true, content, changed: content !== original };
}

// A price correction to a quote or invoice with line items, in the words an
// owner uses on his phone: "make it 450 not 400", "change 400 to 450",
// "change the total to $450". Prices print from the line items, so the
// wording edit above cannot make this change. Still no model and no guessing:
//   - "450 not 400" / "change 400 to 450" names the old price, and exactly one
//     line must carry it;
//   - "change the total to 450" names only the new figure, so it is accepted
//     only when the document has a single line of quantity 1 and no tax,
//     credit or payment taken off, where the total and the line are the same.
// Returns null when the reply is not a price correction at all, so the
// wording edit handles it as before.
const FILLER = /^(?:(?:yes|yep|yeah|ok|okay|no|wait|actually|oops|sorry|hold on|hang on|one sec|darla|please|pls|and|also|but)\b[\s,.!:;-]*)+/i;
const MONEY = String.raw`\$?\s?(\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)`;
const TARGET = String.raw`(?:it|that|this|(?:the\s+)?(?:total|price|amount|cost|invoice|quote|figure|number))`;
const VERB = String.raw`(?:(?:change|make|set|update|correct)\s+)?`;
const NOT = String.raw`[,;]?\s+(?:not|instead of|rather than)\s+`;
const SWAP = new RegExp(`^${VERB}(?:${TARGET}\\s+)?(?:(?:to|be|is|should be)\\s+)?${MONEY}${NOT}${MONEY}$`, 'i');
const SWAP_STATED = new RegExp(`^(?:its|it's|it is|should be|total is|price is)\\s+${MONEY}${NOT}${MONEY}$`, 'i');
const FROM_TO = new RegExp(`^(?:change|correct|update|replace)\\s+${MONEY}\\s+(?:to|with)\\s+${MONEY}$`, 'i');
const NEW_TOTAL = new RegExp(`^${VERB}${TARGET}\\s+(?:(?:to|be|is|should be|needs to be)\\s+)?${MONEY}$`, 'i');
const amount = value => Number(String(value).replace(/,/g, ''));
const cents = value => Math.round(Number(value) * 100);
const dollars = value => `$${Number(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const short = value => dollars(value).replace(/\.00$/, '');
const refuse = message => ({ ok: false, error: `${message} The original draft was kept.` });
export function applyPriceCorrection(items, instruction, fields = {}) {
  if (!Array.isArray(items) || !items.length || typeof instruction !== 'string') return null;
  // "Yes" then "wait, make it 450 not 400": the words around the correction
  // are dropped; more than one instruction line is not a price correction.
  const lines = instruction.split(/\r?\n/).map(line => line.trim().replace(FILLER, '').trim()).filter(Boolean);
  if (lines.length !== 1) return null;
  const line = lines[0].replace(/[.!]+$/, '');
  const swap = SWAP.exec(line) || SWAP_STATED.exec(line);
  const fromTo = swap ? null : FROM_TO.exec(line);
  const total = swap || fromTo ? null : NEW_TOTAL.exec(line);
  if (!swap && !fromTo && !total) return null;
  const next = amount(swap ? swap[1] : fromTo ? fromTo[2] : total[1]);
  const old = swap ? amount(swap[2]) : fromTo ? amount(fromTo[1]) : null;
  if (!Number.isFinite(next) || next > 1000000) return refuse('That price cannot be used.');
  const listed = items.map(item => `${item.description} ${short(item.unit_price)}`).join('; ');
  let index;
  if (old !== null) {
    const priced = items.map((item, at) => cents(item.unit_price) === cents(old) ? at : -1).filter(at => at >= 0);
    if (priced.length > 1) return refuse(`${priced.length} lines are priced at ${short(old)}, so I cannot tell which one to change. Change it on the review page.`);
    if (!priced.length) return refuse(`No line on this document is priced at ${short(old)}. Its lines are: ${listed}.`);
    index = priced[0];
  } else {
    const adjusted = ['tax', 'paid', 'credit'].some(key => Number(String(fields?.[key] ?? '').replace(/[$,\s]/g, '')) > 0);
    if (items.length !== 1 || Number(items[0].qty) !== 1 || adjusted) return refuse(`${items.length > 1 ? `This document has ${items.length} priced lines` : 'This document has a quantity, tax, credit or payment that changes its total'}, so a new total alone does not say which price to change. Name the old price and the new one, for example: Change ${short(items[0].unit_price)} to ${short(next)}. Its lines are: ${listed}.`);
    index = 0;
  }
  if (cents(items[index].unit_price) === cents(next)) return { ok: true, changed: false, items };
  if (items.reduce((sum, item, at) => sum + cents(at === index ? next : item.unit_price) * Number(item.qty), 0) > 100000000) return refuse('That would take the document over $1,000,000.00.');
  return { ok: true, changed: true, items: items.map((item, at) => at === index ? { ...item, unit_price: next } : item), note: `${items[index].description}: ${dollars(items[index].unit_price)} is now ${dollars(next)}.` };
}
// The priced lines as the owner reads them in a review email.
export const itemLines = items => Array.isArray(items) && items.length ? items.map(item => `- ${item.description}: ${Number(item.qty) === 1 ? '' : `${item.qty} x `}${dollars(item.unit_price)}`).join('\n') : '';
