// st.Unit mutations. In-place edits mutate `body` and return { ok, reason };
// splicing edits return a new body (offsets in `comp` are stale afterwards,
// so callers must re-enumerate).

import {
  clidBytes, concatBytes, encodeString, encodeVarint, findAll, indexOfBytes, readVarint, spliceBytes,
  varintWidth, viewOf, writeVarintInPlace,
} from '../codec.js';
import { BASE_CLASS, PERSONALITY_VALUES, itemSubclassFor } from '../catalog.js';
import { encodeNewItem, uidReferencedElsewhere } from './inventory.js';
import { LIMITS } from '../limits.js';
import {
  ITEM_CLIDS, UNIT_TRAIT_CLID, findAllunitsArray, looksLikeSkill, rosterRemovalBlocker, unitUidStart,
} from './unit.js';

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
  const cur = comp[field];
  if (varintWidth(cur) !== varintWidth(newVal)) return { ok: false, reason:
    `${comp.name}.${field}: ${cur} → ${newVal} would change the stored width — refused` };
  writeVarintInPlace(body, comp[`${field}_off`], newVal);
  return { ok: true };
}

export function patchCompanionRank(body, comp, newRank) {
  if (!inRange(newRank, [0, 3])) return { ok: false, reason: `${comp.name}.rank: ${newRank} out of range` };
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

export function setUnitPersonality(body, comp, newValue) {
  if (!PERSONALITY_VALUES.includes(newValue)) throw new Error(`unknown personality '${newValue}'`);
  if (comp.personality_off == null)
    throw new Error(`${comp.name}: has no personality to change (adding one isn't supported)`);
  const oldLen = encodeString(comp.personality).length;
  return spliceBytes(body, comp.personality_off, comp.personality_off + oldLen, encodeString(newValue));
}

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

// learntSkills — PArray<String> right after upgrades. Rewritten whole.
export function setLearntSkills(body, comp, skills) {
  if (comp.upgrades_end_off == null || comp.skills_end_off == null)
    throw new Error(`${comp.name}: learnt skills not located`);
  if (skills.length > LIMITS.skillEntries) throw new Error(`${comp.name}: more than ${LIMITS.skillEntries} skills`);
  const bad = skills.find(s => !looksLikeSkill(s));
  if (bad) throw new Error(`${comp.name}: '${bad}' is not a valid skill id`);
  const blob = concatBytes([encodeVarint(skills.length + 1), ...skills.map(encodeString)]);
  return spliceBytes(body, comp.upgrades_end_off, comp.skills_end_off, blob);
}

// =========================================================
//  RESET BUILD (in-game respec)
// =========================================================
// Refund usedAp + usedUpg into aptitude, zero both counters, wipe upgrades
// and learntSkills. The in-place writes land before the splice so their
// offsets are still valid. The refund is skipped when the new aptitude
// would change width or leave the parser's range.
export function resetCompanionBuild(body, comp) {
  if (comp.upgrades_lp1_off == null || comp.skills_end_off == null)
    throw new Error(`${comp.name}: upgrades/learntSkills not located`);
  const refund = comp.usedAp + comp.usedUpg;
  const newAp = comp.ap + refund;
  const refundSkipped = refund > 0 &&
    (varintWidth(newAp) !== varintWidth(comp.ap) || !inRange(newAp, LIMITS.unitAptitude));
  if (refund && !refundSkipped) writeVarintInPlace(body, comp.ap_off, newAp);
  body[comp.usedAp_off] = 0;    // both ≤ 100, so always one byte
  body[comp.usedUpg_off] = 0;
  return {
    body: spliceBytes(body, comp.upgrades_lp1_off, comp.skills_end_off, new Uint8Array([0x01, 0x01])),
    refund, refundSkipped, newAp: refundSkipped ? comp.ap : newAp,
  };
}

export const baseClassOf = kind => BASE_CLASS.get(kind);

// Null every inline equipment slot. Reverse order so earlier offsets stay
// valid while later slots are spliced.
export function clearCompanionEquipment(body, comp) {
  const cleared = [];
  for (const s of [...comp.slots].reverse()) {
    if (s.kind !== 'new') continue;
    body = spliceBytes(body, s.start_off, s.next_off, new Uint8Array([0x00]));
    cleared.unshift(`${s.slot} (${s.item_kind})`);
  }
  return { body, cleared };
}

// =========================================================
//  EQUIPMENT
// =========================================================
export function patchEquipmentInt(body, slot, field, newVal) {
  const off = slot[`${field}_off`];
  if (off == null) return { ok: false, reason: `${slot.slot}.${field}: not available for ${slot.subclass}` };
  const range = field === 'quality' ? LIMITS.itemQuality : LIMITS.itemLevel;
  if (!inRange(newVal, range)) return { ok: false, reason: `${slot.slot}.${field}: ${newVal} out of range` };
  if (varintWidth(slot[field]) !== varintWidth(newVal)) return { ok: false, reason:
    `${slot.slot}.${field}: ${slot[field]} → ${newVal} would change the stored width — refused` };
  writeVarintInPlace(body, off, newVal);
  return { ok: true };
}

export const rewriteEquipmentKind = (body, slot, newKind) =>
  spliceBytes(body, slot.kind_off, slot.kind_end_off, encodeString(newKind));

// =========================================================
//  TRAITS + PROFESSIONS
// =========================================================
function writeTraitCount(body, post, delta) {
  const [n_p1] = readVarint(body, post.traits_lp1_off);
  const next = n_p1 + delta;
  if (next - 1 > LIMITS.traitEntries) throw new Error(`more than ${LIMITS.traitEntries} traits`);
  if (varintWidth(next) !== varintWidth(n_p1)) throw new Error('trait count would change width');
  writeVarintInPlace(body, post.traits_lp1_off, next);
}

export function removeTrait(body, comp, traitKind) {
  const post = comp.post;
  if (!post) throw new Error(`${comp.name}: traits not located`);
  const t = post.traits.find(x => x.kind === 'new' && x.trait_kind === traitKind);
  if (!t) throw new Error(`${comp.name}: trait '${traitKind}' not present`);
  if (t.hasEmbeddedUnit) throw new Error(`${comp.name}: '${traitKind}' links to another unit — removal refused`);
  writeTraitCount(body, post, -1);   // count precedes the trait: offsets stay valid
  return spliceBytes(body, t.start_off, t.next_off, new Uint8Array(0));
}

// Largest uid preceding a known class CLID. New objects get max + 1.
const UID_CLIDS = [...ITEM_CLIDS.keys(), UNIT_TRAIT_CLID, '916a', '35fd', '7f80', '35a3'].map(clidBytes);
export function maxObservedUid(body) {
  const view = viewOf(body);
  let maxUid = 0;
  for (const clid of UID_CLIDS) {
    for (const o of findAll(body, clid)) {
      let uid;
      if (o >= 5 && body[o - 5] === 0x80) uid = view.getInt32(o - 4, true);
      else if (o >= 1 && body[o - 1] < 0x80) uid = body[o - 1];
      else continue;
      if (uid > maxUid) maxUid = uid;
    }
  }
  return maxUid;
}

// For a partially parsed trait list: does a new st.UnitTrait with this kind
// appear in the unreadable region? Conservative — the region also holds the
// linked unit's own traits, so a hit there refuses too.
export function hiddenTraitMayExist(body, post, traitKind) {
  const name = encodeString(traitKind);
  const pat = concatBytes([clidBytes(UNIT_TRAIT_CLID), new Uint8Array([0x01]), name]);
  return indexOfBytes(body, pat, post.insertAt, Math.min(body.length, post.insertAt + 200_000)) >= 0;
}

function encodeTraitRef(uid, traitKind) {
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
  if (!post) throw new Error(`${comp.name}: traits not located`);
  if (post.traits.some(t => t.kind === 'new' && t.trait_kind === traitKind))
    throw new Error(`${comp.name}: trait '${traitKind}' already present`);
  if (post.partial && hiddenTraitMayExist(body, post, traitKind))
    throw new Error(`${comp.name}: may already have '${traitKind}' among the traits after the linked unit, which can't be read — adding refused`);
  const uid = maxObservedUid(body) + 1;
  if (uid > 0x7fffffff - 1) throw new Error('no free object uid available');
  const blob = encodeTraitRef(uid, traitKind);
  // Insert before an embedded-unit trait so it stays last (its end is found
  // by job/jobsLevel/crewJob following it), or at the first uncertain trait
  // of a partially parsed list.
  const embedded = post.traits.find(t => t.hasEmbeddedUnit);
  const at = post.partial ? post.insertAt : embedded ? embedded.start_off : post.traits_end_off;
  writeTraitCount(body, post, +1);
  return { body: spliceBytes(body, at, at, blob), uid, size: blob.length };
}

// Profession level lives in the trait's level and/or jobsLevel[name].
export function patchProfession(body, comp, name, level) {
  const post = comp.post;
  if (!post) return { ok: false, reason: `${comp.name}: traits not located` };
  if (!inRange(level, LIMITS.jobLevel)) return { ok: false, reason: `${comp.name}.${name}: ${level} out of range` };
  const trait = post.traits.find(t => t.kind === 'new' && t.trait_kind === name);
  const jl = post.jobsLevel.find(j => j.job === name);
  if (!trait && !jl) return { ok: false, reason: `${comp.name}: profession '${name}' not found` };
  const targets = [trait && [trait.level, trait.level_off], jl && [jl.level, jl.level_off]].filter(Boolean);
  if (targets.some(([cur]) => varintWidth(cur) !== varintWidth(level)))
    return { ok: false, reason: `${comp.name}.${name}: width change refused` };
  for (const [, off] of targets) writeVarintInPlace(body, off, level);
  return { ok: true, old: jl?.level ?? trait.level };
}

// =========================================================
//  ROSTER REMOVAL
// =========================================================
// Splice the unit out of allUnits and decrement the length prefix. A unit
// ends exactly where the next unit's uid begins.
export function removeUnit(body, comps, comp) {
  const blocker = rosterRemovalBlocker(body, comps, comp);
  if (blocker) throw new Error(`${comp.name}: can't remove — ${blocker}`);
  const arr = findAllunitsArray(body, comps);
  const idx = arr.members.findIndex(m => m.name_off === comp.name_off);
  const start = unitUidStart(body, comp.name_off - 3);
  const end = unitUidStart(body, arr.members[idx + 1].name_off - 3);
  // Unit first: the length prefix precedes it and may change width.
  const out = spliceBytes(body, start, end, new Uint8Array(0));
  return spliceBytes(out, arr.len_off, arr.len_off + arr.len_width, encodeVarint(arr.count));
}

// =========================================================
//  EQUIP / UNEQUIP
// =========================================================
// Put a brand-new item into an empty equipment slot.
export function equipNewItem(body, comp, slotName, kind, { level = 1, quality = 0 } = {}) {
  const s = comp.slots.find(x => x.slot === slotName);
  if (!s) throw new Error(`${comp.name}.${slotName}: slot not located`);
  if (s.kind !== 'null') throw new Error(`${comp.name}.${slotName}: slot is not empty`);
  const subclass = itemSubclassFor(kind);
  if (!subclass) throw new Error(`${kind}: this item kind can't be created`);
  const uid = maxObservedUid(body) + 1;
  if (uid > 0x7fffffff - 1) throw new Error('no free object uid available');
  return { body: spliceBytes(body, s.start_off, s.next_off, encodeNewItem(uid, kind, subclass, { level, quality })), uid };
}

// Empty an equipment slot. The item is dropped from the save, so this is
// refused when its uid is referenced anywhere else.
export function unequipItem(body, comp, slotName) {
  const s = comp.slots.find(x => x.slot === slotName);
  if (!s || s.kind !== 'new') throw new Error(`${comp.name}.${slotName}: no item to remove`);
  if (uidReferencedElsewhere(body, s.uid, s.start_off))
    throw new Error(`${comp.name}.${slotName}: ${s.item_kind} is referenced elsewhere in the save — removal refused`);
  return spliceBytes(body, s.start_off, s.next_off, new Uint8Array([0x00]));
}
