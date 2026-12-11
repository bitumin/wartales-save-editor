// One inventory (carried / camp chest / tavern): its items with quantity or
// level/quality editing, removal, and adding new items into free slots.
// `collect()` returns { inventory: [...], inventoryAdd: [...] } edits.

import { el, option } from '../dom.js';
import {
  ITEM_CATEGORIES, addableItems, isGear, itemCategory, itemQualityMax, itemSubclassFor,
} from '../catalog.js';
import { anyWidthRange, capped, GAME, LIMITS } from '../limits.js';
import { slotRemovalBlocker, stackFor } from '../save/inventory.js';
import { changedValue, checkbox, flash, help, intInput } from './fields.js';
import { picker } from './picker.js';
import { itemGroups, itemOption } from './options.js';

export class InventoryView extends HTMLElement {
  // inv: from findInventories; model: the save model (for removal checks)
  bind(inv, model) {
    this.inv = inv;
    this.model = model;
    this.render();
  }

  changed() { this.dispatchEvent(new Event('input', { bubbles: true })); this.applyFilter(); this.updateFree(); }

  render() {
    const inv = this.inv;
    this.replaceChildren();
    this.dataset.inv = inv.id;
    this.filter = el('input', { type: 'search', placeholder: 'Filter items…', 'aria-label': 'Filter items' });
    this.category = el('select', { 'aria-label': 'Category' }, option('', 'All categories'), ITEM_CATEGORIES.map(c => option(c)));
    this.onlyChanged = el('input', { type: 'checkbox' });
    this.count = el('span', { class: 'muted small' });
    for (const c of [this.filter, this.category, this.onlyChanged]) c.addEventListener(c === this.filter ? 'input' : 'change', () => this.applyFilter());

    this.tbody = el('tbody', null, inv.slots.filter(s => !s.empty).map(s => this.itemRow(s)));
    this.addRows = el('tbody', { class: 'adds' });
    this.free = el('span', { class: 'muted small' });
    this.adder = picker({ action: true, groups: itemGroups(addableItems()), placeholder: '+ Add an item…', label: 'Add an item' });
    this.adder.addEventListener('pick', e => this.addRow(e.detail.id));

    this.append(
      el('div', { class: 'inv-controls' }, this.filter, this.category,
        el('label', { class: 'small' }, this.onlyChanged, ' changed only'), this.count),
      el('table', { class: 'inv' },
        el('thead', null, el('tr', null, el('th', { text: 'Item' }), el('th', { text: 'Amount / Lv · Q · pieces' }), el('th'))),
        this.tbody, this.addRows),
      el('div', { class: 'inv-add' }, this.adder, this.free,
        help('New items go into free slots. Gear starts at the level and quality you set.')));
    this.applyFilter();
    this.updateFree();
  }

  amountCells(kind, s, attrs) {
    if (isGear(kind) || s?.item.level_off != null) {
      const lv = s ? s.item.level : 1, q = s ? s.item.quality : 0;
      const qmax = itemQualityMax(kind);
      return el('span', { class: 'gear-nums' },
        intInput(lv, anyWidthRange(capped(lv, GAME.itemLevel, LIMITS.itemLevel)),
          { ...attrs, data: { ...attrs.data, field: 'level' }, 'aria-label': 'level', title: 'Item level. The game generates gear up to 15; a higher level scales the stats further (about 25% a level) and still only needs a level-15 unit. The editor stops at 40 to keep the numbers well inside what the game can hold.' }),
        (qmax === 0 && !q) ? el('span', { class: 'muted', text: '—', title: "Legendary items can't be improved" })
          : intInput(q, anyWidthRange(capped(q, [0, qmax], LIMITS.itemQuality)),
              { ...attrs, data: { ...attrs.data, field: 'quality' }, 'aria-label': 'quality', title: 'Quality: 0 = base, 1–3 = stars' }),
        // Gear never stacks, so a number of pieces means that many slots: for a
        // new row how many to add, for an existing one how many more like it.
        el('span', { class: 'muted small', text: s ? '+' : '×' }),
        this.countInput(s ? 0 : 1, s ? 0 : 1, { data: s ? { role: 'inv-more', slot: String(s.index), name: kind } : { role: 'inv-count' },
          'aria-label': s ? 'more pieces' : 'pieces',
          title: s ? 'Add this many more pieces like this one (same level and quality); each takes a free slot' : 'How many pieces to add; each takes a free slot' }));
    }
    const qty = s ? s.qty : 1;
    const range = anyWidthRange([1, LIMITS.quantity[1]]);
    return intInput(qty, range, { ...attrs, data: { ...attrs.data, field: 'qty' }, 'aria-label': 'quantity', title: 'Quantity' });
  }

  countInput(value, min, attrs) {
    const inp = intInput(value, anyWidthRange([min, 99]), attrs);
    inp.addEventListener('input', () => this.updateFree(inp));
    return inp;
  }

  itemRow(s) {
    const kind = s.item.item_kind;
    const o = itemOption(kind);
    const referenced = !!slotRemovalBlocker(this.model, s);
    const rm = checkbox(false, { data: { role: 'inv-remove', slot: String(s.index), name: kind }, disabled: referenced });
    const row = el('tr', { data: { search: `${o.text} ${kind} ${o.hint}`.toLowerCase(), category: itemCategory(kind) } },
      el('td', null, el('span', { class: `item-name ${o.cls}`, text: o.text, title: `${kind} · slot ${s.index + 1}` }),
        o.hint ? el('span', { class: 'item-type', text: o.hint }) : null),
      el('td', null, this.amountCells(kind, s, { data: { role: 'inv-item', slot: String(s.index), name: kind } })),
      el('td', null, el('label', { class: 'x-toggle', title: referenced
        ? "This item is referenced elsewhere in the save, so it can't be removed safely" : 'Remove this item' }, rm, '×')));
    rm.addEventListener('change', () => { row.classList.toggle('removing', rm.checked); this.updateFree(); });
    return row;
  }

  addRow(kind) {
    // Stackables already in this inventory join that stack (no new slot).
    const stack = itemSubclassFor(kind) === 'Item' ? stackFor(this.inv.slots, kind) : null;
    if (!stack && this.freeSlots() <= 0) return;
    const o = itemOption(kind);
    const row = el('tr', { class: 'adding', data: { pending: '1', addKind: kind, search: `${o.text} ${kind}`.toLowerCase(), category: itemCategory(kind) } },
      el('td', null, el('span', { class: `item-name ${o.cls}`, text: o.text, title: kind }),
        stack ? el('span', { class: 'tag new', text: `+ to stack ×${stack.qty}`, title: 'The game keeps one stack per item, so this amount is added to the existing stack' })
              : el('span', { class: 'tag new', text: 'new' })),
      el('td', null, this.amountCells(kind, null, { data: { role: 'inv-new' } })),
      el('td', null, el('button', { type: 'button', class: 'chip-x', text: '×', title: 'Cancel', onclick: () => row._undo() })));
    if (stack) row.dataset.merge = '1';
    row._undo = () => { row.remove(); this.changed(); };
    this.addRows.append(row);
    this.changed();
  }

  freeSlots() {
    const empty = this.inv.slots.filter(s => s.empty).length;
    const removing = this.querySelectorAll('[data-role="inv-remove"]:checked').length;
    // "+N more" on a row that is being removed adds nothing.
    const pieces = sel => [...this.querySelectorAll(sel)].filter(i => !i.closest('tr').querySelector('[data-role="inv-remove"]:checked'))
      .reduce((n, i) => n + (Math.max(0, Math.floor(Number(i.value))) || 0), 0);
    const plain = [...this.addRows.children].filter(r => !r.dataset.merge && !r.querySelector('[data-role="inv-count"]')).length;
    return empty + removing - plain - pieces('[data-role="inv-count"]') - pieces('[data-role="inv-more"]');
  }

  // Pieces can't outnumber the free slots: the excess comes back off the
  // field just typed in, then off the others (last first).
  updateFree(typed) {
    const counts = [...this.querySelectorAll('[data-role="inv-more"], [data-role="inv-count"]')].reverse();
    for (const inp of typed ? [typed, ...counts.filter(i => i !== typed)] : counts) {
      const over = -this.freeSlots();
      if (over <= 0) break;
      const min = inp.dataset.role === 'inv-count' ? 1 : 0, cur = Math.floor(Number(inp.value)) || 0;
      if (cur <= min) continue;
      inp.value = String(Math.max(min, cur - over));
      flash(inp, 'No more free slots — remove an item first');
    }
    const free = this.freeSlots();
    this.free.textContent = `${free} free slot${free === 1 ? '' : 's'}`;
    this.free.classList.toggle('warn-text', free < 0);
    this.adder.querySelector('button').disabled = free <= 0;
    this.adder.title = free <= 0 ? 'No free slots — remove an item first' : '';
  }

  applyFilter() {
    const q = this.filter.value.trim().toLowerCase();
    const cat = this.category.value;
    let shown = 0, total = 0;
    for (const tr of [...this.tbody.rows, ...this.addRows.rows]) {
      total++;
      const vis = (!q || tr.dataset.search.includes(q)) && (!cat || tr.dataset.category === cat)
        && (!this.onlyChanged.checked || tr.dataset.pending || tr.querySelector('.changed, input:checked'));
      tr.hidden = !vis;
      if (vis) shown++;
    }
    this.count.textContent = shown === total ? `${total} items` : `${shown} of ${total} items`;
  }

  collect() {
    const inventory = [], inventoryAdd = [];
    const bySlot = new Map();
    for (const inp of this.querySelectorAll('[data-role="inv-item"]')) {
      const v = changedValue(inp);
      if (v === undefined) continue;
      const key = inp.dataset.slot;
      if (!bySlot.has(key)) bySlot.set(key, { inv: this.inv.id, slot: Number(key), name: inp.dataset.name });
      bySlot.get(key)[inp.dataset.field] = v;
    }
    for (const cb of this.querySelectorAll('[data-role="inv-remove"]:checked')) {
      bySlot.set(cb.dataset.slot, { inv: this.inv.id, slot: Number(cb.dataset.slot), name: cb.dataset.name, remove: true });
    }
    inventory.push(...bySlot.values());
    for (const row of this.addRows.rows) {
      const num = f => { const i = row.querySelector(`[data-field="${f}"]`); return i ? Number(i.value) : undefined; };
      const kind = row.dataset.addKind;
      if (itemSubclassFor(kind) === 'Item') { inventoryAdd.push({ inv: this.inv.id, kind, qty: num('qty') }); continue; }
      const n = Math.max(1, Math.floor(Number(row.querySelector('[data-role="inv-count"]')?.value)) || 1);
      for (let i = 0; i < n; i++) inventoryAdd.push({ inv: this.inv.id, kind, level: num('level'), quality: num('quality') ?? 0 });
    }
    // More pieces like an existing one, at the level and quality now in its row.
    for (const inp of this.querySelectorAll('[data-role="inv-more"]')) {
      const n = Math.floor(Number(inp.value)) || 0, row = inp.closest('tr');
      if (n <= 0 || row.querySelector('[data-role="inv-remove"]')?.checked) continue;
      const num = f => Number(row.querySelector(`[data-role="inv-item"][data-field="${f}"]`)?.value ?? 0);
      for (let i = 0; i < n; i++) inventoryAdd.push({ inv: this.inv.id, kind: inp.dataset.name, level: num('level') || 1, quality: num('quality') });
    }
    return { inventory, inventoryAdd };
  }
}
customElements.define('inventory-view', InventoryView);
