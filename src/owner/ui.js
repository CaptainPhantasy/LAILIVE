// Small pieces every screen of the workspace is made of.
import { icon } from './icons.js';
export const $ = id => document.getElementById(id);
export function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === false || value == null) continue;
    if (key === 'text') el.textContent = value; else if (key === 'class') el.className = value; else if (key.startsWith('on')) el[key] = value;
    else if (key in el && typeof value !== 'string') el[key] = value; else el.setAttribute(key, value === true ? '' : value);
  }
  el.append(...kids.flat(4).filter(kid => kid != null && kid !== false && kid !== '')); return el;
}
export const node = (tag, text) => h(tag, { text });
export const phone = matchMedia('(max-width: 743px)'), desk = matchMedia('(min-width: 1100px)'), still = matchMedia('(prefers-reduced-motion: reduce)');
export const EASE = 'cubic-bezier(.2,.7,.3,1)';

// The result of the last action (M4, 220 ms). It is fixed to the window (owner.css), so it is
// in view wherever on the page the button was. A success clears itself; a problem stays until
// the next action replaces it, or until the owner starts typing what was missing.
let statusTimer, saidAt = 0;
export function status(text, error = false, undo = null) {
  const el = $('status'); clearTimeout(statusTimer); saidAt = Date.now();
  el.classList.toggle('error', Boolean(error));
  if (!text) return el.replaceChildren();
  el.replaceChildren(...[h('p', { text }), undo && h('button', { type: 'button', class: 'undo', text: 'Undo', onclick: undo }), h('button', { type: 'button', class: 'status-close', 'aria-label': 'Close this message', onclick: () => status('') }, icon('close', 18))].filter(Boolean));
  if (!still.matches) el.animate([{ opacity: 0, translate: '0 8px' }, { opacity: 1, translate: '0 0' }], { duration: 220, easing: EASE });
  if (!error) statusTimer = setTimeout(() => status(''), undo ? 10000 : 8000);
}
// A message belongs to the screen it was said on, so moving on clears it.
export const hush = () => { if (Date.now() - saidAt > 700) status(''); };
document.addEventListener('input', () => { if ($('status').classList.contains('error')) status(''); });

export const link = (label, key, look = '') => h('a', { class: `btn ${look}`, href: `#${key}`, text: label });
// Opens beside the workspace: a document, the job page, the owner's own phone or maps.
export const out = (label, href, look = '', glyph = '') => h('a', { class: `btn ${look}`, href, ...(/^(tel|mailto):/.test(href) ? {} : { target: '_blank', rel: 'noopener noreferrer' }) }, glyph ? icon(glyph, 18) : null, label);
export const part = (title, ...kids) => h('section', { class: 'part' }, title ? h('h3', { text: title }) : null, ...kids);
export const facts = pairs => h('dl', { class: 'facts' }, pairs.filter(pair => pair && pair[1]).map(([name, value]) => [h('dt', { text: name }), h('dd', {}, value)]));
export const fold = (label, className) => { const el = h('details', { class: className }); el.append(h('summary', { text: label })); return el; };
export const row = (...kids) => h('div', { class: 'choice-row' }, kids);

// A button that does one thing, says how it went, and cannot be pressed twice at once.
export function action(label, fn, look = '') {
  const b = h('button', { type: 'button', class: `btn ${look}`, text: label });
  b.onclick = async () => { b.disabled = true; try { const said = await fn(); if (said && typeof said === 'object') status(said.text, said.error, said.undo); else status(said || ''); } catch (e) { status(e.message, true); } finally { b.disabled = false; } };
  return b;
}
// A choice that moves money or sends takes a second press: the first turns the button into its
// confirmation for six seconds, and leaving it alone changes nothing.
export function confirmAction(label, ask, fn, look = '') {
  const b = action(label, fn, look), run = b.onclick; let armed = 0;
  const rest = () => { armed = 0; b.textContent = label; b.classList.remove('armed'); };
  b.onclick = async () => { if (Date.now() < armed) { rest(); return run(); } armed = Date.now() + 6000; b.textContent = ask; b.classList.add('armed'); setTimeout(() => { if (armed && Date.now() >= armed) rest(); }, 6100); };
  return b;
}
// Something half typed is never thrown away by a reload: this says whether there is any.
export const unsaved = root => [...root.querySelectorAll('input, textarea')].some(el => el.type === 'checkbox' || el.type === 'radio' ? el.checked !== el.defaultChecked : el.type !== 'search' && el.value !== el.defaultValue);
