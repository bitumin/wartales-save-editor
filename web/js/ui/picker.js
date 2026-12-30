// Searchable dropdown. A button shows the current choice; opening it gives a
// filter box and a grouped, keyboard-navigable list.
//
//   picker({ groups: [[label, [{ id, text, hint?, cls?, detail? }]]], value?, placeholder,
//            action?: true, exclude?: () => Set of ids to leave out, data?, 'aria-label'? })
//
// In value mode the element has `.value` / `dataset.orig` like a form control
// and fires `change`. In action mode (`action: true`) it resets after each
// pick and fires `pick` with `detail.id`. An option's `detail()` returns
// lines describing it: shown under the list for the highlighted option, and
// as the button's tooltip for the chosen one.

import { el } from '../dom.js';

const MAX_SHOWN = 250;

export class ItemPicker extends HTMLElement {
  setup({ groups, value = '', placeholder = 'Choose…', action = false, exclude = null, label }) {
    this.groups = groups;
    this.action = action;
    this.exclude = exclude;
    this.placeholder = placeholder;
    this.byId = new Map(groups.flatMap(([, items]) => items.map(i => [i.id, i])));
    this._value = value;
    this.button = el('button', { type: 'button', class: 'picker-btn', 'aria-haspopup': 'listbox',
      'aria-label': label || placeholder, onclick: () => this.toggle() });
    this.append(this.button);
    this.renderButton();
    return this;
  }

  // Swap the option list; the current value keeps its label even if it's no
  // longer listed.
  setGroups(groups) {
    const cur = this.byId.get(this._value);
    this.groups = groups;
    this.byId = new Map(groups.flatMap(([, items]) => items.map(i => [i.id, i])));
    if (cur && !this.byId.has(cur.id)) this.byId.set(cur.id, cur);
    if (this.panel) this.renderList();
    this.renderButton();
  }

  get value() { return this._value; }
  set value(v) { this._value = v; this.renderButton(); }

  renderButton() {
    const it = this.byId.get(this._value);
    this.button.replaceChildren(...[
      el('span', { class: `picker-text ${it?.cls || ''}`, text: it ? it.text : this._value || this.placeholder }),
      it?.hint ? el('span', { class: 'picker-hint', text: it.hint }) : null,
      el('span', { class: 'picker-caret', 'aria-hidden': 'true' }),
    ].filter(Boolean));
    this.button.classList.toggle('placeholder', !this._value || this.action);
    this.button.title = (!this.action && it?.detail?.()?.join('\n')) || '';
  }

  toggle() { this.panel ? this.close() : this.open(); }

  open() {
    this.search = el('input', { type: 'search', class: 'picker-search', placeholder: 'Type to filter…',
      'aria-label': 'filter', autocomplete: 'off' });
    this.list = el('div', { class: 'picker-list', role: 'listbox' });
    this.detail = el('div', { class: 'picker-detail', hidden: true });
    this.panel = el('div', { class: 'picker-panel' }, this.search, this.list, this.detail);
    this.append(this.panel);
    this.search.addEventListener('input', () => this.renderList());
    this.search.addEventListener('keydown', e => this.onKey(e));
    this.outside = e => { if (!this.contains(e.target)) this.close(); };
    document.addEventListener('pointerdown', this.outside, true);
    this.renderList();
    // Open upwards when there's no room below, and share the room between the
    // list and the description. The description sits at the panel's free end,
    // so the list stays put while its length changes.
    const r = this.button.getBoundingClientRect(), described = this.groups.some(([, items]) => items.some(i => i.detail));
    const below = window.innerHeight - r.bottom - 60, above = r.top - 120;
    const up = below < (described ? 480 : 280) && above > below, room = Math.max(up ? above : below, 280);
    this.panel.classList.toggle('up', up);
    if (described) {
      const list = Math.max(130, Math.min(300, room - 250));
      this.panel.style.setProperty('--list-max', `${list}px`);
      this.panel.style.setProperty('--detail-max', `${Math.min(400, room - list)}px`);
    }
    this.search.focus();
  }

  close() {
    document.removeEventListener('pointerdown', this.outside, true);
    this.panel?.remove();
    this.panel = null;
    this.button.focus();
  }

  renderList() {
    const terms = this.search.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const out = this.exclude?.() || new Set();              // read on every open, so it's always current
    const match = it => {
      if (out.has(it.id)) return false;
      const hay = `${it.text} ${it.id} ${it.hint || ''}`.toLowerCase();
      return terms.every(t => hay.includes(t));
    };
    this.list.replaceChildren();
    this.options = [];
    let shown = 0, total = 0;
    for (const [label, items] of this.groups) {
      const hits = items.filter(match);
      total += hits.length;
      if (!hits.length || shown >= MAX_SHOWN) continue;
      this.list.append(el('div', { class: 'picker-group', text: label }));
      for (const it of hits.slice(0, MAX_SHOWN - shown)) {
        const opt = el('div', { class: `picker-opt ${it.cls || ''}`, role: 'option', data: { id: it.id },
          'aria-selected': String(it.id === this._value) },
          el('span', { text: it.text }), it.hint ? el('span', { class: 'picker-hint', text: it.hint }) : null);
        opt.addEventListener('pointerdown', e => { e.preventDefault(); this.pick(it.id); });
        opt.addEventListener('pointerenter', () => this.showDetail(it));
        opt._item = it;
        this.list.append(opt);
        this.options.push(opt);
        shown++;
      }
    }
    if (!total) this.list.append(el('div', { class: 'picker-empty', text: terms.length ? 'No matches' : 'Nothing left to add' }));
    else if (total > shown) this.list.append(el('div', { class: 'picker-empty', text: `${total - shown} more — keep typing to narrow down` }));
    const cur = this.options.findIndex(o => o.dataset.id === this._value);
    this.highlight(cur >= 0 ? cur : 0);
  }

  highlight(i) {
    this.active = Math.max(0, Math.min(i, this.options.length - 1));
    this.options.forEach((o, j) => o.classList.toggle('active', j === this.active));
    this.options[this.active]?.scrollIntoView({ block: 'nearest' });
    this.showDetail(this.options[this.active]?._item);
  }

  showDetail(it) {
    const lines = it?.detail?.();
    this.detail.hidden = !lines?.length;
    this.detail.replaceChildren(...(lines || []).map((t, i) => el('div', { class: !i ? 'picker-detail-title' : /^ /.test(t) ? 'picker-detail-sub' : /^(Skill|Passive|Effect)\b/.test(t) ? 'picker-detail-skill' : '', text: t.trim() })));
  }

  onKey(e) {
    if (e.key === 'ArrowDown') { e.preventDefault(); this.highlight(this.active + 1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); this.highlight(this.active - 1); }
    else if (e.key === 'PageDown') { e.preventDefault(); this.highlight(this.active + 10); }
    else if (e.key === 'PageUp') { e.preventDefault(); this.highlight(this.active - 10); }
    else if (e.key === 'Enter') { e.preventDefault(); const o = this.options[this.active]; if (o) this.pick(o.dataset.id); }
    else if (e.key === 'Escape') { e.preventDefault(); this.close(); }
  }

  pick(id) {
    this.close();
    if (this.action) {
      this.dispatchEvent(new CustomEvent('pick', { detail: { id }, bubbles: true }));
      return;
    }
    if (id === this._value) return;
    this.value = id;
    this.dispatchEvent(new Event('change', { bubbles: true }));
  }
}
customElements.define('item-picker', ItemPicker);

// Build a picker element. `data` goes on the element (data-role, data-orig…).
export function picker(opts) {
  const p = document.createElement('item-picker');
  if (opts.data) Object.assign(p.dataset, opts.data);
  if (!opts.action) p.dataset.orig = opts.value ?? '';
  return p.setup(opts);
}
