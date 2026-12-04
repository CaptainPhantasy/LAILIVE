// Where this visitor came from, kept from their first page so the owner can see which
// advertising brought each lead. Read once, on the first public page of a visit:
// campaign tags (utm_*), ad click ids (gclid, fbclid, msclkid), the site that linked
// here, and the page they landed on. It is kept in this browser and sent only with a
// lead the visitor creates (an inquiry, or contact details the site saves). A visitor
// who stopped detail saving, or whose browser sends Global Privacy Control, has nothing
// stored and nothing sent.
export const FIRST_TOUCH_KEY = 'legacyai_first_touch_v1';
const STOPPED_KEY = 'legacyai_visitor_capture_stopped_v1';
const KEEP_MS = 90 * 86400000;
const TAGS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'];
const CLICKS = ['gclid', 'fbclid', 'msclkid'];
const short = (value, max) => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);

// The first touch read from an address and a referrer. Pure, so it is tested without a browser.
export function readTouch({ href, referrer = '', now = Date.now() }) {
  let url; try { url = new URL(href); } catch { return null; }
  const touch = { landing: short(url.pathname, 200) || '/', at: new Date(now).toISOString() };
  for (const name of TAGS) { const value = short(url.searchParams.get(name), 120); if (value) touch[name] = value; }
  for (const name of CLICKS) { const value = short(url.searchParams.get(name), 200); if (value) touch[name] = value; }
  // Only another site counts as a referrer, and only its address without the query, so
  // nothing a search engine or a mail program put in the link is kept.
  try { const from = new URL(referrer); if (from.host && from.host !== url.host && /^https?:$/.test(from.protocol)) touch.referrer = short(`${from.origin}${from.pathname}`, 300); } catch { /* no referrer */ }
  return touch;
}

const memory = new WeakMap();
// The stored first touch, recorded now if this is the first page. Null when saving is off.
export function firstTouch(win = globalThis.window, doc = globalThis.document) {
  if (!win || !doc) return null;
  const read = key => { try { return win.localStorage.getItem(key); } catch { return null; } };
  if (read(STOPPED_KEY) === 'true' || win.navigator?.globalPrivacyControl === true) { memory.delete(win); try { win.localStorage.removeItem(FIRST_TOUCH_KEY); } catch { /* nothing stored */ } return null; }
  try {
    const kept = JSON.parse(read(FIRST_TOUCH_KEY) || 'null');
    if (kept && typeof kept.landing === 'string' && Date.now() - Date.parse(kept.at) < KEEP_MS) return kept;
  } catch { /* unreadable: record again */ }
  // Storage blocked or full: the reading is kept for this page, so every call returns the same
  // touch. A retried inquiry then sends the same bytes and is recognised as the same inquiry.
  if (memory.has(win)) return memory.get(win);
  const touch = readTouch({ href: win.location.href, referrer: doc.referrer });
  if (!touch) return null;
  try { win.localStorage.setItem(FIRST_TOUCH_KEY, JSON.stringify(touch)); } catch { memory.set(win, touch); }
  return touch;
}

// Record the first touch as soon as any public page loads this module.
if (typeof window !== 'undefined' && typeof document !== 'undefined') firstTouch();
