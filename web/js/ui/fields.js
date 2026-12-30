// Form controls that remember their original value (data-orig) so the
// editor can tell what changed, and number inputs that enforce the range
// the underlying save field can actually hold.

import { el, option, select } from '../dom.js';
import { ITEM_QUALITIES, RED_QUALITY, clampToRange, describeRange, fitsRange } from '../limits.js';
import { gainsFromRedStar } from '../catalog.js';

// Integer input bound to `range` ({min, max, width} from limits.js). Out of
// range values are clamped when the field is committed (blur / Enter), and
// the allowed range is shown on hover.
export function intInput(value, range, attrs = {}) {
  const hint = `Allowed: ${describeRange(range)}`
    + (range.width ? '. The value is patched in place, so it must keep its stored size.' : '');
  const inp = el('input', {
    type: 'number', step: 1, inputmode: 'numeric', value: String(value),
    min: range.min, max: range.max, title: hint,
    ...attrs, data: { orig: String(value), ...(attrs.data || {}) },
  });
  inp.range = range;
  inp.addEventListener('change', () => {
    if (inp.value.trim() === '') { inp.value = inp.dataset.orig; return; }
    const v = Number(inp.value);
    if (fitsRange(v, range)) return;
    const c = clampToRange(v, range);
    inp.value = String(c ?? inp.dataset.orig);
    flash(inp, `Clamped to ${inp.value} (${hint.replace(/\..*$/, '')})`);
  });
  return inp;
}

// Float input (F32 fields).
export function floatInput(value, range, attrs = {}) {
  const inp = el('input', {
    type: 'number', step: 'any', value: String(value), min: range.min, max: range.max,
    title: `Allowed: ${describeRange(range)}`,
    ...attrs, data: { orig: String(value), float: '1', ...(attrs.data || {}) },
  });
  inp.range = range;
  inp.addEventListener('change', () => {
    const v = Number(inp.value);
    if (inp.value.trim() === '' || !Number.isFinite(v)) inp.value = inp.dataset.orig;
    else if (v < range.min || v > range.max) inp.value = String(Math.min(range.max, Math.max(range.min, v)));
  });
  return inp;
}

export function checkbox(checked, attrs = {}) {
  return el('input', { type: 'checkbox', checked, ...attrs,
    data: { orig: checked ? '1' : '0', ...(attrs.data || {}) } });
}

export function trackedSelect(options, value, attrs = {}) {
  return select(options, value, { ...attrs, data: { orig: value, ...(attrs.data || {}) } });
}

export const qualityLabel = q => (q === RED_QUALITY ? 'Red' : q ? '★'.repeat(q) : '–');

// Quality stars of a gear item. `orig` is the value in the save, which differs
// from `cur` once another item has been picked for the slot.
export function qualitySelect(cur, kind, attrs = {}, orig = cur) {
  const s = trackedSelect([
    ...ITEM_QUALITIES.map(q => option(String(q), qualityLabel(q))),
    ITEM_QUALITIES.includes(cur) ? null : option(String(cur), `? ${cur}`),
  ], String(cur), { ...attrs, class: 'quality', data: { ...attrs.data, orig: String(orig) } });
  s.title = 'Quality. ★ to ★★★ raise the stats by 10 / 20 / 30% (30 / 40 / 50% on helmets), on legendary gear too. '
    + (gainsFromRedStar(kind) ? 'The red star gives this item its arena champion stats.'
      : 'The red star is only a mark on this item: its stats are those of no stars.');
  return s;
}

// Current value of a tracked control, or undefined when unchanged/invalid.
export function changedValue(ctrl) {
  if (ctrl.type === 'checkbox') {
    const was = ctrl.dataset.orig === '1';
    return ctrl.checked !== was ? ctrl.checked : undefined;
  }
  if (ctrl.tagName === 'SELECT') return ctrl.value !== ctrl.dataset.orig ? ctrl.value : undefined;
  if (ctrl.type === 'number') {
    if (ctrl.value.trim() === '') return undefined;
    const v = Number(ctrl.value);
    if (!Number.isFinite(v) || v === Number(ctrl.dataset.orig)) return undefined;
    return v;
  }
  return ctrl.value !== ctrl.dataset.orig ? ctrl.value : undefined;
}

export function isInvalid(ctrl) {
  if (ctrl.type !== 'number' || !ctrl.range || ctrl.value.trim() === '') return false;
  const v = Number(ctrl.value);
  if (ctrl.dataset.float) return !Number.isFinite(v) || v < ctrl.range.min || v > ctrl.range.max;
  return !fitsRange(v, ctrl.range);
}

export function resetControl(ctrl) {
  if (ctrl.type === 'checkbox') ctrl.checked = ctrl.dataset.orig === '1';
  else ctrl.value = ctrl.dataset.orig;
}

export function flash(inp, msg) {
  const tip = el('span', { class: 'clamp-tip', text: msg, role: 'status' });
  inp.insertAdjacentElement('afterend', tip);
  setTimeout(() => tip.remove(), 2600);
}

// A small (?) button that opens its help text in a popup next to it. Helper
// text lives here rather than in the page, beside the input or title it
// explains. Closes on Escape or a click elsewhere (a native popover).
let helpSeq = 0;
export function help(text) {
  if (!text) return null;
  const id = `help-${++helpSeq}`;
  const pop = el('span', { class: 'help-pop', id, popover: 'auto', role: 'tooltip', text });
  const btn = el('button', { type: 'button', class: 'help-btn', text: '?', popovertarget: id, 'aria-label': 'Help', 'aria-describedby': id });
  pop.addEventListener('toggle', e => {
    if (e.newState !== 'open') return;
    const b = btn.getBoundingClientRect(), w = pop.offsetWidth, h = pop.offsetHeight, pad = 8;
    const left = Math.max(pad, Math.min(b.left, window.innerWidth - w - pad));
    const below = b.bottom + 6, top = below + h > window.innerHeight - pad && b.top - 6 - h > pad ? b.top - 6 - h : below;
    pop.style.left = `${left}px`; pop.style.top = `${top}px`;
  });
  return el('span', { class: 'help-wrap' }, btn, pop);
}

// A heading with its help beside it.
export const heading = (tag, title, helpText) => el(tag, null, title, help(helpText));

export const field = (label, control, hint) =>
  el('label', { class: 'field' }, el('span', { class: 'field-label', text: label }), control,
     hint ? el('span', { class: 'hint', text: hint }) : null);
