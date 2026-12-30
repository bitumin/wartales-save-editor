// One party unit: a collapsible card with every editable field. `collect()`
// returns the unit's edit object for applyEdits, or null when unchanged.

import { el, option, select } from '../dom.js';
import {
  ALL_TREE_SKILLS, BASE_STATS, FACTION_PASSIVE_GROUPS, PROFESSION_LIST, PROFESSION_TRAITS, KNOWN_FLAGS_MASK, PERSONALITY_VALUES, RECRUITABLE_CLASSES, TITLES, titleText,
  TRAIT_OPTIONS, HORSEMAN_TREE, WEREWOLF_INJECTIONS, UPGRADABLE_SKILLS, UNIT_FLAG_BITS, UNIT_FLAG_NAMES, UNIT_RANK_NAMES, LEGACY_RANK_COUNT, isAnimalClass, isMountClass, traitLevels, classBaseStat, className, classTree,
  isPassiveSkill, isTwoHanded, itemFixedLevel, itemName, itemOptionsFor, itemSubclassFor, itemsForSlot, personalityName,
  skillName, traitHasTarget, traitName, traitTargetFits,
} from '../catalog.js';
import { anyWidthRange, capped, GAME, ITEM_QUALITIES, LIMITS } from '../limits.js';
import { varintWidth } from '../codec.js';
import { sumUpgrades } from '../save/unit.js';
import { UNIT_INT_FIELDS, slotBlocked, subclassRemovalBlocker, traitRemovalBlocker } from '../save/unit-edit.js';
import { chipEditor, pendingChips } from './chips.js';
import { changedValue, checkbox, field, heading, help, intInput, qualityLabel, qualitySelect, trackedSelect } from './fields.js';
import { picker } from './picker.js';
import { SLOT_LABELS, classGroups, itemGroups, itemOption } from './options.js';

const INT_FIELDS = [['level', 'Level'], ['xp', 'XP'], ['ap', 'Aptitude'],
                    ['usedAp', 'Used aptitude'], ['usedUpg', 'Used upgrades']];
const GAME_CAP = { level: GAME.unitLevel };
const STAT_SHORT = { Strength: 'STR', Dexterity: 'DEX', Constitution: 'CON', Willpower: 'WIL', Movement: 'MOV', CritHitPercent: 'CRIT %' };

export class UnitCard extends HTMLElement {
  // ctx: { removalBlocker: string|null, open: bool, model }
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
      el('span', { class: 'name', text: c.name }),
      c.title ? el('span', { class: 'title-text', text: titleText(c.title, c.woman), title: `Title (${c.title})` }) : null,
      el('span', { class: 'kind', text: c.kind ? className(c.kind) : '—', title: c.kind }),
      el('span', { class: 'lvl', text: `Lv ${c.level}` }),
      c.woman ? el('span', { class: 'tag', text: '♀', title: 'female' }) : null,
      c.is_prisoner ? el('span', { class: 'tag prisoner', text: 'prisoner' }) : null,
      c.mount ? el('span', { class: 'tag', text: `rides ${c.mount.name}`, title: 'Mounted on this horse' }) : null,
      c.rider ? el('span', { class: 'tag', text: `ridden by ${c.rider.name}`, title: 'The horseman riding this horse; change it on the rider\'s card' }) : null,
      c.where === 'camp' ? el('span', { class: 'tag', text: 'in camp', title: 'Lives in the camp, not on the roster' }) : null,
      c.where === 'tavern' ? el('span', { class: 'tag', text: 'tavern', title: 'Works in the tavern' }) : null,
      el('span', { class: 'badge edits', hidden: true }));
    details.append(summary, el('div', { class: 'unit-body' },
      el('div', { class: 'unit-col' }, this.renderIdentity(), this.renderProgress(), this.renderSubclasses(), this.renderStats(), this.renderSkills()),
      el('div', { class: 'unit-col' }, this.renderEquipment(), this.renderProfessions(), this.renderTraits()),
      el('div', { class: 'unit-foot' }, this.renderFlags(), this.renderActions())));
    this.append(details);
    this.watchStatTotals();
    this.querySelector('[data-role="class"]')?.addEventListener('change', () => this.refreshSlotPickers());
    // What the off-hand takes depends on the weapons held, so any change in
    // the weapon rows refreshes the other slots' choices.
    const onWeapon = e => { if (e.target.closest?.('tr[data-slot="weapon"], tr[data-slot="secondaryWeapon"]')) this.refreshSlotPickers(); };
    for (const type of ['change', 'pick']) this.querySelector('table.equip')?.addEventListener(type, onWeapon);
  }

  // `title` is the heading text, or [text, help] to put a (?) beside it.
  section(title, ...body) {
    const [text, helpText] = [].concat(title);
    return el('section', { class: 'unit-sec' }, heading('h3', text, helpText), body);
  }

  renderIdentity() {
    const c = this.comp;
    const cls = picker({ groups: classGroups(c.kind), value: c.kind, placeholder: 'Class', label: 'Class', data: { role: 'class' } });
    const note = el('p', { class: 'hint warn-text', hidden: true,
      text: "Not a recruitable class; the game may not support it on party members. Test the save." });
    cls.addEventListener('change', () => { note.hidden = RECRUITABLE_CLASSES.has(cls.value) || cls.value === cls.dataset.orig; });
    const pers = trackedSelect([
      c.personality ? null : option('', '(none)'),
      ...PERSONALITY_VALUES.map(v => option(v, personalityName(v))),
    ], c.personality || '', { data: { role: 'personality' } });
    const title = trackedSelect([
      option('', '(no title)'),
      ...TITLES.map(t => option(t.id, `${c.woman ? t.titleWoman : t.title}`)),
      c.title && !TITLES.some(t => t.id === c.title) ? option(c.title, c.title) : null,
    ], c.title || '', { data: { role: 'title' } });
    title.title = 'Personal title. In-game it is earned through a counter, e.g. "the Pigs Bane" for 10 boars killed in one battle.';
    return el('div', { class: 'grid g4 identity' },
      el('label', { class: 'field span2' }, el('span', { class: 'field-label', text: 'Class' }), cls, note),
      // 'null' (no rank value at all) is offered only to a unit that already has
      // it: the game gives every unit 'None' or higher.
      field('Rank', trackedSelect(UNIT_RANK_NAMES.slice(0, c.rank_isString ? undefined : LEGACY_RANK_COUNT).map((n, i) => i || c.rank === 0 ? option(String(i), n) : null), String(c.rank), { data: { role: 'rank' } })),
      c.personality_off == null ? null : field('Personality', pers),
      el('label', { class: 'field span2' }, el('span', { class: 'field-label', text: 'Title' }), title));
  }

  // Subclasses held next to the base class (1.0.49836+): lycanthrope form and
  // horseman. Animals can have neither.
  renderSubclasses() {
    const c = this.comp;
    if (!c.sub || isAnimalClass(c.kind)) return null;
    const w = c.sub.werewolf, h = c.sub.horseman;
    const forms = ['Werewolf', 'WerewolfBear'];
    const wolf = trackedSelect([
      option('', 'No'),
      ...forms.map(k => option(k, className(k))),
      w.kind && !forms.includes(w.kind) ? option(w.kind, className(w.kind)) : null,
    ], w.kind || '', { data: { role: 'werewolf' } });
    const wolfBlock = subclassRemovalBlocker(c, 'werewolf');
    wolf.disabled = w.kind ? false : !w.canAdd;
    if (wolfBlock) wolf.querySelector('option[value=""]').disabled = true;
    wolf.title = !w.kind && !w.canAdd ? 'This save holds no lycanthrope yet, so the editor has nothing to model the data on.'
      : 'Lycanthrope form the unit can turn into. Sets the class data, the gene status (Gamma: Lycanthrope, Beta: Hypertrophied) and the Werewolf trait together.'
        + (wolfBlock ? ` Can't be removed: ${wolfBlock}.` : '');
    // Injections as tick boxes: the game's own injecting swaps one for
    // another, the save can hold several (each is a status granting its skill).
    const boxes = WEREWOLF_INJECTIONS.map(([id, name]) => {
      const box = checkbox(c.injections.includes(id), { data: { role: 'injection', id } });
      return el('label', { class: 'check small', title: `${name} (${id}) — grants the skill of the same name` }, box, ` ${name}`);
    });
    const inject = el('div', { class: 'injections' }, boxes);
    const syncInject = () => { for (const b of inject.querySelectorAll('input')) { b.disabled = !wolf.value; if (!wolf.value) b.checked = false; } };
    syncInject();
    wolf.addEventListener('change', () => { syncInject(); this.refreshSlotPickers(); });
    // Plague-ridden: the class data alone is dormant; the madness status makes it the active class.
    const pl = c.sub.plagued, plState = !pl?.obj ? '' : c.statuses.some(s => s.kind === 'Plagued_Madness') ? 'mad' : 'dormant';
    const plague = pl && pl.off != null ? trackedSelect([
      option('', 'No'), option('dormant', `${className('Plagueridden')} (dormant)`), option('mad', `${className('Plagueridden')} (in madness)`),
    ], plState, { data: { role: 'plagued' } }) : null;
    if (plague) {
      plague.title = 'Plague-ridden class. Dormant: the unit keeps its normal class. In madness: the plague-ridden class takes over (the game also takes the unit\'s weapons off; the editor leaves them).';
      const syncPlague = () => { plague.disabled = !!wolf.value || (!pl.obj && !pl.canAdd); if (wolf.value && !pl.obj) plague.value = ''; };
      syncPlague();
      wolf.addEventListener('change', syncPlague);
    }
    const horseBlock = subclassRemovalBlocker(c, 'horseman');
    const horse = trackedSelect([
      option('', 'No'),
      option('1', h.kind ? className(h.kind) : className('Horseman')),
    ], h.obj ? '1' : '', { data: { role: 'horseman' } });
    horse.disabled = h.obj ? !!horseBlock : !h.canAdd;
    horse.title = h.obj
      ? (horseBlock ? `Can't be removed: ${horseBlock}.` : `${h.kind} — removing it drops the class and its progress and leaves the horse in the party; a mounted weapon stays in its slot until you unequip it.`)
      : h.canAdd ? 'Adds the Horseman class as the riding manual does: no skill unlocked yet. Pick a horse below; the mounted weapon slot then takes lances.'
        : 'This save holds no horseman yet, so the editor has nothing to model the data on.';
    // Horseman tree as pills: a pill is an unlocked skill (as if its goal had
    // been completed), ★ marks it upgraded. Which skill is in use per tier is
    // kept; a tier without one gets its first unlocked skill.
    const tierOf = Object.fromEntries(HORSEMAN_TREE.flatMap(([row, skills]) => skills.map(([id]) => [id, row])));
    const pathOf = Object.fromEntries(HORSEMAN_TREE.flatMap(([, skills]) => skills.map(([id, , path]) => [id, path])));
    const DLC_PATHS = ['DarkKnight', 'InsaneNoble'];           // need Knights of Fardensa; the rest ship with the free update
    const upgradable = new Set(HORSEMAN_TREE.flatMap(([, skills]) => skills.filter(([, up]) => up).map(([id]) => id)));
    const tree = el('div', { class: 'horse-tree' }, chipEditor({
      items: (h.unlocked || []).map(id => ({ id })),
      // one picker group per specialisation path (a column of the tree), then the final skill
      groups: [...new Set(HORSEMAN_TREE.flatMap(([, skills]) => skills.map(([, , path]) => path)))].map(path =>
        [path ? `${className(path)}${DLC_PATHS.includes(path) ? ' (DLC)' : ''}` : 'Final skill', HORSEMAN_TREE.flatMap(([, skills]) => skills.filter(([, , p]) => p === path).map(([id]) => id))]),
      label: id => skillName(id),
      hint: id => [tierOf[id] ? `Tier ${tierOf[id]}` : '', (h.active || []).includes(id) ? 'in use' : ''].filter(Boolean).join(' · '),
      title: id => [pathOf[id] ? `${className(pathOf[id])} path` : 'Final skill', `tier ${tierOf[id]}`, (h.active || []).includes(id) ? 'in use' : ''].filter(Boolean).join(' · '),
      role: 'horse-skill', placeholder: 'Unlock a horseman skill…', onChange: () => this.changed(),
      star: { on: id => (c.skillLevels[id] ?? 1) >= 2, allowed: id => upgradable.has(id), title: 'Upgraded (the skill\'s second goal)' },
    }));
    // The goal in progress, as a pill of its own: × cancels it.
    let goal = null;
    if (h.goal_uid) {
      const x = el('button', { type: 'button', class: 'chip-x', text: '×' });
      goal = el('span', { class: 'chip goal', data: { mode: 'existing', role: 'horse-goal' }, title: `Goal in progress${h.target ? `: ${skillName(h.target)} (${h.target})` : ''}` },
        `◎ ${h.target ? skillName(h.target) : 'goal'}`, x);
      const sync = () => { const rm = goal.dataset.mode === 'remove'; goal.classList.toggle('remove', rm); x.title = rm ? 'Keep the goal' : 'Cancel the goal'; x.setAttribute('aria-label', x.title); };
      x.addEventListener('click', () => { goal.dataset.mode = goal.dataset.mode === 'remove' ? 'existing' : 'remove'; sync(); this.changed(); });
      sync();
      tree.querySelector('.chips').append(goal);
    }
    // Mount: any horse of the party; one already ridden changes rider.
    const horses = (this.ctx.party || []).filter(u => isMountClass(u.kind));
    const mount = trackedSelect([
      option('', horses.length ? 'On foot' : 'On foot (no horse in the party)'),
      ...horses.map(u => option(String(u.uid), `${u.name} · ${className(u.kind)}${u.rider && u.rider.uid !== c.uid ? ` — ridden by ${u.rider.name}` : ''}`)),
    ], c.mount ? String(c.mount.uid) : '', { data: { role: 'mount' } });
    mount.title = 'The horse this unit rides. Picking a horse someone else rides makes that rider dismount, as in the game.';
    const showTree = () => { tree.hidden = !horse.value; mount.hidden = !horse.value; };
    showTree();
    horse.addEventListener('change', () => { showTree(); this.refreshSlotPickers(); });
    // The three selectors side by side, each under its label; whatever belongs
    // to one of them (the injection, the horseman pills) sits below.
    const col = (name, helpText, ctrl, extra) => el('div', { class: 'field subclass' },
      el('span', { class: 'field-label subclass-name' }, name, help(helpText)), ctrl, extra);
    return this.section('Subclasses',
      el('div', { class: 'grid g3 subclasses' },
        col('Lycanthrope', 'The form the unit can turn into, set together with its gene and the Werewolf trait. Each injection grants the skill of the same name. In-game a new injection replaces the old one; the editor lets you tick several, which the game itself never produces — test the save.', wolf, inject),
        plague ? col('Plagued', 'Dormant: the unit keeps its normal class. In madness: the plague-ridden class takes over. In-game that also takes the unit\'s weapons off; the editor leaves them. Not available to lycanthropes.', plague) : null,
        col('Horseman', 'Each pill is an unlocked skill, grouped by path in the list. ★ marks it upgraded; ◎ is the goal in progress, and removing that pill cancels the goal. The second list is the horse the unit rides. Switching Horseman off drops the class and its progress.', horse, mount)),
      tree);
  }

  renderProgress() {
    const c = this.comp;
    return el('div', { class: 'grid g5' }, INT_FIELDS.map(([f, label]) => {
      const parser = UNIT_INT_FIELDS[f];
      const r = anyWidthRange(GAME_CAP[f] ? capped(c[f], GAME_CAP[f], parser) : parser);
      return field(label, intInput(c[f], r, { data: { role: 'int', field: f } }));
    }));
  }

  renderStats() {
    const c = this.comp;
    if (c.upgrades_lp1_off == null)
      return el('p', { class: 'warn', text: 'Stat bonuses and skills could not be located; editing them and reset are disabled.' });
    const statNames = new Set(BASE_STATS.map(([, a]) => a));
    const extra = c.upgrades.filter(e => !statNames.has(e.a));
    return this.section(['Stats', 'Total = class base at the unit\'s level + bonus (the editable part). Traits, skills and equipment add more in-game.'],
      el('div', { class: 'grid g6' }, BASE_STATS.map(([, attr]) =>
        el('label', { class: 'field stat' },
          el('span', { class: 'field-label' }, STAT_SHORT[attr], el('span', { class: 'stat-total', data: { total: attr } })),
          intInput(sumUpgrades(c, attr), anyWidthRange(LIMITS.upgradeValue),
            { data: { role: 'stat', attr }, title: `${attr} bonus from level-ups (editable)` }),
          el('span', { class: 'hint stat-base', data: { base: attr } })))),
      extra.length ? el('p', { class: 'muted small',
        text: 'Other bonuses (kept): ' + extra.map(e => `${e.a ?? '·'} ${e.v >= 0 ? '+' : ''}${e.v}${e.base ? '' : '*'}`).join(', ') }) : null);
  }

  // Keep each stat's class base and total in step with the pending class,
  // level, bonus and reset choices. Undo dispatches non-bubbling events, so
  // the controls are listened to directly.
  watchStatTotals() {
    const stats = [...this.querySelectorAll('[data-role="stat"]')];
    if (!stats.length) return;
    const cls = this.querySelector('[data-role="class"]');
    const level = this.querySelector('[data-role="int"][data-field="level"]');
    const reset = this.querySelector('[data-role="reset"]');
    const update = () => {
      const kind = cls?.value || this.comp.kind;
      const lvl = Number(level?.value) || this.comp.level;
      for (const inp of stats) {
        const attr = inp.dataset.attr;
        const base = classBaseStat(kind, attr, lvl);
        // Reset build clears bonuses first; only values changed here survive it.
        const bonus = reset?.checked && changedValue(inp) === undefined ? 0 : Number(inp.value) || 0;
        const total = base == null ? null : base + bonus;
        const pct = attr === 'CritHitPercent' ? '%' : '';
        const baseEl = this.querySelector(`[data-base="${attr}"]`);
        const totalEl = this.querySelector(`[data-total="${attr}"]`);
        baseEl.textContent = base == null ? 'base unknown' : `base ${base}${pct}`;
        totalEl.textContent = total == null ? '' : `${total}${pct}`;
        totalEl.title = base == null ? '' : `${attr} ${total}${pct} = ${base} from ${className(kind)} at level ${lvl} + ${bonus} bonus. Traits, skills and equipment are not included.`;
      }
    };
    for (const ctrl of [cls, level, reset, ...stats].filter(Boolean))
      for (const ev of ['input', 'change']) ctrl.addEventListener(ev, update);
    update();
  }

  renderSkills() {
    const c = this.comp;
    if (c.upgrades_lp1_off == null) return null;
    const tree = classTree(c.kind);
    const label = id => skillName(id);
    // Skills the unit has without learning them: its own class's starting
    // skills that can be upgraded (a specialisation's signature skill), and
    // anything already upgraded that has no pill elsewhere. Shown locked, so
    // they can be starred but not removed.
    const upgradable = new Set(UPGRADABLE_SKILLS), horse = new Set(HORSEMAN_TREE.flatMap(([, skills]) => skills.map(([id]) => id)));
    const granted = c.skillLevels ? [...new Set([
      ...tree.filter(([id, lv]) => !lv && upgradable.has(id)).map(([id]) => id),
      ...Object.keys(c.skillLevels).filter(id => c.skillLevels[id] >= 2),
    ])].filter(id => !c.learntSkills.includes(id) && !horse.has(id)) : [];
    const hint = id => [isPassiveSkill(id) ? 'passive' : 'active', tree.find(([s]) => s === id)?.[1] != null ? `Lv ${tree.find(([s]) => s === id)[1]}` : ''].filter(Boolean).join(' · ');
    const groups = [
      tree.length ? [`${className(c.kind)} tree`, tree.map(([id]) => id)] : null,
      ['All active skills', ALL_TREE_SKILLS.filter(id => !isPassiveSkill(id))],
      ['All passive skills', ALL_TREE_SKILLS.filter(isPassiveSkill)],
      ...FACTION_PASSIVE_GROUPS,
    ].filter(Boolean);
    return this.section(['Learnt skills', '★ marks a skill upgraded (in-game that costs an item). Locked pills come with the class. Includes faction passives (e.g. the Guard\'s Lawful Fervour). Skills from outside the unit\'s class tree are written as-is; check them in-game.'],
      chipEditor({ items: [...c.learntSkills.map(id => ({ id })), ...granted.map(id => ({ id, locked: `${skillName(id)} · ${id} — comes with the class, not the learnt list` }))],
        groups, label, hint, role: 'skill',
        max: LIMITS.skillEntries + granted.length, placeholder: 'Learn a skill…', onChange: () => this.changed(),
        star: { on: id => (c.skillLevels?.[id] ?? 1) >= 2, allowed: id => upgradable.has(id) || (c.skillLevels?.[id] ?? 1) >= 2, title: 'Upgraded' } }));
  }

  renderEquipment() {
    const c = this.comp;
    if (!c.slots.length) return el('p', { class: 'warn', text: 'Equipment could not be located for this unit.' });
    const rows = c.slots.map(s => s.kind === 'new' ? this.filledSlotRow(s) : this.emptySlotRow(s));
    const bulk = f => {
      const attrs = { 'aria-label': `set every item's ${f}` };
      const inp = f === 'quality' ? select([option('', 'all'), ...ITEM_QUALITIES.map(q => option(String(q), qualityLabel(q)))], '', attrs)
        : el('input', { type: 'number', min: 0, step: 1, placeholder: 'all', ...attrs });
      inp.addEventListener('change', () => {
        const v = Number(inp.value);
        if (inp.value === '' || !Number.isInteger(v)) return;
        for (const t of this.querySelectorAll(`[data-field="${f}"][data-role="equip"], [data-field="${f}"][data-role="equip-new"]`)) {
          if (t.disabled) continue;
          t.value = String(v);
          t.dispatchEvent(new Event('change', { bubbles: true }));   // clamps per field
        }
        inp.value = '';
      });
      return inp;
    };
    return this.section('Equipment',
      el('table', { class: 'equip' },
        el('thead', null, el('tr', null, el('th'), el('th', { text: 'Item' }), el('th', { text: 'Lv' }), el('th', { text: 'Q', title: 'Quality (stars)' }), el('th'))),
        el('tbody', null, rows),
        el('tfoot', null, el('tr', null, el('th', { text: 'Set all' }), el('td'), el('td', null, bulk('level')), el('td', null, bulk('quality')), el('td')))));
  }

  // `orig` is the value in the save; it differs from `cur` once another item
  // has been picked for the slot.
  levelInput(cur, attrs, orig = cur) {
    return intInput(cur, anyWidthRange(capped(orig, GAME.itemLevel, LIMITS.itemLevel)),
      { title: 'Item level. The game generates gear up to 15; a higher level scales the stats further (about 25% a level) and still only needs a level-15 unit. The editor stops at 40 to keep the numbers well inside what the game can hold.', ...attrs, data: { ...attrs.data, orig: String(orig) } });
  }

  // Animals wear a collar where people carry a backpack.
  slotLabel(slot) { return slot === 'trinket0' && isAnimalClass(this.comp.kind) ? 'Collar' : SLOT_LABELS[slot]; }

  // The unit as the equipment pickers should see it: with the class picked
  // in this card, so weapon lists follow a pending class change.
  slotUnit() {
    const cls = this.querySelector('[data-role="class"]');
    const wolf = this.querySelector('[data-role="werewolf"]');
    const horse = this.querySelector('[data-role="horseman"]');
    const horseman = horse ? (horse.value ? this.comp.horseman || { kind: 'Horseman' } : null) : this.comp.horseman;
    return { ...this.comp, kind: cls?.value || this.comp.kind, weapons: this.heldWeapons(), werewolf: wolf ? !!wolf.value : this.comp.werewolf, horseman };
  }

  // Item kinds the two weapon slots will hold once the pending edits on this
  // card are applied (a swap, an unequip, a replacement or a new item).
  heldWeapons() {
    return ['weapon', 'secondaryWeapon'].map(slot => {
      const row = this.querySelector(`tr[data-slot="${slot}"]`);
      if (!row) return this.comp.slots.find(s => s.slot === slot)?.item_kind;
      if (row.dataset.addKind) return row.dataset.addKind;
      if (row.querySelector('[data-role="unequip"]')?.checked) return null;
      return row.querySelector('[data-role="equip-kind"]')?.value ?? this.comp.slots.find(s => s.slot === slot)?.item_kind;
    }).filter(Boolean);
  }

  // A picker whose options depend on the unit's class; refreshed on class change.
  slotPicker(opts, options, at) {
    const p = picker({ ...opts, groups: itemGroups(options() || [], at) });
    p._slotOptions = options;
    p._at = at;
    return p;
  }

  refreshSlotPickers() {
    for (const p of this.querySelectorAll('item-picker')) if (p._slotOptions) p.setGroups(itemGroups(p._slotOptions() || [], p._at));
    for (const row of this.querySelectorAll('tr[data-slot]')) row._refresh?.();
  }

  // Item, level and quality cells for an item about to be equipped.
  newItemCells(kind) {
    const dash = () => el('td', null, el('span', { class: 'muted', text: '—' }));
    return [
      el('td', null, el('span', { class: `item-name ${itemOption(kind).cls}`, text: itemName(kind), title: kind }), el('span', { class: 'tag new', text: 'new' })),
      ...(itemSubclassFor(kind) === 'Item'                // accessories etc. have no level / quality
        ? [dash(), dash()]
        : [el('td', null, this.levelInput(itemFixedLevel(kind) || 1, { data: { role: 'equip-new', field: 'level' }, 'aria-label': 'level' })),
           el('td', null, qualitySelect(0, kind, { data: { role: 'equip-new', field: 'quality' }, 'aria-label': 'quality' }))]),
    ];
  }

  filledSlotRow(s) {
    // its options follow the class picked on this card (a horse's barding follows its specialisation)
    const weapon = s.slot === 'weapon' || (s.slot === 'armor' && isAnimalClass(this.comp.kind));
    const groups = itemOptionsFor(s.item_kind, s.slot, this.comp);
    const at = { level: s.level ?? 1, quality: s.quality ?? 0 };     // a swap keeps the slot's level and quality
    const kindOpts = { value: s.item_kind, label: `${SLOT_LABELS[s.slot]} item`, data: { role: 'equip-kind', slot: s.slot } };
    const kindCell = !groups
      ? el('span', { class: `item-name ${itemOption(s.item_kind).cls}`, text: itemName(s.item_kind), title: `${s.item_kind} — can't be swapped` })
      : weapon ? this.slotPicker(kindOpts, () => itemOptionsFor(s.item_kind, s.slot, this.slotUnit()), at)
      : picker({ ...kindOpts, groups: itemGroups(groups, at) });
    const numAttrs = f => ({ data: { role: 'equip', slot: s.slot, field: f }, 'aria-label': `${s.slot} ${f}` });
    const num = f => s[`${f}_off`] == null ? el('span', { class: 'muted', text: '—' })
      : f === 'level' ? this.levelInput(s.level, numAttrs('level'))
      : qualitySelect(s.quality, s.item_kind, numAttrs('quality'));
    const referenced = !!slotBlocked(this.comp, s);
    const box = checkbox(false, { data: { role: 'unequip', slot: s.slot }, disabled: referenced });
    const unequip = el('label', { class: 'x-toggle', title: referenced
        ? "This item is referenced elsewhere in the save, so it can't be removed safely" : 'Remove this item from the slot (you can then pick a replacement)' }, box, '×');
    const current = [el('td', null, kindCell), el('td', null, num('level')), el('td', null, num('quality'))];
    // The level follows the picked item (its creation level, if it has one);
    // the quality carries over.
    if (groups && s.level_off != null) kindCell.addEventListener('change', () => {
      const kind = kindCell.value, same = kind === s.item_kind;
      const [, lvCell, qCell] = current;
      const lv = Number(lvCell.querySelector('input')?.value) || s.level;
      lvCell.replaceChildren(this.levelInput(same ? s.level : itemFixedLevel(kind) || lv, numAttrs('level'), s.level));
      if (s.quality_off != null) {
        const q = Number(qCell.querySelector('select')?.value ?? s.quality);
        qCell.replaceChildren(qualitySelect(same ? s.quality : q, kind, numAttrs('quality'), s.quality));
      }
      this.changed();
    });
    const row = el('tr', null, el('th', { text: this.slotLabel(s.slot), title: s.slot }), ...current, el('td', null, unequip));
    row.dataset.slot = s.slot;
    // Unequipping turns the row into an empty slot with a picker for a
    // replacement; unticking × puts the current item back.
    const show = (cells, cls) => {
      row.replaceChildren(row.firstChild, ...cells, unequip.parentElement);
      row.classList.remove('emptying', 'adding');
      if (cls) row.classList.add(cls);
    };
    const emptied = () => {
      delete row.dataset.addKind;
      const options = () => itemsForSlot(s.slot, this.slotUnit());
      const add = options() && this.slotPicker({ action: true, placeholder: '+ Replace with…', label: `Replace ${SLOT_LABELS[s.slot]}` }, options);
      add?.addEventListener('pick', e => {
        row.dataset.addKind = e.detail.id;
        show(this.newItemCells(e.detail.id), 'adding');
        this.changed();
      });
      show([el('td', { colspan: 3 }, el('span', { class: `item-name gone ${itemOption(s.item_kind).cls}`, text: itemName(s.item_kind), title: s.item_kind }), add)], 'emptying');
    };
    box.addEventListener('change', () => {
      if (box.checked) emptied();
      else { delete row.dataset.addKind; show(current); this.refreshSlotPickers(); }   // the class may have changed meanwhile
    });
    return row;
  }

  emptySlotRow(s) {
    const row = el('tr', { class: 'empty' }, el('th', { text: this.slotLabel(s.slot), title: s.slot }));
    const options = () => s.kind === 'null' ? itemsForSlot(s.slot, this.slotUnit()) : null;
    const reset = () => {
      delete row.dataset.pending; delete row.dataset.addKind;
      row.classList.add('empty'); row.classList.remove('adding');
      row.replaceChildren(row.firstChild, ...cells());
      this.changed();
    };
    const cells = () => {
      const twoHanded = s.slot === 'left' && this.heldWeapons().some(isTwoHanded);
      const why = twoHanded ? ['(empty — the two-handed weapon uses both hands)', 'A two-handed weapon fills the off-hand; equip a one-handed weapon first.'] : {
        secondaryWeapon: ['(empty — needs a “Second Weapon” skill)', 'The second weapon slot is unlocked by a class skill such as Second Weapon (sword); it then takes that weapon type.'],
        trinket1: ['(empty — animals wear no belt)', null],
        trinket2: ['(empty — animal companions only)', 'A second collar slot: animals open it in-game with the Traveler or Ferocious Beast skill.'],
        trinket3: ['(empty — animal companions only)', 'A third collar slot: animals open it in-game with the Traveler or Battle Beast skill.'],
        horseWeapon: ['(empty — needs a horseman class)', 'The mounted weapon slot is used once the unit has a horseman class (Knights of Fardensa); it then takes that class\'s weapons (lances).'],
      }[s.slot] || ['(empty)', null];
      if (!options()) return [el('td', { colspan: 4, class: 'muted', text: why[0], title: why[1] })];
      const add = this.slotPicker({ action: true, placeholder: '+ Equip…', label: `Equip ${SLOT_LABELS[s.slot]}` }, options);
      add.addEventListener('pick', e => {
        const kind = e.detail.id;
        row.dataset.pending = '1'; row.dataset.addKind = kind;
        row.classList.remove('empty'); row.classList.add('adding');
        row._undo = reset;
        const cancel = el('button', { type: 'button', class: 'chip-x', text: '×', title: 'Cancel', onclick: reset });
        row.replaceChildren(row.firstChild, ...this.newItemCells(kind), el('td', null, cancel));
        this.changed();
      });
      return [el('td', { colspan: 4 }, add)];
    };
    row.append(...cells());
    row.dataset.slot = s.slot;
    // The slot's choices can appear or vanish with other edits on the card
    // (the off-hand closes when a two-handed weapon is picked): drop a pending
    // item the slot can no longer take, otherwise redraw the empty cell.
    row._refresh = () => {
      if (s.slot !== 'left' && s.slot !== 'horseWeapon') return;
      if (row.dataset.pending) { if (!options()) reset(); }
      else row.replaceChildren(row.firstChild, ...cells());
    };
    return row;
  }

  renderProfessions() {
    const post = this.comp.post;
    if (!post) return null;
    const traits = new Map(post.traits.filter(t => t.kind === 'new').map(t => [t.trait_kind, t]));
    const jobs = new Map(post.jobsLevel.map(j => [j.job, j]));
    const names = new Set([...jobs.keys(), ...[...traits].filter(([n, t]) => (t.level > 0 || t.xp > 0) && traitLevels(n) <= 1).map(([n]) => n)]);
    // Current profession (st.Unit.job). Changing it keeps the old one's level
    // and brings back the level remembered for the new one (1 if new).
    const c = this.comp;
    const levelOf = id => jobs.get(id)?.level ?? traits.get(id)?.level;
    const job = trackedSelect([
      option('', '(none)'),
      ...PROFESSION_LIST.map(id => option(id, traitName(id))),
      c.job && !PROFESSION_LIST.includes(c.job) ? option(c.job, traitName(c.job)) : null,
    ], c.job || '', { data: { role: 'job' } });
    job.title = 'The unit\'s profession. Its level is kept when you switch; switching back restores it.';
    const setJob = id => { job.value = id; job.dispatchEvent(new Event('change', { bubbles: true })); };
    const note = el('p', { class: 'hint', hidden: true });

    // One row per profession: those the unit has, then the ones being added.
    const rows = el('div', { class: 'grid g3' });
    const rowOf = id => rows.querySelector(`[data-prof="${id}"]`);
    const removeBox = id => rowOf(id)?.querySelector('[data-role="prof-remove"]');
    for (const id of [...names].sort((x, y) => traitName(x).localeCompare(traitName(y)))) {
      const t = traits.get(id), j = jobs.get(id), cur = levelOf(id);
      const mixed = t && j && varintWidth(t.level) !== varintWidth(j.level);
      const level = intInput(cur, anyWidthRange(capped(cur, GAME.jobLevel, LIMITS.jobLevel)),
        { data: { role: 'prof', name: id }, disabled: mixed, title: `${id}: level 0–5` });
      const row = el('div', { class: 'prof', data: { prof: id } }, field(traitName(id), level));
      if (PROFESSION_TRAITS.has(id)) {
        const box = checkbox(false, { data: { role: 'prof-remove', name: id }, 'aria-label': `Remove ${traitName(id)}` });
        const toggle = el('label', { class: 'x-toggle' }, box, '×');
        const sync = () => {
          row.classList.toggle('removing', box.checked);
          level.disabled = mixed || box.checked;
          toggle.title = box.checked ? `Keep ${traitName(id)}` : `Remove ${traitName(id)} and its level`;
        };
        let wasCurrent = false;                                 // so that keeping it after all restores it
        box.addEventListener('change', () => {
          sync();
          if (box.checked && job.value === id) { wasCurrent = true; setJob(''); }
          else if (!box.checked && wasCurrent && !job.value) setJob(id);
          else describe();
          if (!box.checked) wasCurrent = false;
        });
        sync();
        row.append(toggle);
      }
      rows.append(row);
    }
    // `auto`: the row of a new current profession, there to set its level; it
    // goes away when another profession is picked.
    const addRow = (id, auto = false) => {
      const level = intInput(1, anyWidthRange([1, GAME.jobLevel[1]]), { data: { role: 'prof-new', name: id }, title: `${id}: level 1–5` });
      const cancel = () => { row._undo(); if (job.value === id) setJob(job.dataset.orig); this.changed(); };
      const row = el('div', { class: 'prof adding', data: { prof: id, pending: '1' } }, field(traitName(id), level),
        el('button', { type: 'button', class: 'chip-x', text: '×', title: 'Cancel adding', 'aria-label': `Cancel adding ${traitName(id)}`, onclick: cancel }));
      if (auto) row.dataset.auto = '1';
      row._undo = () => row.remove();
      rows.append(row);
      this.changed();
      return level;
    };
    const describe = () => {
      note.hidden = job.value === job.dataset.orig;
      const lv = levelOf(job.value), gone = c.job && removeBox(c.job)?.checked;
      note.textContent = [
        !job.value ? 'No current profession' : lv == null ? `${traitName(job.value)} is new: set its level below` : `${traitName(job.value)} at level ${lv} (remembered)`,
        !c.job ? null : gone ? `${traitName(c.job)} is removed` : `${traitName(c.job)} keeps level ${levelOf(c.job) ?? 0}`,
      ].filter(Boolean).join('; ') + '.';
    };
    job.addEventListener('change', () => {
      const auto = rows.querySelector('[data-auto]');
      if (auto && auto.dataset.prof !== job.value) auto._undo();
      const box = removeBox(job.value);                       // making it current keeps it
      if (box?.checked) { box.checked = false; box.dispatchEvent(new Event('change', { bubbles: true })); }
      if (job.value && !rowOf(job.value)) addRow(job.value, true);
      describe();
    });

    const adder = isAnimalClass(c.kind) ? null : picker({ action: true, placeholder: 'Add a profession…', label: 'Add a profession',
      exclude: () => new Set([...rows.children].filter(r => !r.classList.contains('removing')).map(r => r.dataset.prof)),
      groups: [['Professions', PROFESSION_LIST.map(id => ({ id, text: traitName(id), hint: traitName(id) === id ? '' : id }))]] });
    adder?.addEventListener('pick', e => {
      const box = removeBox(e.detail.id);
      if (box) { box.checked = false; box.dispatchEvent(new Event('change', { bubbles: true })); return; }
      const level = addRow(e.detail.id);
      level.focus(); level.select();
    });
    return this.section(['Professions', 'A unit practises one profession at a time and remembers its level in the others. Add a profession to give the unit a level in it; pick it under Current to make it the one it practises. × removes a profession and its level.'],
      el('div', { class: 'grid g3' }, field('Current', job)), note, rows,
      adder ? el('div', { class: 'chip-add' }, adder) : null);
  }

  // Horses see their own traits first; other units see them last.
  traitGroups() {
    if (!isMountClass(this.comp.kind)) return TRAIT_OPTIONS;
    const horse = TRAIT_OPTIONS.filter(([g]) => g === 'Horse traits');
    return [...horse, ...TRAIT_OPTIONS.filter(g => !horse.includes(g))];
  }

  renderTraits() {
    const post = this.comp.post;
    if (!post) return el('p', { class: 'warn', text: 'Traits could not be located for this unit.' });
    const items = post.traits.filter(t => t.kind === 'new').map(t => ({
      id: t.trait_kind,
      locked: traitRemovalBlocker(this.comp, t) ? `Can't be removed: ${traitRemovalBlocker(this.comp, t)}` : null,
    }));
    // Party units a trait can point at, plus whoever it points at now.
    const targetOf = id => post.traits.find(t => t.trait_kind === id)?.target_uid || 0;
    const targets = id => {
      const now = targetOf(id), party = this.ctx.party || [];
      const list = party.filter(p => p.uid !== this.comp.uid && (p.uid === now || traitTargetFits(id, p.kind)));
      if (now && !list.some(p => p.uid === now)) list.unshift({ uid: now, name: post.traits.find(t => t.trait_kind === id).target_name || `unit #${now}` });
      const twice = p => list.some(x => x !== p && x.name === p.name);
      return [['0', '(nobody)'], ...list.map(p => [String(p.uid), twice(p) ? `${p.name} (${className(p.kind)}, #${p.idx})` : p.name])];
    };
    return this.section(['Traits', 'Couple, Owner, Pet, Admirer, Bully and Fated Twin are about another unit: pick it on the pill. '
      + 'For Couple, Owner / Pet and Fated Twin the other unit gets the matching trait too, as in the game; a former partner keeps theirs until you change it. '
      + 'Admirer and Bully give a bonus that grows with how good or bad the relationship already is.'],
      chipEditor({ items, groups: this.traitGroups(), label: traitName, role: 'trait',
        level: { max: traitLevels, of: id => post.traits.find(t => t.trait_kind === id)?.level, title: 'Trait level: ★ to ★★★, then the red star (the highest) — click to step through' },
        max: LIMITS.traitEntries, placeholder: 'Add a trait…',
        target: { allowed: id => traitHasTarget(id) || !!targetOf(id), of: targetOf, options: targets, title: 'The unit this trait is about' }, onChange: () => this.changed() }));
  }

  renderFlags() {
    const c = this.comp;
    if (c.flags_off == null) return null;
    return this.section('Unit flags',
      el('div', { class: 'flags', title: `Raw value 0x${(c.flags >>> 0).toString(16)}` }, UNIT_FLAG_NAMES.map(name => {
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
      blocker ? el('span', { class: 'muted small', text: `(removal unavailable: ${blocker})` }) : null,
      el('button', { type: 'button', class: 'small ghost undo-unit', text: 'Undo changes to this unit',
        onclick: () => this.dispatchEvent(new CustomEvent('undo-scope', { bubbles: true })) }));
  }

  collect() {
    const c = this.comp;
    const q = role => [...this.querySelectorAll(`[data-role="${role}"]`)];
    const out = { key: c.key, name: c.name, label: this.ctx.sameName ? `${c.name} (#${c.idx})` : c.name };
    let any = false;
    const set = (k, v) => { out[k] = v; any = true; };

    const cls = changedValue(q('class')[0]); if (cls) set('class', cls);
    const jv = q('job')[0] && changedValue(q('job')[0]); if (jv !== undefined) set('job', jv || null);
    const rank = changedValue(q('rank')[0]); if (rank !== undefined) set('rank', Number(rank));
    const wolf = q('werewolf')[0]; const wv = wolf && changedValue(wolf); if (wv !== undefined && wv !== false) set('werewolf', wv);
    const horse = q('horseman')[0]; const hv = horse && changedValue(horse); if (hv !== undefined && hv !== false) set('horseman', hv === '1');
    const plv = q('plagued')[0] && changedValue(q('plagued')[0]); if (plv !== undefined && plv !== false) set('plagued', plv);
    const inj = q('injection'); if (wolf?.value && inj.some(b => changedValue(b) !== undefined)) set('injections', inj.filter(b => b.checked).map(b => b.dataset.id));
    if (horse?.value && this.querySelector('[data-role="horse-goal"][data-mode="remove"]')) set('horsemanGoalCancel', true);
    const mount = q('mount')[0]; const mv = mount && horse?.value ? changedValue(mount) : undefined; if (mv !== undefined && mv !== false) set('mount', mv ? Number(mv) : null);
    const hChips = [...this.querySelectorAll('[data-chips="horse-skill"] .chip:not(.goal)')];
    if (horse?.value && hChips.some(ch => ch.dataset.mode !== 'existing' || ch.dataset.star !== ch.dataset.starOrig)) {
      const kept = hChips.filter(ch => ch.dataset.mode !== 'remove');
      const levels = Object.fromEntries(HORSEMAN_TREE.flatMap(([, skills]) => skills.map(([id]) => [id, 0])));
      for (const ch of hChips) levels[ch.dataset.id] = ch.dataset.mode === 'remove' ? 0 : ch.dataset.star === '1' ? 2 : 1;
      // keep the skills in use; a tier left without one takes its first unlocked skill
      const ids = kept.map(ch => ch.dataset.id);
      const active = (c.sub.horseman.active || []).filter(id => ids.includes(id));
      for (const [, skills] of HORSEMAN_TREE) {
        const row = skills.map(([id]) => id);
        if (!active.some(id => row.includes(id))) { const first = ids.find(id => row.includes(id)); if (first) active.push(first); }
      }
      set('horsemanSkills', { levels, active });
    }
    const pers = q('personality')[0]; const pv = pers && changedValue(pers); if (pv) set('personality', pv);
    const ti = q('title')[0]; const tv = ti && changedValue(ti); if (tv !== undefined) set('title', tv || null);

    const gather = (role, keyOf) => {
      const m = {};
      for (const inp of q(role)) { const v = changedValue(inp); if (v !== undefined) m[keyOf(inp)] = v; }
      return Object.keys(m).length ? m : null;
    };
    const unequip = q('unequip').filter(cb => cb.checked).map(cb => cb.dataset.slot);
    if (unequip.length) set('unequip', unequip);
    const skip = new Set(unequip);
    const ints = gather('int', i => i.dataset.field); if (ints) set('ints', ints);
    const stats = gather('stat', i => i.dataset.attr); if (stats) set('stats', stats);
    const profs = gather('prof', i => i.dataset.name) || {};
    const profGone = q('prof-remove').filter(b => b.checked).map(b => b.dataset.name);
    for (const n of profGone) delete profs[n];
    if (profGone.length) set('professionRemove', profGone);
    for (const i of q('prof-new')) profs[i.dataset.name] = Number(i.value) || 1;
    if (Object.keys(profs).length) set('professions', profs);
    const kinds = gather('equip-kind', i => i.dataset.slot);
    if (kinds) { for (const s of skip) delete kinds[s]; if (Object.keys(kinds).length) set('equipKinds', kinds); }
    const equip = q('equip').filter(i => !skip.has(i.dataset.slot))
      .map(i => ({ slot: i.dataset.slot, field: i.dataset.field, val: changedValue(i) }))
      .filter(e => e.val !== undefined).map(e => ({ ...e, val: Number(e.val) }));
    if (equip.length) set('equip', equip);
    const adds = {};
    for (const row of this.querySelectorAll('tr[data-add-kind]')) {
      const num = f => { const i = row.querySelector(`[data-field="${f}"]`); return i ? Number(i.value) : 0; };
      adds[row.dataset.slot] = { kind: row.dataset.addKind, level: num('level'), quality: num('quality') };
    }
    if (Object.keys(adds).length) set('equipAdd', adds);

    for (const [role, addKey, removeKey] of [['trait', 'traitAdd', 'traitRemove'], ['skill', 'skillAdd', 'skillRemove']]) {
      const add = pendingChips(this, role, 'add'), rm = pendingChips(this, role, 'remove');
      if (add.length) set(addKey, add);
      if (rm.length) set(removeKey, rm);
    }

    // Levels on the trait pills: changed ones, and new ones above the first level.
    const traitLv = {};
    for (const ch of this.querySelectorAll('[data-chips="trait"] .chip[data-level]'))
      if (ch.dataset.mode !== 'remove' && ch.dataset.level !== (ch.dataset.mode === 'add' ? '0' : ch.dataset.levelOrig)) traitLv[ch.dataset.id] = Number(ch.dataset.level);
    if (Object.keys(traitLv).length) set('traitLevels', traitLv);

    // Units picked on the trait pills ("Pet of …").
    const targets = {};
    for (const ch of this.querySelectorAll('[data-chips="trait"] .chip[data-target]'))
      if (ch.dataset.mode !== 'remove' && ch.dataset.target !== ch.dataset.targetOrig) targets[ch.dataset.id] = Number(ch.dataset.target);
    if (Object.keys(targets).length) set('traitTargets', targets);

    // Stars on the skill pills: changed ones, starred new ones, and starred ones being removed.
    const levels = {};
    for (const ch of this.querySelectorAll('[data-chips="skill"] .chip[data-star]')) {
      const on = ch.dataset.star === '1' && ch.dataset.mode !== 'remove';
      if (on !== (ch.dataset.starOrig === '1')) levels[ch.dataset.id] = on ? 2 : 1;
    }
    if (Object.keys(levels).length) set('skillLevels', levels);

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
