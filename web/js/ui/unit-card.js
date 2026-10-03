// One party unit: a collapsible card with every editable field. `collect()`
// returns the unit's edit object for applyEdits, or null when unchanged.

import { el, option } from '../dom.js';
import {
  ALL_TREE_SKILLS, BASE_STATS, KNOWN_FLAGS_MASK, OTHER_CLASSES, PERSONALITY_VALUES,
  RECRUITABLE_CLASSES, STARTER_CLASSES, TRAIT_OPTIONS, UNIT_FLAG_BITS, UNIT_FLAG_NAMES,
  UNIT_RANK_NAMES, className, classTree, isPassiveSkill, itemName, itemOptionsFor,
  personalityName, skillName, traitName,
} from '../catalog.js';
import { anyWidthRange, inPlaceIntRange, LIMITS } from '../limits.js';
import { varintWidth } from '../codec.js';
import { sumUpgrades } from '../save/unit.js';
import { UNIT_INT_FIELDS } from '../save/unit-edit.js';
import { chipEditor, pendingChips } from './chips.js';
import { changedValue, checkbox, field, intInput, trackedSelect } from './fields.js';

const INT_FIELDS = [['level', 'Level'], ['ap', 'Aptitude'], ['xp', 'XP'],
                    ['usedAp', 'Used aptitude'], ['usedUpg', 'Used upgrades']];
const labelWithId = (name, id) => name === id ? id : `${name} (${id})`;

export class UnitCard extends HTMLElement {
  // ctx: { removalBlocker: string|null, open: bool }
  bind(comp, ctx) {
    this.comp = comp;
    this.ctx = ctx;
    this.render();
  }

  changed() { this.dispatchEvent(new Event('input', { bubbles: true })); }

  render() {
    const c = this.comp;
    this.replaceChildren();
    this.dataset.key = c.key;
    const details = el('details', { class: 'unit', open: this.ctx.open });
    const summary = el('summary', null,
      el('span', { class: 'idx', text: `#${c.idx}` }),
      el('span', { class: 'name', text: c.name }),
      el('span', { class: 'kind', text: c.kind ? className(c.kind) : '—', title: c.kind }),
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
    const classOpts = [
      c.kind && !RECRUITABLE_CLASSES.has(c.kind) && !OTHER_CLASSES.includes(c.kind)
        ? option(c.kind, `${c.kind} (current)`) : null,
      ...STARTER_CLASSES.map(([group, ids]) => el('optgroup', { label: group },
        ids.map(id => option(id, labelWithId(className(id), id))))),
      el('optgroup', { label: 'Other classes (enemy, faction, story)' },
        OTHER_CLASSES.map(id => option(id, labelWithId(className(id), id)))),
    ];
    const pers = c.personality == null
      ? trackedSelect([option('', '(none)')], '', { disabled: true, title: "This unit has no personality; adding one isn't supported" })
      : trackedSelect(PERSONALITY_VALUES.map(v => option(v, personalityName(v))), c.personality, { data: { role: 'personality' } });
    const classSel = trackedSelect(classOpts, c.kind, { data: { role: 'class' } });
    const classNote = el('span', { class: 'hint', hidden: true,
      text: 'Not a recruitable class: the game may not support it on party members. Test the save.' });
    classSel.addEventListener('change', () => {
      classNote.hidden = RECRUITABLE_CLASSES.has(classSel.value) || classSel.value === classSel.dataset.orig;
    });
    parts.push(el('div', { class: 'grid identity' },
      el('label', { class: 'field' }, el('span', { class: 'field-label', text: 'Class' }), classSel, classNote),
      field('Rank', trackedSelect(UNIT_RANK_NAMES.map((n, i) => option(String(i), n)), String(c.rank), { data: { role: 'rank' } })),
      field('Personality', pers)));

    // ---- Progression ints
    parts.push(el('div', { class: 'grid ints' }, INT_FIELDS.map(([f, label]) =>
      field(label, intInput(c[f], inPlaceIntRange(c[f], UNIT_INT_FIELDS[f]), { data: { role: 'int', field: f } })))));

    // ---- Stat bonuses (st.Unit.upgrades) and learnt skills
    if (c.upgrades_lp1_off == null) {
      parts.push(el('p', { class: 'warn', text: 'Stat bonuses and skills could not be located for this unit; editing them and reset are disabled.' }));
    } else {
      parts.push(el('h3', { text: 'Stat bonuses' }),
        el('div', { class: 'grid stats' }, BASE_STATS.map(([, attr]) =>
          field(attr.replace('CritHitPercent', 'Crit %'),
                intInput(sumUpgrades(c, attr), anyWidthRange(LIMITS.upgradeValue), { data: { role: 'stat', attr } })))));
      const statNames = new Set(BASE_STATS.map(([, a]) => a));
      const extra = c.upgrades.filter(e => !statNames.has(e.a));
      if (extra.length) parts.push(el('p', { class: 'muted small',
        text: 'Other bonuses (kept as is): ' + extra.map(e => `${e.a ?? '·'} ${e.v >= 0 ? '+' : ''}${e.v}${e.base ? '' : '*'}`).join(', ') }));
      parts.push(this.renderSkills());
    }

    parts.push(this.renderEquipment());
    if (c.post) parts.push(this.renderProfessions(), this.renderTraits());
    else parts.push(el('p', { class: 'warn', text: 'Traits and professions could not be located for this unit.' }));
    parts.push(this.renderFlags(), this.renderActions());
    return parts;
  }

  renderSkills() {
    const c = this.comp;
    const tree = classTree(c.kind);
    const skillLabel = id => `${skillName(id)}${isPassiveSkill(id) ? ' (passive)' : ''}`;
    const groups = [
      tree.length ? [`${className(c.kind)} tree`, tree.map(([id]) => id)] : null,
      ['All active skills', ALL_TREE_SKILLS.filter(id => !isPassiveSkill(id))],
      ['All passive skills', ALL_TREE_SKILLS.filter(isPassiveSkill)],
    ].filter(Boolean);
    return [
      el('h3', { text: 'Learnt skills' }),
      chipEditor({
        items: c.learntSkills.map(id => ({ id })), groups, label: skillLabel, role: 'skill',
        max: LIMITS.skillEntries, placeholder: 'Learn a skill…', onChange: () => this.changed(),
      }),
      el('p', { class: 'muted small', text: 'Skills picked on level-up. Skills from another class tree are written as-is; check them in-game.' }),
    ];
  }

  renderEquipment() {
    const c = this.comp;
    if (!c.slots.some(s => s.kind === 'new')) return null;
    const rows = c.slots.map(s => {
      if (s.kind !== 'new') return el('tr', { class: 'empty' },
        el('th', { text: s.slot }), el('td', { colspan: 3, text: s.kind === 'null' ? '(empty)' : `(shared item #${s.uid})` }));
      const groups = itemOptionsFor(s.item_kind);
      const known = groups?.some(([, ids]) => ids.includes(s.item_kind));
      const kindCell = groups
        ? trackedSelect([
            known ? null : option(s.item_kind, labelWithId(itemName(s.item_kind), s.item_kind)),
            ...groups.map(([type, ids]) => el('optgroup', { label: type },
              ids.map(id => option(id, labelWithId(itemName(id), id))))),
          ], s.item_kind, { data: { role: 'equip-kind', slot: s.slot }, 'aria-label': `${s.slot} item` })
        : el('span', { class: 'mono', text: labelWithId(itemName(s.item_kind), s.item_kind), title: `${s.subclass} — kind not editable` });
      const num = f => s[`${f}_off`] == null ? el('span', { class: 'muted', text: '—' })
        : intInput(s[f], inPlaceIntRange(s[f], f === 'level' ? LIMITS.itemLevel : LIMITS.itemQuality),
                   { data: { role: 'equip', slot: s.slot, field: f }, 'aria-label': `${s.slot} ${f}`, placeholder: f });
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
      return field(traitName(n), intInput(cur, inPlaceIntRange(cur, LIMITS.jobLevel),
        { data: { role: 'prof', name: n }, disabled: mixed, title: n }));
    }))];
  }

  renderTraits() {
    const post = this.comp.post;
    const items = post.traits.filter(t => t.kind === 'new').map(t => ({
      id: t.trait_kind,
      locked: t.hasEmbeddedUnit ? 'Links to another unit; removing it would corrupt the save' : null,
    }));
    const hidden = post.partial ? post.declaredTraits - post.traits.length : 0;
    return [
      el('h3', { text: 'Traits' }),
      chipEditor({
        items, groups: TRAIT_OPTIONS, label: traitName, role: 'trait',
        max: LIMITS.traitEntries - hidden, placeholder: 'Add a trait…', onChange: () => this.changed(),
      }),
      hidden > 0 ? el('p', { class: 'muted small', text: `+${hidden} more trait${hidden === 1 ? '' : 's'} stored after the linked unit `
        + "can't be read, so they aren't shown. They're kept as they are; adding and removing the traits above is safe." }) : null,
    ];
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

    for (const [role, addKey, removeKey] of [['trait', 'traitAdd', 'traitRemove'], ['skill', 'skillAdd', 'skillRemove']]) {
      const add = pendingChips(this, role, 'add'), rm = pendingChips(this, role, 'remove');
      if (add.length) set(addKey, add);
      if (rm.length) set(removeKey, rm);
    }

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
