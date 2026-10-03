// One party unit: a collapsible card with every editable field. `collect()`
// returns the unit's edit object for applyEdits, or null when unchanged.

import { el, option } from '../dom.js';
import {
  BASE_STATS, PERSONALITY_VALUES, RECRUITABLE_CLASSES, STARTER_CLASSES, TRAIT_OPTIONS,
  UNIT_FLAG_BITS, UNIT_FLAG_NAMES, UNIT_RANK_NAMES, KNOWN_FLAGS_MASK, itemOptionsForSlot,
} from '../catalog.js';
import { anyWidthRange, inPlaceIntRange, LIMITS } from '../limits.js';
import { varintWidth } from '../codec.js';
import { sumUpgrades } from '../save/unit.js';
import { UNIT_INT_FIELDS } from '../save/unit-edit.js';
import { changedValue, checkbox, field, intInput, trackedSelect } from './fields.js';

const INT_FIELDS = [['level', 'Level'], ['ap', 'Aptitude'], ['xp', 'XP'],
                    ['usedAp', 'Used aptitude'], ['usedUpg', 'Used upgrades']];

export class UnitCard extends HTMLElement {
  // ctx: { removalBlocker: string|null, open: bool }
  bind(comp, ctx) {
    this.comp = comp;
    this.ctx = ctx;
    this.render();
  }

  render() {
    const c = this.comp;
    this.replaceChildren();
    this.dataset.key = c.key;

    const details = el('details', { class: 'unit', open: this.ctx.open });
    const summary = el('summary', null,
      el('span', { class: 'idx', text: `#${c.idx}` }),
      el('span', { class: 'name', text: c.name }),
      el('span', { class: 'kind', text: c.kind || '—' }),
      el('span', { class: 'lvl', text: `Lv ${c.level}` }),
      c.woman ? el('span', { class: 'badge', text: '♀', title: 'female' }) : null,
      c.is_prisoner ? el('span', { class: 'badge prisoner', text: 'prisoner' }) : null,
      el('span', { class: 'badge edits', hidden: true }));
    details.append(summary, el('div', { class: 'unit-body' }, this.renderBody()));
    this.append(details);
  }

  renderBody() {
    const c = this.comp;
    const parts = [];

    // ---- Identity: class, rank, personality
    const known = RECRUITABLE_CLASSES.has(c.kind);
    const classOpts = [
      !known && c.kind ? option(c.kind, `${c.kind} (current, not recruitable)`) : null,
      ...STARTER_CLASSES.map(([group, ids]) => el('optgroup', { label: group }, ids.map(id => option(id)))),
    ];
    const pers = c.personality == null
      ? trackedSelect([option('', '(none)')], '', { disabled: true, title: "This unit has no personality; adding one isn't supported" })
      : trackedSelect(PERSONALITY_VALUES.map(v => option(v, v.replace(/^Pers/, ''))), c.personality, { data: { role: 'personality' } });
    parts.push(el('div', { class: 'grid identity' },
      field('Class', trackedSelect(classOpts, c.kind, { data: { role: 'class' } })),
      field('Rank', trackedSelect(UNIT_RANK_NAMES.map((n, i) => option(String(i), n)), String(c.rank), { data: { role: 'rank' } })),
      field('Personality', pers)));

    // ---- Progression ints
    parts.push(el('div', { class: 'grid ints' }, INT_FIELDS.map(([f, label]) =>
      field(label, intInput(c[f], inPlaceIntRange(c[f], UNIT_INT_FIELDS[f]), { data: { role: 'int', field: f } })))));

    // ---- Base stat bonuses (st.Unit.upgrades)
    if (c.upgrades_lp1_off == null) {
      parts.push(el('p', { class: 'warn', text: 'Stat bonuses could not be located for this unit; stat editing and reset are disabled.' }));
    } else {
      parts.push(el('h3', { text: 'Stat bonuses' }),
        el('div', { class: 'grid stats' }, BASE_STATS.map(([, attr]) =>
          field(attr.replace('CritHitPercent', 'Crit %'),
                intInput(sumUpgrades(c, attr), anyWidthRange(LIMITS.upgradeValue), { data: { role: 'stat', attr } })))));
      const statNames = new Set(BASE_STATS.map(([, a]) => a));
      const extra = c.upgrades.filter(e => !statNames.has(e.a));
      if (extra.length) parts.push(el('p', { class: 'muted small',
        text: 'Other bonuses (kept as is): ' + extra.map(e => `${e.a ?? '·'} ${e.v >= 0 ? '+' : ''}${e.v}${e.base ? '' : '*'}`).join(', ') }));
      if (c.learntSkills?.length) parts.push(el('p', { class: 'muted small', text: `Learnt skills: ${c.learntSkills.join(', ')}` }));
    }

    parts.push(this.renderEquipment());
    if (c.post) parts.push(this.renderProfessions(), this.renderTraits());
    else parts.push(el('p', { class: 'warn', text: 'Traits and professions could not be located for this unit.' }));
    parts.push(this.renderFlags(), this.renderActions());
    return parts;
  }

  renderEquipment() {
    const c = this.comp;
    const equipped = c.slots.filter(s => s.kind === 'new');
    if (!equipped.length) return null;
    const rows = c.slots.map(s => {
      if (s.kind !== 'new') return el('tr', { class: 'empty' },
        el('th', { text: s.slot }), el('td', { colspan: 3, text: s.kind === 'null' ? '(empty)' : `(shared item #${s.uid})` }));
      const opts = itemOptionsForSlot(s.subclass, s.item_kind);
      const kindCell = opts
        ? trackedSelect([...new Set([s.item_kind, ...opts])].map(v => option(v)), s.item_kind,
                        { data: { role: 'equip-kind', slot: s.slot }, 'aria-label': `${s.slot} item` })
        : el('span', { class: 'mono', text: s.item_kind, title: `${s.subclass} — kind not editable` });
      const num = f => s[`${f}_off`] == null ? el('span', { class: 'muted', text: '—' })
        : intInput(s[f], inPlaceIntRange(s[f], f === 'level' ? LIMITS.itemLevel : LIMITS.itemQuality),
                   { data: { role: 'equip', slot: s.slot, field: f }, 'aria-label': `${s.slot} ${f}` });
      return el('tr', null, el('th', { text: s.slot }), el('td', null, kindCell), el('td', null, num('level')), el('td', null, num('quality')));
    });
    const bulk = f => {
      const inp = el('input', { type: 'number', min: 0, step: 1, placeholder: 'all', 'aria-label': `set every ${f}` });
      inp.addEventListener('change', () => {
        const v = Number(inp.value);
        if (inp.value === '' || !Number.isInteger(v)) return;
        for (const t of this.querySelectorAll(`input[data-role="equip"][data-field="${f}"]`)) {
          t.value = String(v);
          t.dispatchEvent(new Event('change', { bubbles: true }));   // clamps per field
        }
        inp.value = '';
      });
      return inp;
    };
    rows.push(el('tr', { class: 'bulk' }, el('th', { text: 'set all' }), el('td'),
      el('td', null, bulk('level')), el('td', null, bulk('quality'))));
    return [el('h3', { text: 'Equipment' }),
      el('table', { class: 'equip' },
        el('thead', null, el('tr', null, el('th'), el('th', { text: 'item' }), el('th', { text: 'level' }), el('th', { text: 'quality' }))),
        el('tbody', null, rows))];
  }

  renderProfessions() {
    const post = this.comp.post;
    const traits = new Map(post.traits.filter(t => t.kind === 'new').map(t => [t.trait_kind, t]));
    const jobs = new Map(post.jobsLevel.map(j => [j.job, j]));
    const names = new Set([...jobs.keys(), ...[...traits].filter(([, t]) => t.level > 0 || t.xp > 0).map(([n]) => n)]);
    if (!names.size) return null;
    return [el('h3', { text: 'Professions' }), el('div', { class: 'grid ints' }, [...names].sort().map(n => {
      const t = traits.get(n), j = jobs.get(n);
      const cur = j?.level ?? t.level;
      const mixed = t && j && varintWidth(t.level) !== varintWidth(j.level);
      const inp = intInput(cur, inPlaceIntRange(cur, LIMITS.jobLevel), { data: { role: 'prof', name: n }, disabled: mixed });
      return field(n, inp);
    }))];
  }

  renderTraits() {
    const post = this.comp.post;
    const list = el('div', { class: 'trait-list' });
    for (const t of post.traits) {
      if (t.kind !== 'new') continue;
      const locked = post.partial || t.hasEmbeddedUnit;
      list.append(this.traitChip(t.trait_kind, 'existing', locked
        ? (t.hasEmbeddedUnit ? 'links to another unit; removing it would corrupt the save' : 'trait list only partly parsed')
        : null));
    }
    const out = [el('h3', { text: 'Traits' }), list];
    if (post.partial) {
      out.push(el('p', { class: 'warn', text: 'This unit has a relationship trait that embeds another unit and could not be fully parsed. Adding or removing traits is disabled; trait levels are still editable.' }));
      return out;
    }
    const present = new Set(post.traits.map(t => t.trait_kind));
    const sel = el('select', { 'aria-label': 'trait to add' },
      option('', 'Add a trait…'),
      TRAIT_OPTIONS.map(([group, names]) => el('optgroup', { label: group },
        names.filter(n => !present.has(n)).map(n => option(n)))));
    sel.addEventListener('change', () => {
      const v = sel.value;
      sel.value = '';
      if (!v || list.querySelector(`[data-name="${CSS.escape(v)}"]`)) return;
      if (list.querySelectorAll('.trait-chip:not(.remove)').length >= LIMITS.traitEntries) return;
      list.append(this.traitChip(v, 'add'));
      sel.querySelector(`option[value="${CSS.escape(v)}"]`)?.setAttribute('hidden', '');
      this.dispatchEvent(new Event('input', { bubbles: true }));
    });
    out.push(el('div', { class: 'trait-add' }, sel));
    return out;
  }

  // mode: 'existing' | 'add' | 'remove'. `lockedReason` hides the toggle.
  traitChip(name, mode, lockedReason = null) {
    const chip = el('span', { class: `trait-chip ${mode}`, data: { name, mode }, title: lockedReason || null });
    chip.append(name);
    if (lockedReason) { chip.classList.add('locked'); return chip; }
    const btn = el('button', { type: 'button', class: 'chip-x', text: '×' });
    const sync = () => {
      const m = chip.dataset.mode;
      chip.className = `trait-chip ${m}`;
      btn.title = m === 'add' ? 'cancel adding' : m === 'remove' ? 'keep this trait' : 'remove this trait';
      btn.setAttribute('aria-label', `${btn.title}: ${name}`);
    };
    btn.addEventListener('click', () => {
      const m = chip.dataset.mode;
      if (m === 'add') {
        chip.remove();
        this.querySelector(`.trait-add option[value="${CSS.escape(name)}"]`)?.removeAttribute('hidden');
      } else {
        chip.dataset.mode = m === 'existing' ? 'remove' : 'existing';
        sync();
      }
      this.dispatchEvent(new Event('input', { bubbles: true }));
    });
    sync();
    chip.append(btn);
    return chip;
  }

  renderFlags() {
    const c = this.comp;
    if (c.flags_off == null) return null;
    return el('details', { class: 'sub' },
      el('summary', null, 'Unit flags ', el('span', { class: 'muted mono', text: `0x${(c.flags >>> 0).toString(16)}` })),
      el('div', { class: 'flags' }, UNIT_FLAG_NAMES.map(name => {
        const bit = UNIT_FLAG_BITS[name];
        return el('label', { class: 'flag' },
          checkbox(!!(c.flags & (1 << bit)), { data: { role: 'flag', bit: String(bit) } }), ` ${name}`);
      })));
  }

  renderActions() {
    const c = this.comp;
    const canReset = c.upgrades_lp1_off != null && c.skills_end_off != null;
    const reset = checkbox(false, { data: { role: 'reset' }, disabled: !canReset });
    reset.addEventListener('change', () => this.classList.toggle('resetting', reset.checked));
    const blocker = this.ctx.removalBlocker;
    const remove = checkbox(false, { data: { role: 'remove' }, disabled: !!blocker });
    remove.addEventListener('change', () => this.classList.toggle('removing', remove.checked));
    return el('div', { class: 'actions' },
      el('label', { class: 'danger-label', title: canReset
          ? 'Like the in-game respec: refund aptitude, clear stat bonuses and learnt skills, and revert to the base class (or unequip everything if you also pick a new class)'
          : 'Stat bonuses not located — reset unavailable' },
        reset, ' Reset build'),
      el('label', { class: 'danger-label', title: blocker ? `Can't remove: ${blocker}` : 'Remove this unit from the party roster' },
        remove, ' Remove from party'),
      blocker ? el('span', { class: 'muted small', text: `(removal unavailable: ${blocker})` }) : null);
  }

  collect() {
    const c = this.comp;
    const q = role => [...this.querySelectorAll(`[data-role="${role}"]`)];
    const n = c.key.slice(c.key.lastIndexOf('#') + 1);
    const out = { key: c.key, name: c.name, label: n === '1' ? c.name : `${c.name} (${n})` };
    let any = false;
    const set = (k, v) => { out[k] = v; any = true; };

    const cls = changedValue(q('class')[0]); if (cls) set('class', cls);
    const rank = changedValue(q('rank')[0]); if (rank !== undefined) set('rank', Number(rank));
    const pers = q('personality')[0]; const pv = pers && changedValue(pers); if (pv) set('personality', pv);

    const gather = (role, keyOf) => {
      const m = {};
      for (const inp of q(role)) { const v = changedValue(inp); if (v !== undefined) m[keyOf(inp)] = v; }
      return Object.keys(m).length ? m : null;
    };
    const ints = gather('int', i => i.dataset.field); if (ints) set('ints', ints);
    const stats = gather('stat', i => i.dataset.attr); if (stats) set('stats', stats);
    const profs = gather('prof', i => i.dataset.name); if (profs) set('professions', profs);
    const kinds = gather('equip-kind', i => i.dataset.slot); if (kinds) set('equipKinds', kinds);
    const equip = q('equip').map(i => ({ slot: i.dataset.slot, field: i.dataset.field, val: changedValue(i) }))
                            .filter(e => e.val !== undefined);
    if (equip.length) set('equip', equip);

    const chips = mode => [...this.querySelectorAll(`.trait-chip[data-mode="${mode}"]`)].map(x => x.dataset.name);
    if (chips('add').length) set('traitAdd', chips('add'));
    if (chips('remove').length) set('traitRemove', chips('remove'));

    const flagBoxes = q('flag');
    if (flagBoxes.length) {
      // Bits the editor doesn't know about are carried over untouched.
      let mask = c.flags & ~KNOWN_FLAGS_MASK;
      for (const cb of flagBoxes) if (cb.checked) mask |= 1 << Number(cb.dataset.bit);
      if ((mask >>> 0) !== (c.flags >>> 0)) set('flags', mask);
    }
    if (q('reset')[0]?.checked) set('resetBuild', true);
    if (q('remove')[0]?.checked) set('remove', true);
    return any ? out : null;
  }
}
customElements.define('unit-card', UnitCard);
