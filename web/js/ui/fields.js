// Form controls that remember their original value (data-orig) so the
// editor can tell what changed, and number inputs that enforce the range
// the underlying save field can actually hold.

import { el, select } from '../dom.js';
import { clampToRange, describeRange, fitsRange } from '../limits.js';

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

function flash(inp, msg) {
  const tip = el('span', { class: 'clamp-tip', text: msg, role: 'status' });
  inp.insertAdjacentElement('afterend', tip);
  setTimeout(() => tip.remove(), 2600);
}

export const field = (label, control, hint) =>
  el('label', { class: 'field' }, el('span', { class: 'field-label', text: label }), control,
     hint ? el('span', { class: 'hint', text: hint }) : null);
