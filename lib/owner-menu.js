// The screens, and the owner's own menu: the order, what sits on the phone's bottom bar,
// and what is hidden. Plain data in, plain data out: the page and the server
// (lib/owner-preferences.js) both use it, and it is checked without a browser.
export const SCREENS = [
  { id: 'inquiries', name: 'Inquiries', short: 'Inquiries', words: ['inquiries', 'inquiry', 'leads', 'enquiries'] },
  { id: 'activity', name: 'Calls and reviews', short: 'Calls', words: ['calls and reviews', 'calls and activity', 'activity', 'calls', 'messages', 'bookings', 'reviews', 'follow-ups', 'followups'] },
  { id: 'quotes', name: 'Quotes', short: 'Quotes', words: ['quotes', 'quote', 'estimates', 'accepted quotes'] },
  { id: 'jobs', name: 'Jobs', short: 'Jobs', words: ['jobs', 'job', 'schedule'] },
  { id: 'invoices', name: 'Invoices', short: 'Invoices', words: ['invoices', 'invoice', 'bills'] },
  { id: 'documents', name: 'Documents', short: 'Docs', words: ['documents', 'docs', 'document'] },
  { id: 'contacts', name: 'Website visitors', short: 'Visitors', words: ['website visitors', 'visitors', 'visitor contacts', 'contacts', 'customers', 'people', 'clients'] },
  { id: 'assistant', name: 'Assistant', short: 'Assistant', words: ['assistant', 'personal assistant', 'pa'] },
  { id: 'research', name: 'Competitor research', short: 'Research', words: ['competitor research', 'research', 'competitors'] },
  { id: 'payments', name: 'Online payments', short: 'Payments', words: ['online payments', 'payments', 'stripe', 'card payments'] },
  { id: 'updates', name: 'Updates and phone', short: 'Updates', words: ['updates and phone', 'updates and phone line', 'updates', 'daily updates', 'digest', 'phone line'] },
  { id: 'pin', name: 'Phone PIN', short: 'PIN', words: ['darla pin', 'owner pin', 'pin', 'darla'] },
];
export const BAR_SIZE = 4;
export const START = Object.freeze({ order: ['inquiries', 'activity', 'jobs', 'quotes', 'invoices', 'documents', 'contacts', 'assistant', 'research', 'payments', 'updates', 'pin'], bar: ['today', 'inquiries', 'jobs', 'invoices'], hidden: [] });
export const screenById = id => SCREENS.find(s => s.id === id);
export const nameOf = id => id === 'today' ? 'Today' : screenById(id)?.name || id;

// Whatever was saved, every screen is in the menu exactly once: one added later joins the end.
export function tidy(saved) {
  const known = START.order, list = value => Array.isArray(value) ? [...new Set(value)] : [];
  const order = list(saved?.order).filter(id => known.includes(id));
  const bar = list(saved?.bar).filter(id => id === 'today' || known.includes(id)).slice(0, BAR_SIZE);
  return { order: [...order, ...known.filter(id => !order.includes(id))], bar: bar.length ? bar : [...START.bar], hidden: list(saved?.hidden).filter(id => known.includes(id)) };
}
export function move(prefs, id, to) {
  const order = prefs.order.filter(x => x !== id);
  order.splice(Math.max(0, Math.min(order.length, to)), 0, id);
  return { ...prefs, order };
}
export function setBar(prefs, id, on) {
  if (!on) return prefs.bar.length > 1 ? { ...prefs, bar: prefs.bar.filter(x => x !== id) } : prefs;
  if (prefs.bar.includes(id) || prefs.bar.length >= BAR_SIZE) return prefs;
  return { ...prefs, bar: [...prefs.bar, id] };
}
export const setHidden = (prefs, id, on) => ({ ...prefs, hidden: on ? [...new Set([...prefs.hidden, id])] : prefs.hidden.filter(x => x !== id) });

// "Put quotes on the bottom bar instead of jobs, and hide research" → the changed menu, what
// was understood in plain words, and what was not. Ordinary sentences, not set phrases: each
// part is read for which screens it names and what it says about them.
const NUMBER = { first: 0, second: 1, third: 2, fourth: 3, fifth: 4, '1st': 0, '2nd': 1, '3rd': 2, '4th': 3, '5th': 4 };
const NAMES = SCREENS.flatMap(s => s.words.map(w => [w, s.id])).concat([['today', 'today']]).sort((a, b) => b[0].length - a[0].length);
const named = text => { const found = []; let rest = ` ${text} `; for (const [w, id] of NAMES) { const at = rest.search(new RegExp(`\\b${w}\\b`)); if (at >= 0 && !found.some(f => f.id === id)) { found.push({ id, at }); rest = rest.slice(0, at) + '#'.repeat(w.length) + rest.slice(at + w.length); } } return found.sort((a, b) => a.at - b.at).map(f => f.id); };
export function sayMenu(words, prefs) {
  let next = tidy(prefs); const said = [], missed = [];
  const text = String(words).toLowerCase().replace(/[’']/g, '').replace(/[“”"]/g, '');
  const verb = '(?:please\\s+)?(?:put|move|hide|show|bring|take|remove|reset|swap|switch|make|get|add|drop|replace|i )';
  const parts = text.split(new RegExp(`[.;!?\\n]+|,\\s*(?:and\\s+|then\\s+)?(?=${verb})|\\s+(?:and|then|but|also)\\s+(?:then\\s+|also\\s+)?(?=${verb})`, 'i')).map(x => x.trim()).filter(Boolean);
  const list = ids => ids.map(nameOf).join(' and '), others = ids => ids.filter(id => id !== 'today');
  const onto = (id, out) => {
    if (next.bar.includes(id)) return said.push(`${nameOf(id)} is already on the bottom bar.`);
    if (out && next.bar.includes(out)) { next = { ...next, bar: next.bar.map(x => x === out ? id : x) }; return said.push(`Put ${nameOf(id)} on the bottom bar in place of ${nameOf(out)}.`); }
    if (next.bar.length >= BAR_SIZE) { const last = next.bar.filter(x => x !== 'today').at(-1); next = { ...next, bar: next.bar.map(x => x === last ? id : x) }; return said.push(`Put ${nameOf(id)} on the bottom bar. It holds ${BAR_SIZE}, so ${nameOf(last)} moved to More.`); }
    next = setBar(next, id, true); said.push(`Put ${nameOf(id)} on the bottom bar.`);
  };
  for (const p of parts) {
    const ids = named(p), bar = /\bbar\b|\bon my phone\b/.test(p), instead = p.match(/\b(?:instead of|in place of|rather than|replace|replacing)\b/);
    if (/\breset\b|\bstart over\b|\bthe way it (?:was|came)\b|\beverything back\b/.test(p)) { next = tidy(START); said.push('Everything is back the way it came.'); }
    else if (!ids.length) missed.push(p);
    else if (/\b(?:swap|switch|trade)\b/.test(p) && others(ids).length === 2 && !bar) { const [a, b] = ids; next = { ...next, order: next.order.map(x => x === a ? b : x === b ? a : x) }; said.push(`Swapped ${nameOf(a)} and ${nameOf(b)}.`); }
    else if (instead && ids.length === 2) { const [a, b] = /\breplace\b/.test(p) && !/\binstead\b/.test(p) ? [ids[1], ids[0]] : ids; if (bar || (next.bar.includes(b) && !next.bar.includes(a))) onto(a, b); else { next = move(next, a, next.order.indexOf(b)); said.push(`Moved ${nameOf(a)} to where ${nameOf(b)} was.`); } }
    else if (bar && /\b(?:take|remove|off|out|drop|dont|not)\b/.test(p)) { for (const id of ids) next = setBar(next, id, false); said.push(`Took ${list(ids)} off the bottom bar. You will find ${ids.length > 1 ? 'them' : 'it'} under More.`); }
    else if (bar && /\bswap|\bswitch/.test(p) && ids.length === 2) { const [a, b] = ids; next.bar.includes(a) && !next.bar.includes(b) ? onto(b, a) : onto(a, b); }
    else if (bar) ids.forEach(id => onto(id));
    else if (/\b(?:hide|remove|get rid|lose|drop|never use|dont use|dont need|dont want|do not (?:use|need|want)|take)\b/.test(p) && others(ids).length) { for (const id of others(ids)) next = setHidden(next, id, true); said.push(`Hid ${list(others(ids))} from the menu. Search still finds ${ids.length > 1 ? 'them' : 'it'}, and Today still tells you if something there needs you.`); }
    else if (ids.length > 1 && /\b(above|before|ahead of|over|on top of|below|after|under|underneath|behind|beneath)\b/.test(p) && others(ids).length === ids.length) {
      const above = /\b(above|before|ahead of|over|on top of)\b/.test(p), at = ids.at(-1), movers = ids.slice(0, -1);
      for (const id of above ? movers : [...movers].reverse()) next = move(next, id, next.order.filter(x => x !== id).indexOf(at) + (above ? 0 : 1)); said.push(`Moved ${list(movers)} to just ${above ? 'above' : 'below'} ${nameOf(at)}.`);
    }
    else if (/\b(?:last|(?:the|very) (?:bottom|end)|at the bottom|to the end)\b/.test(p) && others(ids).length) { for (const id of others(ids)) next = move(next, id, 99); said.push(`Moved ${list(others(ids))} to the end.`); }
    else if (/\b(?:top|start|front|1st|first|second|2nd|third|3rd|fourth|4th|fifth|5th)\b/.test(p) && others(ids).length) { const spot = NUMBER[(p.match(/\b(first|second|third|fourth|fifth|1st|2nd|3rd|4th|5th)\b/) || [])[1]] ?? 0; others(ids).forEach((id, n) => { next = move(next, id, spot + n); }); said.push(spot ? `Moved ${list(others(ids))} to number ${spot + 1}, under Today.` : `Moved ${list(others(ids))} to the top, right under Today.`); }
    else if (/\b(?:show|unhide|bring|add|want|see)\b/.test(p) && others(ids).some(id => next.hidden.includes(id))) { for (const id of others(ids)) next = setHidden(next, id, false); said.push(`${list(others(ids))}: back in the menu.`); }
    else missed.push(p);
  }
  return { prefs: next, said, missed };
}
