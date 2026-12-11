// st.Unit mutations. Offsets come from the exact save model (comp.model), so
// every edit knows precisely where a field or list element starts and ends.
// In-place edits mutate `body`; splicing edits return a new body (offsets in
// `comp` are stale afterwards, so callers rebuild the model).

import {
  clidBytes, concatBytes, encodeString, encodeVarint, readVarint, setVarint, spliceBytes,
} from '../codec.js';
import { BASE_CLASS, LEGACY_RANK_COUNT, PERSONALITY_VALUES, UNIT_FLAG_BITS, UNIT_RANK_NAMES, itemSubclassFor, leftTypesFor } from '../catalog.js';
import { encodeNewItem, nextUid } from './inventory.js';
import { LIMITS } from '../limits.js';
import { PLAGUED_CLASS, clidOf } from './hxbit.js';
import { buildModel, fieldEnd, fieldOff, fieldType, int, locate, objFields, objectsIn, refArray, refAt, removalBlocker } from './model.js';
import { UNIT_TRAIT_CLID, looksLikeSkill, rosterRemovalBlocker } from './unit.js';

const inRange = (v, [lo, hi]) => Number.isInteger(v) && v >= lo && v <= hi;

// Scalar progression fields → parser range. Offsets are `${field}_off`.
export const UNIT_INT_FIELDS = {
  level:   LIMITS.unitLevel,
  ap:      LIMITS.unitAptitude,
  usedAp:  LIMITS.unitUsedAp,
  usedUpg: LIMITS.unitUsedUpg,
  xp:      LIMITS.unitXp,
};

export function patchCompanionInt(body, comp, field, newVal) {
  const range = UNIT_INT_FIELDS[field];
  if (!range) return { ok: false, reason: `${comp.name}: unknown field ${field}` };
  if (!inRange(newVal, range)) return { ok: false, reason: `${comp.name}.${field}: ${newVal} out of range` };
  if (comp[`${field}_off`] == null) return { ok: false, reason: `${comp.name}.${field}: not located` };
  return { ok: true, body: setVarint(body, comp[`${field}_off`], comp[field], newVal) };
}

export function patchCompanionRank(body, comp, newRank) {
  const max = (comp.rank_isString ? UNIT_RANK_NAMES.length : LEGACY_RANK_COUNT) - 1;
  if (!inRange(newRank, [0, max])) return { ok: false, reason: `${comp.name}.rank: ${newRank} out of range` };
  if (comp.rank_isString) {
    const name = newRank === 0 ? null : UNIT_RANK_NAMES[newRank];
    return { ok: true, body: spliceBytes(body, comp.rank_off, comp.rank_off + encodeString(comp.rank_raw).length, encodeString(name)) };
  }
  body[comp.rank_off] = newRank;
  return { ok: true };
}

// `kind` string — byte-shifts when the length differs.
export const rewriteClass = (body, comp, newClass) =>
  spliceBytes(body, comp.kind_off, comp.kind_end_off, encodeString(newClass));

// EnumFlags<st.UnitFlag> addInt; width may change.
export function setUnitFlags(body, comp, newFlags) {
  if (comp.flags_off == null) throw new Error(`${comp.name}: flags not located`);
  return spliceBytes(body, comp.flags_off, comp.flags_off + comp.flags_width, encodeVarint(newFlags | 0));
}

// String fields (personality, title, overrideUnitClass) are re-encoded in place.
function setStringField(body, comp, key, value) {
  const off = comp[`${key}_off`];
  if (off == null) throw new Error(`${comp.name}: ${key} not located`);
  return spliceBytes(body, off, off + encodeString(comp[key]).length, encodeString(value));
}

export function setUnitPersonality(body, comp, value) {
  if (!PERSONALITY_VALUES.includes(value)) throw new Error(`unknown personality '${value}'`);
  if (comp.personality_off == null) throw new Error(`${comp.name}: this game version has no personality field`);
  return setStringField(body, comp, 'personality', value);
}

// title holds the counter id whose title the unit carries (e.g. BoarsKilled
// → "the Pigs Bane"), or null for none.
export const setUnitTitle = (body, comp, counterId) => setStringField(body, comp, 'title', counterId || null);

export const setOverrideUnitClass = (body, comp, value) => setStringField(body, comp, 'overrideUnitClass', value);

// =========================================================
//  UPGRADES (stat bonuses)
// =========================================================
function encodeUpgradeEntry(e) {
  const parts = [encodeVarint((e.a != null ? 1 : 0) + 1)];
  if (e.a != null) parts.push(encodeString(e.a));
  parts.push(new Uint8Array([e.base ? 1 : 0]), encodeVarint(e.v | 0));
  return concatBytes(parts);
}

function rewriteUpgrades(body, comp, list) {
  if (comp.upgrades_lp1_off == null) throw new Error(`${comp.name}: upgrades not located`);
  if (list.length > LIMITS.upgradeEntries)
    throw new Error(`${comp.name}: more than ${LIMITS.upgradeEntries} upgrade entries`);
  const blob = concatBytes([encodeVarint(list.length + 1), ...list.map(encodeUpgradeEntry)]);
  return spliceBytes(body, comp.upgrades_lp1_off, comp.upgrades_end_off, blob);
}

// Replace every upgrade entry for `attr` with a single base entry worth
// `total` (none when 0). Other attributes are preserved.
export function setUpgradeTotal(body, comp, attr, total) {
  if (!inRange(total, LIMITS.upgradeValue)) throw new Error(`${comp.name}.${attr}: ${total} out of range`);
  const others = (comp.upgrades || []).filter(e => e.a !== attr);
  return rewriteUpgrades(body, comp, total === 0 ? others : [...others, { a: attr, base: true, v: total }]);
}

// learntSkills — PArray<String>. Rewritten whole.
export function setLearntSkills(body, comp, skills) {
  if (comp.skills_off == null || comp.skills_end_off == null)
    throw new Error(`${comp.name}: learnt skills not located`);
  if (skills.length > LIMITS.skillEntries) throw new Error(`${comp.name}: more than ${LIMITS.skillEntries} skills`);
  const bad = skills.find(s => !looksLikeSkill(s));
  if (bad) throw new Error(`${comp.name}: '${bad}' is not a valid skill id`);
  const blob = concatBytes([encodeVarint(skills.length + 1), ...skills.map(encodeString)]);
  return spliceBytes(body, comp.skills_off, comp.skills_end_off, blob);
}

// =========================================================
//  RESET BUILD (in-game respec)
// =========================================================
// Refund usedAp + usedUpg into aptitude, zero both counters, wipe upgrades
// and learntSkills. Where these fields sit differs between game versions
// (usedUpgrades moved out of st.Unit in 1.0.49836), so the changes are
// collected and spliced from the highest offset down. The refund is skipped
// when the new aptitude would leave the game's range.
export function resetCompanionBuild(body, comp) {
  const refund = comp.usedAp + comp.usedUpg;
  const newAp = comp.ap + refund;
  const refundSkipped = refund > 0 && !inRange(newAp, LIMITS.unitAptitude);
  const num = (off, old, val) => [off, off + encodeVarint(old).length, encodeVarint(val)];
  const empty = new Uint8Array([0x01]);
  const changes = [
    num(comp.usedUpg_off, comp.usedUpg, 0),
    num(comp.usedAp_off, comp.usedAp, 0),
    [comp.upgrades_lp1_off, comp.upgrades_end_off, empty],
    [comp.skills_off, comp.skills_end_off, empty],
  ];
  if (changes.some(([a, b]) => a == null || b == null)) throw new Error(`${comp.name}: build fields not located`);
  if (refund && !refundSkipped) changes.push(num(comp.ap_off, comp.ap, newAp));
  for (const [a, b, bytes] of changes.sort((x, y) => y[0] - x[0])) body = spliceBytes(body, a, b, bytes);
  return { body, refund, refundSkipped, newAp: refundSkipped ? comp.ap : newAp };
}

export const baseClassOf = kind => BASE_CLASS.get(kind);

// Empty every equipment slot that can safely be emptied (later slots first,
// so earlier offsets stay valid). Returns what was cleared and what was kept.
export function clearCompanionEquipment(body, comp) {
  const cleared = [], kept = [];
  for (const sl of [...comp.slots].sort((a, b) => b.start_off - a.start_off)) {
    if (sl.kind !== 'new') continue;
    if (slotBlocked(comp, sl)) { kept.unshift(sl.slot); continue; }
    body = spliceBytes(body, sl.start_off, sl.next_off, new Uint8Array([0x00]));
    cleared.unshift(`${sl.slot} (${sl.item_kind})`);
  }
  return { body, cleared, kept };
}

// =========================================================
//  EQUIPMENT
// =========================================================
export function patchEquipmentInt(body, slot, field, newVal) {
  const off = slot[`${field}_off`];
  if (off == null) return { ok: false, reason: `${slot.slot}.${field}: not available for ${slot.subclass}` };
  const range = field === 'quality' ? LIMITS.itemQuality : LIMITS.itemLevel;
  if (!inRange(newVal, range)) return { ok: false, reason: `${slot.slot}.${field}: ${newVal} out of range` };
  return { ok: true, body: setVarint(body, off, slot[field], newVal) };
}

export const rewriteEquipmentKind = (body, slot, newKind) =>
  spliceBytes(body, slot.kind_off, slot.kind_end_off, encodeString(newKind));

// =========================================================
//  TRAITS + PROFESSIONS
// =========================================================
// Change an array's element count (the count precedes the elements, so callers
// splice elements first and the count last).
function setCount(body, off, delta) {
  const [np1] = readVarint(body, off);
  return setVarint(body, off, np1, np1 + delta);
}

// Why a trait entry can't be removed from this unit, or null.
export function traitRemovalBlocker(comp, t) {
  if (t.isRef) return null;                                   // a bare reference: the trait lives elsewhere
  const b = removalBlocker(comp.model, t.start_off, t.next_off);
  if (!b) return null;
  return b.obj.cls === 'st.Unit' ? 'it holds another unit that is referenced elsewhere'
    : 'the trait is referenced elsewhere in the save';
}

export function removeTrait(body, comp, traitKind) {
  const post = comp.post;
  const t = post.traits.find(x => x.kind === 'new' && x.trait_kind === traitKind);
  if (!t) throw new Error(`${comp.name}: trait '${traitKind}' not present`);
  const why = traitRemovalBlocker(comp, t);
  if (why) throw new Error(`${comp.name}: can't remove '${traitKind}' — ${why}`);
  body = spliceBytes(body, t.start_off, t.next_off, new Uint8Array(0));
  return setCount(body, post.traits_lp1_off, -1);
}

function encodeTrait(uid, traitKind) {
  return concatBytes([
    encodeVarint(uid),
    clidBytes(UNIT_TRAIT_CLID),
    new Uint8Array([0x01]),                    // persist = None
    encodeString(traitKind),
    new Uint8Array([0x00, 0x00, 0x00, 0x00]),  // level=0, xp=0, hidden=null, target=null
  ]);
}

export function addTrait(body, comp, traitKind) {
  const post = comp.post;
  if (post.traits.some(t => t.kind === 'new' && t.trait_kind === traitKind))
    throw new Error(`${comp.name}: trait '${traitKind}' already present`);
  if (post.declaredTraits >= LIMITS.traitEntries) throw new Error(`${comp.name}: more than ${LIMITS.traitEntries} traits`);
  const uid = nextUid(comp.model);
  const blob = encodeTrait(uid, traitKind);
  body = spliceBytes(body, post.traits_end_off, post.traits_end_off, blob);
  return { body: setCount(body, post.traits_lp1_off, +1), uid, size: blob.length };
}

// =========================================================
//  SUBCLASSES (lycanthrope form, horseman) AND STATUSES
// =========================================================
const WEREWOLF_CLID = '3f85';                                   // st.unit.UnitClassDataWerewolf
const HORSEMAN_CLID = '2a7a';                                   // st.unit.UnitClassDataHorseman
const PROGRESS_GOALS_CLID = 'd0d3';                             // st.unit.ClassProgressGoals
// Lycanthrope form → the gene status the game derives it from
// (st.Unit.ensureWerewolfClass reads the gene's refUnitClass).
export const WEREWOLF_GENES = { Werewolf: 'WerewolfGeneGamma', WerewolfBear: 'WerewolfGeneBeta' };

function subclassSlot(comp, name) {
  const s = comp.sub?.[name];
  if (!s || s.off == null) throw new Error(`${comp.name}: this save has no ${name} class data`);
  return s;
}

// Why a unit's subclass can't be taken away, or null: its data must not hold
// anything the rest of the save refers to (a mount, a running goal).
export function subclassRemovalBlocker(comp, name) {
  const s = comp.sub?.[name];
  if (!s?.obj) return null;
  if (!s.isDef) return null;                                    // a bare reference: nothing is dropped
  // A running horseman goal is cancelled along with the class, so the goal
  // list's entry for it doesn't count.
  let skip = new Set();
  if (name === 'horseman' && s.goal_uid) {
    try { skip = new Set(horsemanGoalPlan(comp).listed.map(e => e.start)); } catch (e) { return e.message; }
  }
  const m = comp.model;
  // A horse stored in mount / lastMount is moved out first (clearMounts), so
  // only what comes before those two fields counts.
  const mountsAt = name === 'horseman' ? fieldOff(s.obj, 'mount') ?? s.end : s.end;
  for (const o of objectsIn(m, s.off, mountsAt))
    if ((m.refs.get(o.uid) || []).some(([a]) => (a < s.off || a >= s.end) && !skip.has(a)))
      return 'its data is referenced elsewhere in the save';
  return null;
}

// Point the reference field `fieldName` of object #objUid at #newUid (0 =
// null). hxbit writes an object in full where it first occurs and as a bare
// uid afterwards, so this may have to move a definition: out of the field
// (to the object's next occurrence) when the field held it, or into the
// field when the new target is first written further on.
function writeRef(body, objUid, fieldName, newUid) {
  const m = buildModel(body);
  const o = m.defs.get(objUid);
  const off = o && fieldOff(o, fieldName);
  if (off == null) throw new Error(`#${objUid} has no ${fieldName}`);
  const r = refAt(m, off);
  if (r.uid === newUid) return body;
  const inside = (x, d) => x >= d.start && x < d.end;
  if (r.def) {
    const d = r.def;
    const next = (m.refs.get(d.uid) || []).filter(([a]) => a >= d.end).sort((x, y) => x[0] - y[0])[0];
    if (!next) throw new Error(`#${d.uid} is stored nowhere else in the save`);
    for (const n of objectsIn(m, d.start, d.end))
      if (n !== d && (m.refs.get(n.uid) || []).some(([a]) => a >= d.end && a < next[0]))
        throw new Error(`#${d.uid} can't be moved: part of it is used before its next occurrence`);
    const moved = concatBytes([body.slice(0, off), new Uint8Array([0x00]), body.slice(d.end, next[0]), body.slice(d.start, d.end), body.slice(next[1])]);
    return writeRef(moved, objUid, fieldName, newUid);
  }
  if (!newUid) return spliceBytes(body, off, r.end, new Uint8Array([0x00]));
  const t = m.defs.get(newUid);
  if (!t) throw new Error(`#${newUid} is not in the save`);
  if (t.start < off) return spliceBytes(body, off, r.end, encodeVarint(newUid));
  for (const [uid, ranges] of m.refs) {
    const d = m.defs.get(uid);
    if (d && d.start >= off && !inside(d.start, t) && ranges.some(([a]) => inside(a, t)))
      throw new Error(`#${newUid} can't be moved: it uses #${uid}, which is stored between the two places`);
  }
  return concatBytes([body.slice(0, off), body.slice(t.start, t.end), body.slice(r.end, t.start), encodeVarint(newUid), body.slice(t.end)]);
}

// Put the horseman on a horse (a party unit's uid) or on foot (null), as
// st.unit.UnitClassDataHorseman.setMount does: whoever rode that horse
// dismounts, `mount` is set, and `lastMount` follows when there is a horse.
export function setMount(body, comp, horseUid) {
  const h = subclassSlot(comp, 'horseman');
  if (!h.obj) throw new Error(`${comp.name}: no horseman class`);
  const m = comp.model;
  if (horseUid) {
    if (m.defs.get(horseUid)?.cls !== 'st.Unit') throw new Error(`${comp.name}: #${horseUid} is not a unit`);
    for (const o of m.byClass.get(h.obj.cls) || [])
      if (o.uid !== h.obj.uid && refAt(m, fieldOff(o, 'mount')).uid === horseUid) body = writeRef(body, o.uid, 'mount', 0);
  }
  body = writeRef(body, h.obj.uid, 'mount', horseUid || 0);
  return horseUid ? writeRef(body, h.obj.uid, 'lastMount', horseUid) : body;
}
// Forget both the mount and the last mount (before the class is removed).
export function clearMounts(body, comp) {
  const h = subclassSlot(comp, 'horseman');
  return writeRef(writeRef(body, h.obj.uid, 'mount', 0), h.obj.uid, 'lastMount', 0);
}

// Set a trait's level (0-based; levelled traits such as the horses').
export function setTraitLevel(body, comp, traitKind, level) {
  const t = comp.post.traits.find(x => x.kind === 'new' && x.trait_kind === traitKind);
  if (!t) throw new Error(`${comp.name}: no trait '${traitKind}'`);
  return spliceBytes(body, t.level_off, t.xp_off, encodeVarint(level));
}

function clearSubclass(body, comp, name) {
  const s = subclassSlot(comp, name);
  const why = subclassRemovalBlocker(comp, name);
  if (why) throw new Error(`${comp.name}: can't remove the ${name} class — ${why}`);
  return spliceBytes(body, s.off, s.end, new Uint8Array([0x00]));
}

// Give the unit the plague-ridden class data the way st.Unit.ensurePlaguedClass
// does, or take it away. The class must be in the save's class table first
// (registerPlaguedClass). It only becomes the unit's active class while the
// unit carries the Plagued_Madness status.
export const PLAGUED_KIND = 'Plagueridden', PLAGUED_STATUS = 'Plagued_Madness';
export function setPlaguedClass(body, comp, on) {
  const s = subclassSlot(comp, 'plagued');
  if (!on) return { body: clearSubclass(body, comp, 'plagued') };
  if (s.obj) throw new Error(`${comp.name}: already has a plagued class`);
  if (!comp.model.header.schemas.has(PLAGUED_CLASS)) throw new Error(`${comp.name}: the plagued class isn't registered in this save`);
  const uid = nextUid(comp.model);
  const clid = clidOf(PLAGUED_CLASS);
  const blob = concatBytes([encodeVarint(uid), new Uint8Array([clid >> 8, clid & 0xFF]), encodeVarint(comp.uid), encodeString(PLAGUED_KIND)]);
  return { body: spliceBytes(body, s.off, s.end, blob), uid };
}

// Set, change (kind) or remove (null) the unit's lycanthrope class data.
export function setWerewolfClass(body, comp, kind) {
  const s = subclassSlot(comp, 'werewolf');
  if (kind == null) return { body: clearSubclass(body, comp, 'werewolf') };
  if (!WEREWOLF_GENES[kind]) throw new Error(`${comp.name}: '${kind}' is not a lycanthrope form`);
  if (s.obj) return { body: spliceBytes(body, s.kind_off, s.kind_end_off, encodeString(kind)) };
  if (!s.canAdd) throw new Error(`${comp.name}: this save holds no lycanthrope to model the data on`);
  const uid = nextUid(comp.model);
  const blob = concatBytes([encodeVarint(uid), clidBytes(WEREWOLF_CLID), encodeVarint(comp.uid), encodeString(kind)]);
  return { body: spliceBytes(body, s.off, s.end, blob), uid };
}

// Give the unit the Horseman class the way st.Unit.ensureHorseman does (no
// skill unlocked, no goal, no mount), or take it away.
export function setHorsemanClass(body, comp, on) {
  const s = subclassSlot(comp, 'horseman');
  if (!on) return { body: clearSubclass(body, comp, 'horseman') };
  if (s.obj) throw new Error(`${comp.name}: already has a horseman class`);
  if (!s.canAdd) throw new Error(`${comp.name}: this save holds no horseman to model the data on`);
  const uid = nextUid(comp.model), progress = uid + 1;
  const blob = concatBytes([
    encodeVarint(uid), clidBytes(HORSEMAN_CLID), encodeVarint(comp.uid), encodeString('Horseman'),
    encodeVarint(progress), clidBytes(PROGRESS_GOALS_CLID), encodeVarint(uid),
    new Uint8Array([0x01, 0x01, 0x00, 0x00]),                  // unlockedSkills=[], activeSkills=[], selectedSkill=null, currentGoal=null
    new Uint8Array([0x00, 0x00]),                              // mount=null, lastMount=null
  ]);
  return { body: spliceBytes(body, s.off, s.end, blob), uid };
}

// What cancelling the horseman's running goal has to touch: the goal held in
// its progress (currentGoal) and the goal's entry in each st.player.GoalManager
// list — the save's only other references to it. Throws when anything else
// points at the goal or at something stored inside it.
function horsemanGoalPlan(comp) {
  const h = subclassSlot(comp, 'horseman'), m = comp.model;
  if (!h.goal_uid) throw new Error(`${comp.name}: no horseman goal in progress`);
  const inGoal = a => a >= h.goal_off && a < h.goal_end_off;
  const listed = [];                                            // { start, end, count_off } per goal-list entry
  for (const gm of m.byClass.get('st.player.GoalManager') || []) {
    const off = fieldOff(gm, 'goals');
    if (off == null) continue;
    for (const it of refArray(m, off).items) if (it.uid === h.goal_uid) listed.push({ start: it.start, end: it.end, count_off: off });
  }
  const inList = a => listed.some(e => a >= e.start && a < e.end);
  const spans = [[h.goal_off, h.goal_end_off], ...listed.map(e => [e.start, e.end])];
  for (const [a, b] of spans) for (const o of objectsIn(m, a, b))
    for (const [at] of m.refs.get(o.uid) || []) if (!inGoal(at) && !inList(at)) {
      const where = locate(m, at);
      throw new Error(`the goal is also used by ${where ? `${where.obj.cls.replace(/^st\./, '')}.${where.field}` : 'another part of the save'}`);
    }
  for (const [at] of m.refs.get(h.goal_uid) || []) if (!inGoal(at) && !inList(at)) throw new Error('the goal is referenced outside the goal list');
  return { h, listed };
}

// Cancel the goal in progress: drop it from the goal list(s), then clear the
// progress's currentGoal and selectedSkill (st.unit.ClassProgressGoals.onRemoved).
export function cancelHorsemanGoal(body, comp) {
  let plan;
  try { plan = horsemanGoalPlan(comp); } catch (e) { throw new Error(`${comp.name}: can't cancel the horseman goal — ${e.message}`); }
  const { h, listed } = plan;
  const edits = [
    { start: h.goal_off, end: h.goal_end_off, bytes: new Uint8Array([0x00]) },
    { start: h.target_off, end: h.target_end_off, bytes: encodeString(null) },
    ...listed.map(e => ({ start: e.start, end: e.end, bytes: new Uint8Array(0) })),
  ];
  for (const off of new Set(listed.map(e => e.count_off))) {
    const [np1, after] = readVarint(body, off);
    edits.push({ start: off, end: after, bytes: encodeVarint(np1 - listed.filter(e => e.count_off === off).length) });
  }
  for (const e of edits.sort((a, b) => b.start - a.start)) body = spliceBytes(body, e.start, e.end, e.bytes);
  return { body };
}

const encodeStrings = list => concatBytes([encodeVarint(list.length + 1), ...list.map(encodeString)]);

// Set which horseman skills are unlocked and which is in use per tree row —
// what st.unit.ClassProgressGoals.onGoalComplete records. A goal in progress
// is left alone.
export function setHorsemanSkills(body, comp, unlocked, active) {
  const h = subclassSlot(comp, 'horseman');
  if (!h.obj || h.unlocked_off == null) throw new Error(`${comp.name}: no horseman class`);
  for (const s of [...unlocked, ...active]) if (!looksLikeSkill(s)) throw new Error(`${comp.name}: '${s}' is not a skill id`);
  const stray = active.find(s => !unlocked.includes(s));
  if (stray) throw new Error(`${comp.name}: horseman skill ${stray} can't be active without being unlocked`);
  body = spliceBytes(body, h.active_off, h.active_end_off, encodeStrings(active));      // later field first
  return spliceBytes(body, h.unlocked_off, h.unlocked_end_off, encodeStrings(unlocked));
}

// A skill's level in Unit.skillLevels: 1 is the default (no entry), 2 an upgraded skill.
export function setSkillLevel(body, comp, skill, level) {
  if (comp.skillLevels_off == null) throw new Error(`${comp.name}: skill levels not located`);
  if (!looksLikeSkill(skill) || !inRange(level, [1, 9])) throw new Error(`${comp.name}: bad skill level ${skill}=${level}`);
  const map = { ...comp.skillLevels };
  if (level === 1) delete map[skill]; else map[skill] = level;
  const entries = Object.entries(map);
  const blob = concatBytes([encodeVarint(entries.length + 1), ...entries.flatMap(([k, v]) => [encodeString(k), encodeVarint(v)])]);
  return spliceBytes(body, comp.skillLevels_off, comp.skillLevels_end_off, blob);
}

// st.Status is final (no class id on the wire): unit, kind, count,
// tempCount, sources, cancelCount.
export function addStatus(body, comp, kind) {
  if (comp.status_off == null) throw new Error(`${comp.name}: statuses not located`);
  if (comp.statuses.some(s => s.kind === kind)) throw new Error(`${comp.name}: status '${kind}' already present`);
  const uid = nextUid(comp.model);
  const blob = concatBytes([encodeVarint(uid), encodeVarint(comp.uid), encodeString(kind), new Uint8Array([0x01, 0x00, 0x01, 0x01])]);
  const [np1, first] = readVarint(body, comp.status_off);
  if (np1 === 0) throw new Error(`${comp.name}: the status list is null`);
  const end = comp.statuses.length ? comp.statuses[comp.statuses.length - 1].next_off : first;
  body = spliceBytes(body, end, end, blob);
  return { body: setCount(body, comp.status_off, +1), uid };
}

export function removeStatus(body, comp, kind) {
  const s = comp.statuses.find(x => x.kind === kind);
  if (!s) throw new Error(`${comp.name}: status '${kind}' not present`);
  if (!s.isRef && removalBlocker(comp.model, s.start_off, s.next_off)) throw new Error(`${comp.name}: status '${kind}' is referenced elsewhere in the save`);
  body = spliceBytes(body, s.start_off, s.next_off, new Uint8Array(0));
  return { body: setCount(body, comp.status_off, -1) };
}

// =========================================================
//  ADDING A UNIT (a copy of a party animal)
// =========================================================
// Why a unit can't be copied, or null. The copy is the unit's own bytes with
// fresh uids, so nothing stored inside it may be shared with the rest of the
// save, and it must not hold another unit.
export function copyBlocker(comp) {
  const m = comp.model, u = comp.obj;
  if (!comp.roster) return 'not on the roster';
  if (!m.root || fieldOff(m.root, 'persistStates') == null) return 'this save layout is not supported';
  for (const o of objectsIn(m, u.start, u.end)) {
    if (o === u) continue;
    if (o.cls === 'st.Unit') return 'it holds another unit';
    if ((m.refs.get(o.uid) || []).some(([a]) => a < u.start || a >= u.end)) return `its ${o.cls.replace(/^.*\./, '')} is used elsewhere in the save`;
  }
  return null;
}

// Add a copy of a roster unit to the party, the way ent.BasePlayer.recruitUnit
// registers a unit: in the roster (Player.allUnits), in the UI unit order and
// in the world's persistent states. It gets no camp spot; like a unit sent to
// the reserve (flag CampReserve) it waits there until placed in-game.
export function copyUnit(body, comp, name = null) {
  const why = copyBlocker(comp);
  if (why) throw new Error(`${comp.name}: can't be copied — ${why}`);
  const m = comp.model, u = comp.obj;
  // every object inside gets a fresh uid, at its definition and wherever the unit refers to it
  const remap = new Map();
  let next = nextUid(m);
  for (const o of objectsIn(m, u.start, u.end)) remap.set(o.uid, next++);
  const patches = [];                                           // [start, end, bytes] within the unit
  for (const [old, uid] of remap) {
    const o = m.defs.get(old);
    patches.push([o.start, readVarint(body, o.start)[1], encodeVarint(uid)]);
    for (const [a, e] of m.refs.get(old) || []) if (a >= u.start && a < u.end) patches.push([a, e, encodeVarint(uid)]);
  }
  const flagsOff = fieldOff(u, 'flags');
  const [flags, flagsEnd] = readVarint(body, flagsOff);
  patches.push([flagsOff, flagsEnd, encodeVarint(flags | (1 << UNIT_FLAG_BITS.CampReserve))]);
  if (name != null && name !== comp.name) patches.push([fieldOff(u, 'name'), fieldEnd(u, 'name'), encodeString(name)]);
  patches.sort((x, y) => x[0] - y[0]);
  const parts = [];
  let at = u.start;
  for (const [a, e, bytes] of patches) { parts.push(body.slice(at, a), bytes); at = e; }
  parts.push(body.slice(at, u.end));
  const blob = concatBytes(parts), uid = remap.get(u.uid), ref = encodeVarint(uid);

  // Insertions, last position first so earlier offsets stay valid.
  const inserts = [];                                           // [count offset, insert offset, bytes]
  const roster = refArray(m, fieldOff(m.player, 'allUnits'));
  inserts.push([fieldOff(m.player, 'allUnits'), roster.end, blob]);
  const prefsOff = fieldOff(m.player, 'uiPrefs');
  const order = prefsOff == null ? null : objFields(m, prefsOff, fieldType(m, m.player, 'uiPrefs')).fields?.orderedUnits;
  if (order != null) inserts.push([order, refArray(m, order).end, ref]);
  const states = refArray(m, fieldOff(m.root, 'persistStates'));
  if (states.items.some(it => it.uid === u.uid)) inserts.push([fieldOff(m.root, 'persistStates'), states.end, ref]);
  inserts.sort((x, y) => y[1] - x[1]);
  if (inserts.at(-1)[2] !== blob) throw new Error(`${comp.name}: can't be copied — the roster is not stored first in this save`);
  for (const [countOff, insertOff, bytes] of inserts) {
    body = spliceBytes(body, insertOff, insertOff, bytes);
    body = setCount(body, countOff, +1);
  }
  return { body, uid };
}

// Profession level lives in the trait's level and/or jobsLevel[name].
export function patchProfession(body, comp, name, level) {
  const post = comp.post;
  if (!post) return { ok: false, reason: `${comp.name}: traits not located` };
  if (!inRange(level, LIMITS.jobLevel)) return { ok: false, reason: `${comp.name}.${name}: ${level} out of range` };
  const trait = post.traits.find(t => t.kind === 'new' && t.trait_kind === name);
  const jl = post.jobsLevel.find(j => j.job === name);
  if (!trait && !jl) return { ok: false, reason: `${comp.name}: profession '${name}' not found` };
  // jobsLevel comes after the trait, so rewrite it first: a size change
  // there doesn't move the trait's offset.
  const targets = [trait && [trait.level, trait.level_off], jl && [jl.level, jl.level_off]]
    .filter(Boolean).sort((a, b) => b[1] - a[1]);
  for (const [cur, off] of targets) body = setVarint(body, off, cur, level);
  return { ok: true, body, old: jl?.level ?? trait.level };
}

// =========================================================
//  PROFESSION (st.Unit.job / jobsLevel)
// =========================================================
// jobsLevel: Map<String,Int> — the level reached in each profession the unit
// has had. Set one entry, appending it when missing (a null map becomes a
// one-entry map).
export function setJobLevel(body, comp, job, level) {
  const post = comp.post;
  if (!inRange(level, LIMITS.jobLevel)) throw new Error(`${comp.name}.${job}: level ${level} out of range`);
  const e = post.jobsLevel.find(j => j.job === job);
  if (e) return e.level === level ? body : setVarint(body, e.level_off, e.level, level);
  body = spliceBytes(body, post.jl_end_off, post.jl_end_off, concatBytes([encodeString(job), encodeVarint(level)]));
  const [np1] = readVarint(body, post.jl_lp1_off);
  return setVarint(body, post.jl_lp1_off, np1, np1 === 0 ? 2 : np1 + 1);
}

// Point st.Unit.job at one of the unit's traits (by uid). The trait list
// comes before job, so the trait is already defined and job holds its uid.
export function setJobRef(body, comp, uid) {
  if (!comp.post.traits.some(t => t.uid === uid)) throw new Error(`${comp.name}: trait #${uid} is not one of the unit's traits`);
  return spliceBytes(body, comp.job_off, comp.job_end_off, encodeVarint(uid));
}

// Turn the unit's job trait into another profession in place (references to
// the trait stay valid): kind → newJob, level → `level`, xp → 0. Fields are
// rewritten back to front so earlier offsets stay valid.
export function rewriteJobTrait(body, comp, newJob, level) {
  const t = comp.job_obj;
  if (!t) throw new Error(`${comp.name}: no profession to change`);
  const m = comp.model;
  const xpOff = fieldOff(t, 'xp'), lvOff = fieldOff(t, 'level'), kindOff = fieldOff(t, 'kind');
  if (!(kindOff < lvOff && lvOff < xpOff)) throw new Error(`${comp.name}: unexpected trait layout`);
  body = setVarint(body, xpOff, int(m, xpOff), 0);
  body = setVarint(body, lvOff, int(m, lvOff), level);
  return spliceBytes(body, kindOff, fieldEnd(t, 'kind'), encodeString(newJob));
}

// =========================================================
//  ROSTER REMOVAL
// =========================================================
// Drop the unit's entry from ent.Player.allUnits. Refused when anything else
// in the save still refers to the unit.
export function removeUnit(body, comp) {
  const why = rosterRemovalBlocker(comp);
  if (why) throw new Error(`${comp.name}: can't remove — ${why}`);
  const m = comp.model;
  body = spliceBytes(body, comp.roster.start, comp.roster.end, new Uint8Array(0));
  return setCount(body, fieldOff(m.player, 'allUnits'), -1);
}

// =========================================================
//  EQUIP / UNEQUIP
// =========================================================
// Put a brand-new item into an empty equipment slot.
export function equipNewItem(body, comp, slotName, kind, { level = 1, quality = 0 } = {}) {
  const s = comp.slots.find(x => x.slot === slotName);
  if (!s) throw new Error(`${comp.name}.${slotName}: slot not located`);
  if (s.kind !== 'null') throw new Error(`${comp.name}.${slotName}: slot is not empty`);
  // The game leaves no off-hand slot next to a two-handed weapon.
  if (slotName === 'left' && !leftTypesFor(comp)) throw new Error(`${comp.name}.left: a two-handed weapon is equipped, the off-hand can't take an item`);
  const subclass = itemSubclassFor(kind);
  if (!subclass) throw new Error(`${kind}: this item kind can't be created`);
  const uid = nextUid(comp.model);
  return { body: spliceBytes(body, s.start_off, s.next_off, encodeNewItem(comp.model, uid, kind, subclass, { level, quality })), uid };
}

// Why an equipped item can't be taken off, or null. A slot holding a bare
// reference can always be emptied; one holding the item's definition can't
// if the item is referenced elsewhere (it would be dropped from the save).
export function slotBlocked(comp, s) {
  if (s.kind !== 'new' || s.isRef) return null;
  return removalBlocker(comp.model, s.start_off, s.next_off) ? 'the item is referenced elsewhere in the save' : null;
}

export function unequipItem(body, comp, slotName) {
  const s = comp.slots.find(x => x.slot === slotName);
  if (!s || s.kind !== 'new') throw new Error(`${comp.name}.${slotName}: no item to remove`);
  const why = slotBlocked(comp, s);
  if (why) throw new Error(`${comp.name}.${slotName}: ${why} — removal refused`);
  return spliceBytes(body, s.start_off, s.next_off, new Uint8Array([0x00]));
}
