// Add/remove list editor: existing entries are chips that can be marked for
// removal, new entries are added from a searchable picker. Pending changes
// live on the chips (data-mode = existing | add | remove) and are read back
// with `pendingChips`.

import { el, option, select } from '../dom.js';
import { RED_TRAIT_LEVEL, traitLevelLabel } from '../catalog.js';
import { picker } from './picker.js';

// items:   [{ id, locked?: string }]   (locked = reason the chip can't be removed)
// groups:  [[label, [id, …]], …]       picker options
// label:   id → display text;  hint: id → secondary text (optional)
// role:    tag used to find this editor's chips
// max:     maximum number of entries after edits
// star:    optional { on: id → bool, allowed: id → bool, title } — a ★ toggle on
//          each chip (data-star '1' | '0'), e.g. an upgraded skill
// level:   optional { max: id → number of levels (≤ 1: none), of: id → current
//          0-based level, title } — a button on each chip that steps through
//          the levels (data-level: 0 = ★ … 2 = ★★★, 3 = red star), e.g. a horse trait
// target:  optional { allowed: id → bool, of: id → current value, options: id →
//          [[value, text], …], title } — a select on each chip (data-target),
//          e.g. the unit a trait is about; '0' = none
export function chipEditor({ items, groups, label, hint = () => '', role, max, placeholder, onChange, star = null, level = null, target = null, title = null }) {
  const list = el('div', { class: 'chips', data: { chips: role } });
  const titleFor = id => (label(id) === id ? id : `${label(id)} · ${id}`) + (title?.(id) ? ` — ${title(id)}` : '');
  const present = () => new Set([...list.querySelectorAll('.chip:not(.remove)')].map(c => c.dataset.id));

  const chip = (id, mode, locked) => {
    const c = el('span', { class: `chip ${mode}`, data: { id, mode }, title: locked || titleFor(id) });
    c.append(label(id));
    const addStar = () => {
      if (!star?.allowed(id)) return;
      const on = mode === 'existing' && star.on(id);
      const sb = el('button', { type: 'button', class: 'chip-star', text: '★', title: star.title });
      // data-star-dirty marks a changed star, so the editor counts it as a pending edit
      const paint = () => { sb.setAttribute('aria-pressed', c.dataset.star === '1' ? 'true' : 'false'); c.toggleAttribute('data-star-dirty', c.dataset.star !== c.dataset.starOrig); };
      c.dataset.star = c.dataset.starOrig = on ? '1' : '0';
      sb.addEventListener('click', () => { c.dataset.star = c.dataset.star === '1' ? '0' : '1'; paint(); onChange(); });
      paint();
      c.append(sb);
    };
    const addLevel = () => {
      const n = level?.max(id) || 1;
      if (n <= 1) return;
      const lb = el('button', { type: 'button', class: 'chip-level', title: level.title });
      const paint = () => { const lv = Number(c.dataset.level), red = lv >= RED_TRAIT_LEVEL; lb.textContent = red ? '★' : traitLevelLabel(lv); lb.classList.toggle('red', red); lb.setAttribute('aria-label', `${label(id)}: ${traitLevelLabel(lv)}`); c.toggleAttribute('data-level-dirty', c.dataset.level !== c.dataset.levelOrig); };
      c.dataset.level = c.dataset.levelOrig = String(mode === 'existing' ? Math.max(0, level.of(id) || 0) : 0);
      lb.addEventListener('click', () => { c.dataset.level = String((Number(c.dataset.level) + 1) % Math.max(n, Number(c.dataset.levelOrig) + 1)); paint(); onChange(); });
      c._paintLevel = paint;
      paint();
      c.append(lb);
    };
    const addTarget = () => {
      if (!target?.allowed(id)) return;
      c.dataset.target = c.dataset.targetOrig = String(mode === 'existing' ? target.of(id) : 0);
      const s = select(target.options(id).map(([v, text]) => option(v, text)), c.dataset.target, { class: 'chip-target', title: target.title, 'aria-label': `${label(id)}: ${target.title}` });
      const paint = () => { s.value = c.dataset.target; c.toggleAttribute('data-target-dirty', c.dataset.target !== c.dataset.targetOrig); };
      s.addEventListener('change', () => { c.dataset.target = s.value; paint(); onChange(); });
      c._paintTarget = paint;
      c.append(s);
    };
    // A locked chip can't be removed, but can still be starred, levelled or retargeted.
    if (locked) { c.classList.add('locked'); addStar(); addLevel(); addTarget(); c.append(el('span', { class: 'chip-lock', text: '🔒', 'aria-hidden': 'true' })); return c; }
    const btn = el('button', { type: 'button', class: 'chip-x', text: '×' });
    const sync = () => {
      const m = c.dataset.mode;
      c.className = `chip ${m}`;
      btn.title = m === 'add' ? 'Cancel adding' : m === 'remove' ? 'Keep' : 'Remove';
      btn.setAttribute('aria-label', `${btn.title}: ${label(id)}`);
    };
    btn.addEventListener('click', () => {
      if (c.dataset.mode === 'add') c.remove();
      else { c.dataset.mode = c.dataset.mode === 'existing' ? 'remove' : 'existing'; sync(); }
      onChange();
    });
    sync();
    addStar();
    addLevel();
    addTarget();
    c.append(btn);
    return c;
  };

  for (const it of items) list.append(chip(it.id, 'existing', it.locked));
  const note = el('span', { class: 'muted small' });
  const add = picker({
    action: true, placeholder, label: placeholder,
    groups: groups.map(([g, ids]) => [g, ids.map(id => ({ id, text: label(id), hint: hint(id) || (label(id) === id ? '' : id) }))]),
  });
  add.exclude = present;                                    // what the unit already has isn't offered
  add.addEventListener('pick', e => {
    const id = e.detail.id;
    note.textContent = '';
    if (max != null && present().size >= max) { note.textContent = `limit of ${max} reached`; return; }
    // Picking one that is marked for removal keeps it instead.
    const removed = [...list.querySelectorAll('.chip.remove')].find(c => c.dataset.id === id);
    if (removed) { removed.querySelector('.chip-x').click(); return; }
    list.append(chip(id, 'add'));
    onChange();
  });
  return el('div', { class: 'chip-editor' }, list, el('div', { class: 'chip-add' }, add, note));
}

export const pendingChips = (root, role, mode) =>
  [...root.querySelectorAll(`[data-chips="${role}"] .chip[data-mode="${mode}"]`)].map(c => c.dataset.id);

// Undo pending chip changes under `root`.
export function resetChips(root) {
  root.querySelectorAll('.chip[data-mode="add"]').forEach(c => c.remove());
  root.querySelectorAll('.chip[data-mode="remove"]').forEach(c => c.querySelector('.chip-x')?.click());
  root.querySelectorAll('.chip[data-star]').forEach(c => { if (c.dataset.star !== c.dataset.starOrig) c.querySelector('.chip-star')?.click(); });
  root.querySelectorAll('.chip[data-level]').forEach(c => { if (c.dataset.level !== c.dataset.levelOrig) { c.dataset.level = c.dataset.levelOrig; c._paintLevel?.(); } });
  root.querySelectorAll('.chip[data-target-dirty]').forEach(c => { c.dataset.target = c.dataset.targetOrig; c._paintTarget?.(); });
}
