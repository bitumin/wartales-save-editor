// Add/remove list editor: existing entries are chips that can be marked for
// removal, new entries are added from a grouped picker. Pending changes live
// on the chips (data-mode = existing | add | remove) and are read back with
// `pendingChips`.

import { el, option } from '../dom.js';

// items:   [{ id, locked?: string }]   (locked = reason the chip can't be removed)
// groups:  [[label, [id, …]], …]       picker options
// label:   id → display text
// role:    tag used to find this editor's chips
// max:     maximum number of entries after edits
// disabledReason: hide the picker and explain why
export function chipEditor({ items, groups, label, role, max, placeholder, disabledReason, onChange }) {
  const list = el('div', { class: 'trait-list', data: { chips: role } });
  const present = new Set(items.map(i => i.id));
  let picker = null;
  const titleFor = id => label(id) === id ? id : `${label(id)} · ${id}`;

  const chip = (id, mode, locked) => {
    const c = el('span', { class: `trait-chip ${mode}`, data: { id, mode }, title: locked || titleFor(id) });
    c.append(label(id));
    if (locked) { c.classList.add('locked'); return c; }
    const btn = el('button', { type: 'button', class: 'chip-x', text: '×' });
    const sync = () => {
      const m = c.dataset.mode;
      c.className = `trait-chip ${m}`;
      btn.title = m === 'add' ? 'Cancel adding' : m === 'remove' ? 'Keep' : 'Remove';
      btn.setAttribute('aria-label', `${btn.title}: ${label(id)}`);
    };
    btn.addEventListener('click', () => {
      if (c.dataset.mode === 'add') {
        c.remove();
        picker?.querySelector(`option[value="${CSS.escape(id)}"]`)?.removeAttribute('hidden');
      } else {
        c.dataset.mode = c.dataset.mode === 'existing' ? 'remove' : 'existing';
        sync();
      }
      onChange();
    });
    sync();
    c.append(btn);
    return c;
  };

  for (const it of items) list.append(chip(it.id, 'existing', it.locked));
  if (disabledReason) return [list, el('p', { class: 'warn', text: disabledReason })];

  picker = el('select', { 'aria-label': placeholder },
    option('', placeholder),
    groups.map(([g, ids]) => el('optgroup', { label: g },
      ids.filter(id => !present.has(id)).map(id => option(id, label(id) === id ? id : `${label(id)} (${id})`)))));
  const count = el('span', { class: 'muted small' });
  const live = () => list.querySelectorAll('.trait-chip:not(.remove)').length;
  picker.addEventListener('change', () => {
    const id = picker.value;
    picker.value = '';
    if (!id || list.querySelector(`[data-id="${CSS.escape(id)}"]`)) return;
    if (max != null && live() >= max) { count.textContent = `limit of ${max} reached`; return; }
    list.append(chip(id, 'add'));
    picker.querySelector(`option[value="${CSS.escape(id)}"]`)?.setAttribute('hidden', '');
    onChange();
  });
  return [list, el('div', { class: 'trait-add' }, picker, count)];
}

export const pendingChips = (root, role, mode) =>
  [...root.querySelectorAll(`[data-chips="${role}"] .trait-chip[data-mode="${mode}"]`)].map(c => c.dataset.id);
