// The console's own dialog, in place of the browser's confirm() and prompt() boxes.
// Built on <dialog>, so focus is trapped and Escape cancels; it resolves to the
// confirm value, or false when cancelled. Opening and closing animate in CSS.
import { icon } from './icons.js';

const el = (tag, attrs = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === 'text') node.textContent = value;
    else if (value !== false && value != null) node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...children.filter(Boolean));
  return node;
};

let current = null;

/**
 * askDialog({ title, body, confirmLabel, cancelLabel, tone: 'default'|'danger', input: { label, value, hint, validate } })
 * resolves to true (or the input's value) when confirmed, false when cancelled.
 */
export function askDialog({ title, body = '', confirmLabel = 'Continue', cancelLabel = 'Cancel', tone = 'default', input = null } = {}) {
  if (current) current.close('cancel');
  const dialog = el('dialog', { class: `dialog dialog-${tone}`, 'aria-labelledby': 'dialog-title', 'aria-describedby': body ? 'dialog-body' : null });
  const field = input ? el('input', { id: 'dialog-input', value: input.value || '', autocomplete: 'off', spellcheck: 'false', autocapitalize: 'off', 'aria-describedby': 'dialog-hint dialog-error' }) : null;
  const error = input ? el('p', { id: 'dialog-error', class: 'field-error', role: 'alert' }) : null;
  const confirm = el('button', { type: 'submit', class: `btn ${tone === 'danger' ? 'btn-danger' : 'btn-primary'}`, value: 'confirm', text: confirmLabel });
  const cancel = el('button', { type: 'button', class: 'btn btn-quiet', text: cancelLabel });
  const close = el('button', { type: 'button', class: 'icon-btn dialog-close', 'aria-label': 'Close' }, icon('close'));
  const form = el('form', { method: 'dialog', class: 'dialog-panel' },
    el('div', { class: 'dialog-head' }, el('h2', { id: 'dialog-title', text: title }), close),
    body ? el('p', { id: 'dialog-body', class: 'dialog-body', text: body }) : null,
    input ? el('div', { class: 'field' }, el('label', { for: 'dialog-input', text: input.label }), field, input.hint ? el('p', { id: 'dialog-hint', class: 'hint', text: input.hint }) : null, error) : null,
    el('div', { class: 'dialog-actions' }, cancel, confirm));
  dialog.append(form);
  document.body.append(dialog);
  current = dialog;

  return new Promise(resolve => {
    let result = false;
    const finish = value => { result = value; dialog.classList.add('closing'); setTimeout(() => dialog.close(), matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 180); };
    cancel.addEventListener('click', () => finish(false));
    close.addEventListener('click', () => finish(false));
    dialog.addEventListener('cancel', event => { event.preventDefault(); finish(false); });
    dialog.addEventListener('click', event => { if (event.target === dialog) finish(false); });
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (input) {
        const value = field.value.trim();
        const problem = input.validate ? input.validate(value) : '';
        if (problem) { error.textContent = problem; field.setAttribute('aria-invalid', 'true'); field.focus(); return; }
        finish(value);
      } else finish(true);
    });
    dialog.addEventListener('close', () => { dialog.remove(); if (current === dialog) current = null; resolve(result); });
    dialog.showModal();
    (field || (tone === 'danger' ? cancel : confirm)).focus();
    if (field) field.select();
  });
}
