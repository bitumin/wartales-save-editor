// Party units read exactly from the save model: every field at its real
// offset, traits and items resolved through their uid wherever they're
// defined, and removal safety decided from actual references.

import { readVarint, tryReadString } from '../codec.js';
import { PLAGUED_CLASS, canRegisterClass } from './hxbit.js';
import { EQUIPMENT_SLOT_NAMES, FLAG_PRISONER, UNIT_FLAG_BITS, UNIT_RANK_NAMES, WEREWOLF_INJECTIONS } from '../catalog.js';

const INJECTIONS = new Set(WEREWOLF_INJECTIONS.map(([id]) => id));

const FLAG_PLAYER_UNIT = 1 << UNIT_FLAG_BITS.PlayerUnit;
const FLAG_DEAD = 1 << UNIT_FLAG_BITS.Dead;
import {
  buildModel, directIn, field, fieldEnd, fieldOff, fieldType, int, objectsIn, refArray, refAt, removalBlocker, str,
} from './model.js';

export const UNIT_TRAIT_CLID = 'ff75';                          // st.UnitTrait
// Item subclasses: on-wire CLID (hash of the class name) → short label.
export const ITEM_CLIDS = new Map([
  ['0c5c', 'Item'], ['7ef7', 'Armor'], ['3e79', 'Helmet'],
  ['0db7', 'Tool'], ['33c1', 'BrewBarrel'], ['1f7c', 'Weapon'],
  ['d9cc', 'Consumable'],
]);
const SUBCLASS_OF = {
  'st.Item': 'Item', 'st.item.Armor': 'Armor', 'st.item.Helmet': 'Helmet', 'st.item.Tool': 'Tool',
  'st.item.BrewBarrel': 'BrewBarrel', 'st.item.Weapon': 'Weapon', 'st.item.Consumable': 'Consumable',
};

export const looksLikeSkill = s => !!s && s.length >= 2 && s.length <= 30 && /^[A-Za-z][A-Za-z0-9_]*$/.test(s);

export const sumUpgrades = (comp, attr) =>
  (comp.upgrades || []).filter(e => e.a === attr).reduce((s, e) => s + (e.v | 0), 0);

// unit field → comp key for the scalar progression fields
const INTS = { level: 'level', aptitudePoints: 'ap', usedAptitudePoints: 'usedAp', usedUpgrades: 'usedUpg', xp: 'xp' };

// Since 1.0.49836 a unit's class and its progression live outside st.Unit:
// st.unit.UnitClassesData (one per unit, held in Unit.systemData) → base
// (UnitClassDataBase: kind) → _progress (ClassProgressXP: xp, level,
// usedUpgrades). Returns { kindHolder, progress } for a unit — the unit
// itself for both in older saves.
function classDataOf(m, u) {
  if (fieldOff(u, 'kind') != null) return { kindHolder: u, progress: u };
  if (!m.classData) {
    m.classData = new Map();
    for (const cd of m.byClass.get('st.unit.UnitClassesData') || []) {
      const unit = refAt(m, fieldOff(cd, 'unit')).uid;
      const base = refAt(m, fieldOff(cd, 'base')).obj;
      if (!unit || !base) continue;
      const horse = fieldOff(cd, 'horseman') != null ? refAt(m, fieldOff(cd, 'horseman')).obj : null;
      m.classData.set(unit, { kindHolder: base, progress: refAt(m, fieldOff(base, '_progress')).obj, horseman: horse, classes: cd });
    }
  }
  return m.classData.get(u.uid) || { kindHolder: null, progress: null };
}

// The optional classes next to a unit's base class (st.unit.UnitClassesData):
// lycanthrope form and horseman. Each is { off, end, kind, obj, canAdd } — the
// field's byte range, the class it holds (null when absent) and whether this
// save can take a new one (its schema must already be in the file, or be
// one the editor can register: canRegisterClass).
const SUBCLASS_SCHEMAS = {
  plagued: [PLAGUED_CLASS],
  werewolf: ['st.unit.UnitClassDataWerewolf'],
  horseman: ['st.unit.UnitClassDataHorseman', 'st.unit.ClassProgressGoals'],
};
function subclassesOf(m, cd) {
  const out = {};
  for (const [name, schemas] of Object.entries(SUBCLASS_SCHEMAS)) {
    const off = fieldOff(cd, name);
    if (off == null) { out[name] = { off: null, end: null, kind: null, obj: null, canAdd: false }; continue; }
    const r = refAt(m, off);
    out[name] = {
      off, end: fieldEnd(cd, name), obj: r.obj, isDef: !!r.def,
      kind: r.obj ? str(m, fieldOff(r.obj, 'kind')) || '' : null,
      kind_off: r.obj ? fieldOff(r.obj, 'kind') : null, kind_end_off: r.obj ? fieldEnd(r.obj, 'kind') : null,
      canAdd: schemas.every(s => m.header.schemas.has(s) || canRegisterClass(m.body, s)),
    };
    // Horseman progress (st.unit.ClassProgressGoals): the skills unlocked by
    // completed goals, the one in use per tree row, and the goal in progress.
    const p = name === 'horseman' && r.obj ? refAt(m, fieldOff(r.obj, '_progress')).obj : null;
    if (p) Object.assign(out[name], {
      unlocked: stringsOf(m, fieldOff(p, 'unlockedSkills')), unlocked_off: fieldOff(p, 'unlockedSkills'), unlocked_end_off: fieldEnd(p, 'unlockedSkills'),
      active: stringsOf(m, fieldOff(p, 'activeSkills')), active_off: fieldOff(p, 'activeSkills'), active_end_off: fieldEnd(p, 'activeSkills'),
      target: str(m, fieldOff(p, 'selectedSkill')) || null,
      target_off: fieldOff(p, 'selectedSkill'), target_end_off: fieldEnd(p, 'selectedSkill'),
      goal_off: fieldOff(p, 'currentGoal'), goal_end_off: fieldEnd(p, 'currentGoal'),
      goal_uid: refAt(m, fieldOff(p, 'currentGoal')).uid || null,
    });
    // The horse the unit rides (and the last one it rode): references to
    // party units, held only here — the horse itself stores nothing about it.
    if (name === 'horseman' && r.obj) for (const f of ['mount', 'lastMount']) {
      const o = fieldOff(r.obj, f);
      out[name][`${f}_uid`] = o == null ? null : refAt(m, o).uid || null;
    }
  }
  return out;
}

function item(m, slotName, start, end) {
  const r = refAt(m, start);
  if (!r.uid) return { slot: slotName, kind: 'null', start_off: start, next_off: end };
  const o = r.obj;
  if (!o) return { slot: slotName, kind: 'existing', uid: r.uid, start_off: start, next_off: end };
  const info = {
    slot: slotName, kind: 'new', uid: r.uid, isRef: !r.def, obj: o,
    subclass: SUBCLASS_OF[o.cls] || o.cls, item_kind: str(m, fieldOff(o, 'kind')),
    kind_off: fieldOff(o, 'kind'), kind_end_off: fieldEnd(o, 'kind'),
    level: null, level_off: null, quality: null, quality_off: null,
    start_off: start, next_off: end,
  };
  for (const f of ['level', 'quality']) {
    const off = fieldOff(o, f);
    if (off != null) { info[f] = int(m, off); info[`${f}_off`] = off; }
  }
  return info;
}

function traitsOf(m, u) {
  const arr = refArray(m, fieldOff(u, 'traits'));
  const traits = arr.items.map(it => {
    const t = it.obj;
    if (!t) return { kind: 'existing', uid: it.uid, start_off: it.start, next_off: it.end };
    const target = fieldOff(t, 'target') == null ? null : refAt(m, fieldOff(t, 'target'));
    const inner = it.def ? objectsIn(m, it.start, it.end) : [];
    return {
      kind: 'new', uid: it.uid, isRef: !it.def, obj: t,
      trait_kind: str(m, fieldOff(t, 'kind')),
      level: int(m, fieldOff(t, 'level')), level_off: fieldOff(t, 'level'),
      xp: int(m, fieldOff(t, 'xp')), xp_off: fieldOff(t, 'xp'),
      target_off: fieldOff(t, 'target') ?? null, target_uid: target?.uid || 0, target_def: !!target?.def,
      target_name: target?.obj?.cls === 'st.Unit' ? str(m, fieldOff(target.obj, 'name')) : null,
      start_off: it.start, next_off: it.end,
      hasEmbeddedUnit: inner.some(o => o.cls === 'st.Unit'),
    };
  });
  return { traits, count: arr.count };
}

function jobsLevelOf(m, off) {
  let [n, p] = readVarint(m.body, off);
  const out = [];
  for (let i = 0; i < n - 1; i++) {
    const start_off = p, rs = tryReadString(m.body, p); const job = rs[0]; p = rs[1];
    const level_off = p; let level; [level, p] = readVarint(m.body, p);
    out.push({ job, level, level_off, start_off });
  }
  return out;
}

function upgradesOf(m, off) {
  let [n, p] = readVarint(m.body, off);
  const out = [];
  for (let i = 0; i < n - 1; i++) {
    let bits; [bits, p] = readVarint(m.body, p);                // PObj null-bits + 1
    let a = null;
    if ((bits - 1) & 1) { const rs = tryReadString(m.body, p); a = rs[0]; p = rs[1]; }
    const base = m.body[p++] === 1;
    let v; [v, p] = readVarint(m.body, p);
    out.push({ a, base, v });
  }
  return out;
}

function skillLevelsOf(m, off) {
  let [n, p] = readVarint(m.body, off);
  const out = {};
  for (let i = 0; i < n - 1; i++) {
    const rs = tryReadString(m.body, p); p = rs[1];
    let v; [v, p] = readVarint(m.body, p);
    out[rs[0]] = v;
  }
  return out;
}

function stringsOf(m, off) {
  let [n, p] = readVarint(m.body, off);
  const out = [];
  for (let i = 0; i < n - 1; i++) { const rs = tryReadString(m.body, p); out.push(rs[0]); p = rs[1]; }
  return out;
}

function unitComp(m, u, rosterItem, idx) {
  const F = n => fieldOff(u, n);
  const c = { model: m, obj: u, uid: u.uid, key: String(u.uid), idx, roster: rosterItem };
  c.name = str(m, F('name'));
  c.name_off = F('name');
  c.woman = m.body[F('woman')] === 1;
  const { kindHolder, progress, horseman, classes } = classDataOf(m, u);
  if (!kindHolder) throw new Error(`unit ${c.name} (#${u.uid}) has no class data`);
  c.kind_off = fieldOff(kindHolder, 'kind'); c.kind = str(m, c.kind_off) || ''; c.kind_end_off = fieldEnd(kindHolder, 'kind');
  // Mounted class (Knights of Fardensa), when the unit has one; shown, not edited.
  c.horseman = horseman ? { kind: str(m, fieldOff(horseman, 'kind')) || '' } : null;
  c.sub = classes ? subclassesOf(m, classes) : null;
  c.werewolf = !!c.sub?.werewolf.kind;
  c.injection = null;                                         // set below, once statuses are read
  // skillLevels: skill → level, only for upgraded skills (a skill is level 1 otherwise).
  c.skillLevels_off = F('skillLevels') ?? null; c.skillLevels_end_off = fieldEnd(u, 'skillLevels');
  c.skillLevels = c.skillLevels_off == null ? {} : skillLevelsOf(m, c.skillLevels_off);
  c.status_off = F('status');
  c.statuses = c.status_off == null ? [] : refArray(m, c.status_off).items.map(it => ({
    kind: it.obj ? str(m, fieldOff(it.obj, 'kind')) : null, start_off: it.start, next_off: it.end, isRef: !it.def,
  }));
  // A lycanthrope's injections: its statuses of type WerewolfInjection. The
  // game's own injecting swaps one for another, so saves hold at most one.
  c.injections = c.statuses.filter(s => INJECTIONS.has(s.kind)).map(s => s.kind);
  c.injection = c.injections[0] ?? null;
  c.flags_off = F('flags');
  let fe; [c.flags, fe] = readVarint(m.body, c.flags_off);
  c.flags_width = fe - c.flags_off;
  c.is_prisoner = !!(c.flags & FLAG_PRISONER);
  c.overrideUnitClass_off = F('overrideUnitClass') ?? null;
  c.overrideUnitClass = c.overrideUnitClass_off == null ? null : str(m, c.overrideUnitClass_off);
  c.upgrades_lp1_off = F('upgrades'); c.upgrades_end_off = fieldEnd(u, 'upgrades');
  c.upgrades = upgradesOf(m, c.upgrades_lp1_off);
  c.skills_off = F('learntSkills'); c.skills_end_off = fieldEnd(u, 'learntSkills');
  c.learntSkills = stringsOf(m, c.skills_off);
  for (const [f, k] of Object.entries(INTS)) {
    const off = F(f) ?? (progress ? fieldOff(progress, f) : null);
    c[`${k}_off`] = off ?? null; c[k] = off == null ? null : int(m, off);
  }
  // rank: index into UNIT_RANK_NAMES. Older saves store the enum byte, newer
  // ones the name; a name the editor doesn't know is kept as rank_raw.
  c.rank_off = F('rank');
  c.rank_isString = fieldType(m, u, 'rank')?.t === 'PString';
  if (c.rank_isString) {
    c.rank_raw = str(m, c.rank_off);
    c.rank = c.rank_raw == null ? 0 : UNIT_RANK_NAMES.indexOf(c.rank_raw);
  } else c.rank = m.body[c.rank_off];
  c.slots = EQUIPMENT_SLOT_NAMES.filter(s => F(s) != null).map(s => item(m, s, F(s), fieldEnd(u, s)));
  const { traits, count } = traitsOf(m, u);
  c.post = {
    partial: false, traits, declaredTraits: count,
    traits_lp1_off: F('traits'), traits_end_off: fieldEnd(u, 'traits'), insertAt: fieldEnd(u, 'traits'),
    baseSalary: int(m, F('baseSalary')), baseSalary_off: F('baseSalary'),
    dueSalary: int(m, F('dueSalary')), dueSalary_off: F('dueSalary'),
    jobsLevel: jobsLevelOf(m, F('jobsLevel')), jl_lp1_off: F('jobsLevel'), jl_end_off: fieldEnd(u, 'jobsLevel'),
    crewJob: { next_off: fieldEnd(u, 'crewJob') },
  };
  // job: the current profession, a reference to one of the unit's traits.
  c.job_off = F('job'); c.job_end_off = fieldEnd(u, 'job');
  const job = refAt(m, c.job_off);
  c.job_uid = job.uid; c.job_obj = job.obj;
  c.job = job.obj ? str(m, fieldOff(job.obj, 'kind')) : null;
  c.title_off = F('title'); c.title = str(m, c.title_off);
  c.personality_off = F('personality') ?? null;
  c.personality = c.personality_off == null ? null : str(m, c.personality_off);
  return c;
}

// The player's units: the roster (ent.Player.allUnits), then units living in
// the camp (st.player.Camp entries) and tavern staff (TavernUnitData.unit)
// that aren't on the roster. `where` is 'roster' | 'camp' | 'tavern'.
export function partyUnits(m) {
  if (!m.player) return [];
  const roster = refArray(m, fieldOff(m.player, 'allUnits'));
  const out = roster.items.filter(it => it.obj?.cls === 'st.Unit')
    .map((it, i) => Object.assign(unitComp(m, it.obj, it, i + 1), { where: 'roster' }));
  const seen = new Set(out.map(c => c.uid));
  // Off-roster units count only if the game marks them as the player's and
  // alive (tavern data also holds customers and staff who have died).
  const add = (obj, where) => {
    if (!obj || obj.cls !== 'st.Unit' || seen.has(obj.uid)) return;
    const flags = int(m, fieldOff(obj, 'flags'));
    if (!(flags & FLAG_PLAYER_UNIT) || (flags & FLAG_DEAD)) return;
    seen.add(obj.uid);
    out.push(Object.assign(unitComp(m, obj, null, out.length + 1), { where }));
  };
  for (const camp of m.byClass.get('st.player.Camp') || [])
    for (const { obj } of directIn(m, camp, 'entries', 'st.Unit')) add(obj, 'camp');
  for (const d of m.byClass.get('st.player.tavern.TavernUnitData') || [])
    add(refAt(m, fieldOff(d, 'unit')).obj, 'tavern');
  // Who rides what: a horseman's `mount` points at the horse.
  const byUid = new Map(out.map(c => [c.uid, c]));
  for (const c of out) {
    const horse = byUid.get(c.sub?.horseman.mount_uid);
    c.mount = horse ? { uid: horse.uid, name: horse.name } : null;
    if (horse) horse.rider = { uid: c.uid, name: c.name };
  }
  return out;
}

export const enumerateCompanions = body => partyUnits(buildModel(body));

// Why a unit can't be removed from the party, or null when it can: removing
// its roster entry must not orphan references to the unit (or to anything
// defined inside its data).
export function rosterRemovalBlocker(comp) {
  if (!comp.roster) return comp.where === 'tavern' ? 'works in the tavern, not on the roster' : 'lives in the camp, not on the roster';
  const party = partyUnits(comp.model);
  if (party.length <= 1) return 'the only unit in the party';
  const r = comp.roster;
  // The unit itself must be stored in its roster entry; if the entry is only a
  // reference, the unit lives (and is used) somewhere else.
  if (!r.def) return 'other parts of the save refer to this unit (relationships, history, …)';
  const b = removalBlocker(comp.model, r.start, r.end);
  if (!b) return null;
  return b.obj.uid === comp.uid
    ? 'other parts of the save refer to this unit (relationships, history, …)'
    : `something stored inside this unit (${b.obj.cls.replace(/^st\./, '')}) is referenced elsewhere`;
}

export { field };
