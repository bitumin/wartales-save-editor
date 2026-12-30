// Apply a set of edits to a save body, then re-pack, re-read and verify.
//
// Everything is located through the exact save model (save/model.js). After
// any edit that changes the body's length the model is rebuilt, so later
// edits always see current offsets. Units are identified by their object uid,
// which no edit changes.
//
// edits = {
//   resources:  { [itemKind]: qty },
//   wanted:     { [field]: number|bool },
//   paths:      [{ path, field: 'level'|'xp', val }],
//   talents?:   { add?: [id], remove?: [id] },   (troop talents, Progress.learntMeta)
//   companions: [{ key (uid), name, label, class?, resetBuild?, ints?: {field: v}, rank?,
//                  stats?: {attr: total}, traitAdd?: [], traitRemove?: [],
//                  traitTargets?: {trait: unit uid | 0},
//                  skillAdd?: [], skillRemove?: [], equipKinds?: {slot: kind},
//                  equip?: [{slot, field, val}], professions?: {name: level},
//                  unequip?: [slot], equipAdd?: {slot: {kind, level, quality}},
//                  job?: profession id | null, professionRemove?: [name], flags?, personality?, title?, remove? }],
//   inventory:    [{ inv, slot, name, qty?, level?, quality?, remove? }],   (slot = index in grid)
//   inventoryAdd: [{ inv, kind, qty?, level?, quality? }],
//   options:    { noScaling?: bool },          (game mode; mirrored in the save header)
// }

import { pack, setVarint, unpack } from '../codec.js';
import { PROFESSION_TRAITS, RESOURCE_LABEL, TRAIT_COUNTERPART, UNIT_RANK_NAMES, WEREWOLF_INJECTIONS, isAnimalClass, isMountClass, itemSubclassFor, traitLevelLabel } from '../catalog.js';
import { buildModel } from './model.js';
import { PLAGUED_CLASS, WEREWOLF_CLASS, registerClass, registerPlaguedClass } from './hxbit.js';
import {
  clearSlot, encodeSlotEntry, fillSlot, findInventory, findResources, nextUid, patchSlotQty, stackFor,
} from './inventory.js';
import { partyUnits, sumUpgrades } from './unit.js';
import {
  addTrait, baseClassOf, rewriteJobTrait, removeJobLevel, setJobLevel, setJobRef, clearCompanionEquipment, equipNewItem, patchCompanionInt, patchCompanionRank,
  patchEquipmentInt, patchProfession, removeTrait, removeUnit, resetCompanionBuild, rewriteClass,
  rewriteEquipmentKind, addStatus, removeStatus, setHorsemanClass, setHorsemanSkills, setMount, clearMounts, setTraitLevel, setTraitTarget, cancelHorsemanGoal, setPlaguedClass, PLAGUED_STATUS, setSkillLevel, setWerewolfClass, WEREWOLF_GENES, setLearntSkills, setUnitFlags, setUnitPersonality, setUnitTitle, setUpgradeTotal,
  unequipItem,
} from './unit-edit.js';
import {
  WANTED_FIELDS, findGameOptions, findProgress, findWanted, headerBool, patchHeaderBool, patchPathField,
  patchWantedField, setLearntMeta,
} from './world.js';

const hex = v => `0x${(v >>> 0).toString(16)}`;
const signed = v => `${v >= 0 ? '+' : ''}${v}`;
const titleText = t => t || '(none)';

export function countEdits(e) {
  return Object.keys(e.resources).length + Object.keys(e.wanted).length + e.paths.length
       + e.companions.length + e.inventory.length + (e.inventoryAdd?.length || 0)
       + Object.keys(e.options || {}).length + (e.talents?.add?.length || 0) + (e.talents?.remove?.length || 0);
}

export function applyEdits(srcBody, edits, srcHeader = null) {
  let body = new Uint8Array(srcBody);
  let header = srcHeader;
  let model = null;
  const M = () => (model && model.body === body ? model : (model = buildModel(body)));
  const unitByUid = uid => partyUnits(M()).find(c => c.uid === uid) || null;

  const log = [];
  const ok = msg => log.push({ ok: true, msg });
  const err = msg => log.push({ ok: false, msg });
  // Run one edit: fn returns { ok, reason?, body? } or a new body, or throws.
  const step = (fn, msg) => {
    try {
      const r = fn();
      if (r instanceof Uint8Array) body = r;
      else if (r && r.ok === false) { err(r.reason); return false; }
      else if (r?.body) body = r.body;
      ok(typeof msg === 'function' ? msg(r) : msg);
      return true;
    } catch (e) { err(e.message); return false; }
  };

  // 1. Resources (items of the global inventory).
  for (const [name, val] of Object.entries(edits.resources)) {
    const res = findResources(M()).find(r => r.name === name);
    if (!res) { err(`${RESOURCE_LABEL[name] || name}: not in this save`); continue; }
    step(() => patchSlotQty(body, res.slot, val), `${RESOURCE_LABEL[name] || name}: ${res.value} → ${val}`);
  }

  // 2. Wanted (fixed width, in place).
  for (const [key, val] of Object.entries(edits.wanted)) {
    const w = findWanted(M());
    if (!w) { err('Wanted block not found'); break; }
    step(() => patchWantedField(body, w, key, val), `Wanted.${key}: ${w[key]} → ${val}`);
  }

  // 2b. Game mode. The header copy is what the game's load menu shows.
  if (edits.options?.noScaling != null) {
    const o = findGameOptions(M());
    const mode = v => (v ? 'Region-locked' : 'Adaptive');
    if (!o) err('Game options not found');
    else if (step(() => { body[o.noScaling_off] = edits.options.noScaling ? 1 : 0; }, `Game mode: ${mode(o.noScaling)} → ${mode(edits.options.noScaling)}`) && header) {
      const h = patchHeaderBool(header, 'noScaling', edits.options.noScaling);
      if (h) header = h; else ok('(the save header has no game-mode entry; only the game data was changed)');
    }
  }

  // 3. Paths.
  for (const { path, field, val } of edits.paths) {
    const prog = findProgress(M());
    if (!prog) { err('Progress block not found'); break; }
    step(() => patchPathField(body, prog, path, field, val), r => `path ${path}.${field}: ${r.old} → ${val}`);
  }
  if (edits.talents?.add?.length || edits.talents?.remove?.length) {
    const prog = findProgress(M());
    if (!prog) err('Progress block not found');
    else {
      const drop = new Set(edits.talents.remove || []), add = (edits.talents.add || []).filter(t => !prog.learntMeta.includes(t));
      const parts = [...add.map(t => `+${t}`), ...[...drop].map(t => `−${t}`)];
      step(() => setLearntMeta(body, prog, [...prog.learntMeta.filter(t => !drop.has(t)), ...add]), `talents: ${parts.join(', ')}`);
    }
  }

  // 4. Units. Each step re-reads the unit, so offsets are always current.
  for (const cp of edits.companions) {
    if (cp.remove) continue;                                   // removals run last
    const uid = Number(cp.key);
    const P = cp.label ?? cp.name;
    const U = () => unitByUid(uid);
    if (!U()) { err(`${P}: not found`); continue; }

    if (cp.class != null && cp.class !== U().kind) {
      const old = U().kind;
      step(() => rewriteClass(body, U(), cp.class), `${P}.class: ${old} → ${cp.class}`);
    }
    if (cp.resetBuild) {
      const u = U(), nUp = u.upgrades.length, nSk = u.learntSkills.length, ap = u.ap;
      step(() => resetCompanionBuild(body, U()), r => {
        const refund = !r.refund ? '' : r.refundSkipped
          ? ` · refund of ${r.refund} skipped (aptitude would exceed the game's limit — set it by hand)`
          : ` · aptitude ${ap} → ${r.newAp}`;
        return `${P}: build reset (${nUp} bonuses, ${nSk} skills cleared)${refund}`;
      });
      if (cp.class != null) {
        step(() => clearCompanionEquipment(body, U()), r =>
          `${P}: unequipped ${r.cleared.join(', ') || 'nothing'}${r.kept.length ? ` (kept ${r.kept.join(', ')}: referenced elsewhere)` : ''}`);
      } else {
        const base = baseClassOf(U().kind), old = U().kind;
        if (base && base !== old) step(() => rewriteClass(body, U(), base), `${P}.class: ${old} → ${base} (base class)`);
      }
    }
    for (const [field, val] of Object.entries(cp.ints || {})) {
      const old = U()[field];
      if (old !== val) step(() => patchCompanionInt(body, U(), field, val), `${P}.${field}: ${old} → ${val}`);
    }
    if (cp.rank != null && cp.rank !== U().rank) {
      const old = U().rank;
      step(() => patchCompanionRank(body, U(), cp.rank), `${P}.rank: ${UNIT_RANK_NAMES[old]} → ${UNIT_RANK_NAMES[cp.rank]}`);
    }
    for (const [attr, total] of Object.entries(cp.stats || {})) {
      const old = sumUpgrades(U(), attr);
      if (old !== total) step(() => setUpgradeTotal(body, U(), attr, total), `${P}.${attr}: ${signed(old)} → ${signed(total)}`);
    }
    for (const tn of cp.traitRemove || []) step(() => removeTrait(body, U(), tn), `${P}: trait ${tn} removed`);
    for (const tn of cp.traitAdd || []) step(() => addTrait(body, U(), tn), r => `${P}: trait ${tn} added (uid ${r.uid})`);
    // Levelled traits (the horses'): { trait: level }, 0-based.
    for (const [tn, lv] of Object.entries(cp.traitLevels || {})) {
      const t = U().post.traits.find(x => x.kind === 'new' && x.trait_kind === tn);
      if (!t) err(`${P}: no trait ${tn} to set a level on`);
      else if (!Number.isInteger(lv) || lv < 0 || lv > 9) err(`${P}: trait ${tn} level ${lv} out of range`);
      else if (t.level !== lv) step(() => setTraitLevel(body, U(), tn, lv), `${P}: trait ${tn} ${traitLevelLabel(t.level)} → ${traitLevelLabel(lv)}`);
    }
    // Lycanthropy is three things in the save: the class data, the gene status
    // the game derives the form from, and the Werewolf trait (which is what
    // makes the unit count as a lycanthrope at all).
    if (cp.werewolf !== undefined) {
      const want = cp.werewolf || null, old = U().sub?.werewolf.kind ?? null;
      const name = k => (k ? `${k} form` : 'none');
      if (!U().sub) err(`${P}: this game version has no separate lycanthrope class`);
      else if (want !== old && (!want || M().header.schemas.has(WEREWOLF_CLASS) || step(() => registerClass(body, WEREWOLF_CLASS), 'Lycanthrope class registered in the save\'s class table'))
               && step(() => setWerewolfClass(body, U(), want), `${P}.lycanthropy: ${name(old)} → ${name(want)}`)) {
        const gene = want && WEREWOLF_GENES[want];
        const stale = k => (Object.values(WEREWOLF_GENES).includes(k) && k !== gene) || (!want && k === 'WerewolfTransformed');
        for (const k of U().statuses.map(s => s.kind).filter(stale)) step(() => removeStatus(body, U(), k), `${P}: status ${k} removed`);
        if (gene && !U().statuses.some(s => s.kind === gene)) step(() => addStatus(body, U(), gene), r => `${P}: status ${gene} added (uid ${r.uid})`);
        const hasTrait = U().post.traits.some(t => t.trait_kind === 'Werewolf');
        if (want && !hasTrait) step(() => addTrait(body, U(), 'Werewolf'), r => `${P}: trait Werewolf added (uid ${r.uid})`);
        if (!want && hasTrait) step(() => removeTrait(body, U(), 'Werewolf'), `${P}: trait Werewolf removed`);
      }
    }
    // Plague-ridden: '' (no class data), 'dormant' (class data only) or 'mad'
    // (class data + the Plagued_Madness status that makes it the active class).
    if (cp.plagued !== undefined) {
      const want = cp.plagued || '', s = U().sub?.plagued;
      if (!s || s.off == null) err(`${P}: this save has no plagued class data`);
      else if (!['', 'dormant', 'mad'].includes(want)) err(`${P}: '${want}' is not a plagued state`);
      else if (want && U().sub.werewolf.kind) err(`${P}: a lycanthrope can't be plague-ridden`);
      else if (want && isAnimalClass(U().kind)) err(`${P}: only humans can be plague-ridden`);   // st.Unit.canBePlagued
      else {
        const hasStatus = () => U().statuses.some(x => x.kind === PLAGUED_STATUS);
        if (want && !s.obj) {
          if (!M().header.schemas.has(PLAGUED_CLASS)) step(() => registerPlaguedClass(body), 'Plagued class registered in the save\'s class table');
          step(() => setPlaguedClass(body, U(), true), r => `${P}: plagued class added (uid ${r.uid})`);
        }
        if (want === 'mad' && !hasStatus()) step(() => addStatus(body, U(), PLAGUED_STATUS), r => `${P}: status ${PLAGUED_STATUS} added (uid ${r.uid})`);
        if (want !== 'mad' && hasStatus()) step(() => removeStatus(body, U(), PLAGUED_STATUS), `${P}: status ${PLAGUED_STATUS} removed`);
        if (!want && U().sub.plagued.obj) step(() => setPlaguedClass(body, U(), false), `${P}: plagued class removed`);
      }
    }
    // Injections: statuses of type WerewolfInjection. `injections` is the full
    // set wanted (`injection`: a single one or none); a unit that is no longer
    // a lycanthrope loses them all (as the game's cure does).
    const injWanted = cp.injections !== undefined ? cp.injections : cp.injection !== undefined ? (cp.injection ? [cp.injection] : []) : undefined;
    if (injWanted !== undefined || (cp.werewolf !== undefined && !cp.werewolf)) {
      const all = WEREWOLF_INJECTIONS.map(([id]) => id);
      const want = U().sub?.werewolf.kind ? injWanted ?? U().injections : [];
      const bad = want.find(k => !all.includes(k));
      if (bad) err(`${P}: '${bad}' is not an injection`);
      else {
        if (injWanted?.length && !U().sub?.werewolf.kind) err(`${P}: an injection needs a lycanthrope`);
        for (const k of U().statuses.map(s => s.kind).filter(k => all.includes(k) && !want.includes(k))) step(() => removeStatus(body, U(), k), `${P}: injection ${k} removed`);
        for (const k of want) if (!U().statuses.some(s => s.kind === k)) step(() => addStatus(body, U(), k), r => `${P}: injection ${k} added (uid ${r.uid})`);
      }
    }
    // A goal in progress goes when asked, and always before the class itself is removed.
    if ((cp.horsemanGoalCancel || cp.horseman === false) && U().sub?.horseman.goal_uid) {
      const t = U().sub.horseman.target;
      step(() => cancelHorsemanGoal(body, U()), `${P}: horseman goal cancelled${t ? ` (${t})` : ''}`);
    }
    // The class goes with what it rides: the horse stays in the party.
    if (cp.horseman === false && (U().sub?.horseman.mount_uid || U().sub?.horseman.lastMount_uid))
      step(() => clearMounts(body, U()), `${P}: dismounted`);
    if (cp.horseman !== undefined) {
      if (!U().sub) err(`${P}: this game version has no horseman class`);
      else if (cp.horseman !== !!U().sub.horseman.obj)
        step(() => setHorsemanClass(body, U(), cp.horseman), r => (cp.horseman ? `${P}: Horseman class added (uid ${r.uid})` : `${P}: horseman class removed`));
    }
    // Mount: the uid of a party horse, or null to go on foot.
    if (cp.mount !== undefined && cp.horseman !== false) {
      const h = U().sub?.horseman, want = cp.mount ? Number(cp.mount) : null;
      const horse = want ? unitByUid(want) : null;
      if (!h?.obj) err(`${P}: a mount needs the horseman class`);
      else if (want && !horse) err(`${P}: mount #${want} is not a party unit`);
      else if (want && !isMountClass(horse.kind)) err(`${P}: ${horse.name} (${horse.kind}) can't be ridden`);
      else if (want !== h.mount_uid) {
        const was = U().mount?.name, other = horse?.rider && horse.rider.uid !== uid ? horse.rider.name : null;
        step(() => setMount(body, U(), want), `${P}.mount: ${was || 'on foot'} → ${horse ? horse.name : 'on foot'}${other ? ` (${other} dismounts)` : ''}`);
      }
    }
    // Horseman tree: { skill: 0 locked | 1 unlocked | 2 upgraded } and the active skills.
    if (cp.horsemanSkills) {
      const h = U().sub?.horseman;
      if (!h?.obj) err(`${P}: horseman skills need the horseman class`);
      else {
        const { levels, active } = cp.horsemanSkills;
        const unlocked = [...h.unlocked.filter(s => levels[s] !== 0), ...Object.keys(levels).filter(s => levels[s] > 0 && !h.unlocked.includes(s))];
        const act = active.filter(s => unlocked.includes(s));
        const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
        if (!same(unlocked, h.unlocked) || !same(act, h.active))
          step(() => setHorsemanSkills(body, U(), unlocked, act), `${P}: horseman skills unlocked [${unlocked.join(', ') || 'none'}], active [${act.join(', ') || 'none'}]`);
        for (const [s, lv] of Object.entries(levels)) {
          const want = lv === 2 ? 2 : 1, old = U().skillLevels[s] ?? 1;
          if (old !== want) step(() => setSkillLevel(body, U(), s, want), `${P}: ${s} level ${old} → ${want}`);
        }
      }
    }
    // Upgraded skills (st.Unit.skillLevels): { skill: 1 | 2 }, level 1 being the default.
    const applySkillLevels = () => {
      for (const [s, lv] of Object.entries(cp.skillLevels || {})) {
        const want = lv === 2 ? 2 : 1, old = U().skillLevels?.[s] ?? 1;
        if (old !== want) step(() => setSkillLevel(body, U(), s, want), `${P}: ${s} level ${old} → ${want}`);
      }
    };
    if (cp.skillAdd?.length || cp.skillRemove?.length) {
      const drop = new Set(cp.skillRemove || []), have = U().learntSkills;
      const next = [...have.filter(s => !drop.has(s)), ...(cp.skillAdd || []).filter(s => !have.includes(s))];
      const parts = [...(cp.skillAdd || []).map(s => `+${s}`), ...(cp.skillRemove || []).map(s => `−${s}`)];
      step(() => setLearntSkills(body, U(), next), `${P}: learnt skills ${parts.join(', ')}`);
    }
    applySkillLevels();
    for (const [slot, kind] of Object.entries(cp.equipKinds || {})) {
      const s = U().slots.find(x => x.slot === slot && x.kind === 'new');
      if (!s) { err(`${P}.${slot}: no item equipped`); continue; }
      if (s.item_kind !== kind) step(() => rewriteEquipmentKind(body, U().slots.find(x => x.slot === slot), kind), `${P}.${slot}: ${s.item_kind} → ${kind}`);
    }
    for (const { slot, field, val } of cp.equip || []) {
      const s = U().slots.find(x => x.slot === slot && x.kind === 'new');
      if (!s) { err(`${P}.${slot}: no item equipped`); continue; }
      if (s[field] !== val) step(() => patchEquipmentInt(body, U().slots.find(x => x.slot === slot), field, val), `${P}.${slot}.${field}: ${s[field]} → ${val}`);
    }
    // Profession change: remember the old profession's level, then turn the
    // job trait into the new one at the level remembered for it (1 if new).
    // A unit without a profession gets a new trait and job points at it.
    if (cp.job && cp.job !== U().job) {
      const u = U(), old = u.job, level = u.post.jobsLevel.find(j => j.job === cp.job)?.level ?? 1;
      if (u.post.traits.some(t => t.trait_kind === cp.job && t.uid !== u.job_uid)) err(`${P}: already has a ${cp.job} trait`);
      else if (old) {
        const oldLevel = u.post.traits.find(t => t.uid === u.job_uid)?.level;
        if (oldLevel != null) step(() => setJobLevel(body, U(), old, oldLevel), `${P}: ${old} level ${oldLevel} remembered`);
        step(() => setJobLevel(body, U(), cp.job, level), `${P}.jobsLevel.${cp.job}: ${level}`);
        step(() => rewriteJobTrait(body, U(), cp.job, level), `${P}: profession ${old} → ${cp.job} (level ${level})`);
      } else {
        step(() => addTrait(body, U(), cp.job), r => `${P}: ${cp.job} trait added (uid ${r.uid})`);
        step(() => setJobRef(body, U(), U().post.traits.find(t => t.trait_kind === cp.job).uid), `${P}: profession → ${cp.job}`);
        step(() => setJobLevel(body, U(), cp.job, level), `${P}.jobsLevel.${cp.job}: ${level}`);
        step(() => { const t = U().post.traits.find(x => x.trait_kind === cp.job); return setVarint(body, t.level_off, t.level, level); },
          `${P}.${cp.job}: level ${level}`);
      }
    }
    // No profession: the job trait goes, its level stays remembered
    // (st.Unit._removeTrait) unless the profession is removed altogether.
    if (U().job && (cp.job === null || cp.professionRemove?.includes(U().job))) {
      const { job: old, job_uid } = U(), level = U().post.traits.find(t => t.uid === job_uid)?.level;
      if (level != null) step(() => setJobLevel(body, U(), old, level), `${P}: ${old} level ${level} remembered`);
      if (step(() => setJobRef(body, U(), 0), `${P}: profession ${old} → none`)) step(() => removeTrait(body, U(), old), `${P}: ${old} trait removed`);
    }
    for (const name of cp.professionRemove || []) {
      if (U().post.traits.some(t => t.trait_kind === name)) step(() => removeTrait(body, U(), name), `${P}: ${name} trait removed`);
      step(() => removeJobLevel(body, U(), name), `${P}: profession ${name} removed`);
    }
    for (const [name, lv] of Object.entries(cp.professions || {})) {
      // One the unit never had is added to its remembered levels.
      const u = U(), known = u.post.traits.some(t => t.trait_kind === name) || u.post.jobsLevel.some(j => j.job === name);
      if (!known && PROFESSION_TRAITS.has(name)) step(() => setJobLevel(body, U(), name, lv), `${P}: profession ${name} added (level ${lv})`);
      else step(() => patchProfession(body, U(), name, lv), r => `${P}.${name}: ${r.old} → ${lv}`);
    }
    for (const slot of cp.unequip || []) {
      // A reset with a new class has already emptied every slot it could.
      if (cp.resetBuild && cp.class != null && U().slots.find(x => x.slot === slot)?.kind === 'null') continue;
      step(() => unequipItem(body, U(), slot), `${P}.${slot}: unequipped`);
    }
    // Weapons first: whether the off-hand can take an item depends on them.
    const isWeaponSlot = slot => (slot === 'weapon' || slot === 'secondaryWeapon' ? 0 : 1);
    for (const [slot, it] of Object.entries(cp.equipAdd || {}).sort(([a], [b]) => isWeaponSlot(a) - isWeaponSlot(b)))
      step(() => equipNewItem(body, U(), slot, it.kind, it), r => `${P}.${slot}: equipped new ${it.kind}${itemSubclassFor(it.kind) === 'Item' ? '' : ` (level ${it.level}, quality ${it.quality})`} (uid ${r.uid})`);
    if (cp.flags != null && (cp.flags >>> 0) !== (U().flags >>> 0)) {
      const old = U().flags;
      step(() => setUnitFlags(body, U(), cp.flags), `${P}.flags: ${hex(old)} → ${hex(cp.flags)}`);
    }
    if (cp.personality != null && U().personality_off == null) err(`${P}.personality: this game version no longer stores a personality`);
    else if (cp.personality != null && cp.personality !== U().personality) {
      const old = U().personality;
      step(() => setUnitPersonality(body, U(), cp.personality), `${P}.personality: ${old ?? '(none)'} → ${cp.personality}`);
    }
    if (cp.title !== undefined && (cp.title || null) !== (U().title || null)) {
      const old = U().title;
      step(() => setUnitTitle(body, U(), cp.title), `${P}.title: ${titleText(old)} → ${titleText(cp.title)}`);
    }
  }

  // Trait targets, once every unit has its final traits. Paired traits (couple,
  // owner / pet, twins) are mirrored on the target, as the game does, unless
  // the edits already say something about the target's side.
  for (const cp of edits.companions.filter(c => !c.remove)) {
    for (const [tn, to] of Object.entries(cp.traitTargets || {})) {
      const uid = Number(cp.key), P = cp.label ?? cp.name, name = to ? unitByUid(to)?.name ?? `#${to}` : 'nobody';
      if (!step(() => setTraitTarget(body, unitByUid(uid), tn, to), `${P}: trait ${tn} → ${name}`) || !to) continue;
      const back = TRAIT_COUNTERPART[tn], other = unitByUid(to), theirs = edits.companions.find(c => Number(c.key) === to);
      if (!back || !other || theirs?.remove || theirs?.traitTargets?.[back] !== undefined || theirs?.traitRemove?.includes(back)) continue;
      const has = other.post.traits.find(t => t.trait_kind === back);
      if (has?.target_uid === uid) continue;
      if (!has && !step(() => addTrait(body, unitByUid(to), back), r => `${name}: trait ${back} added (uid ${r.uid})`)) continue;
      step(() => setTraitTarget(body, unitByUid(to), back, uid), `${name}: trait ${back} → ${cp.name}`);
    }
  }

  // 5. Roster removals, after all unit edits.
  for (const cp of edits.companions.filter(c => c.remove)) {
    const u = unitByUid(Number(cp.key));
    if (!u) { err(`${cp.label ?? cp.name}: not found (remove)`); continue; }
    step(() => removeUnit(body, u), `${cp.label ?? cp.name}: removed from the party`);
  }

  // 6. Inventories: in-place edits, removals, then new items into free slots.
  //    Slots are addressed by grid index, which no edit changes.
  const slotOf = ip => {
    const s = findInventory(M(), ip.inv)?.slots[ip.slot];
    return s && !s.empty && s.item.item_kind === ip.name ? s : null;
  };
  for (const ip of edits.inventory.filter(x => !x.remove)) {
    for (const field of ['qty', 'level', 'quality']) {
      if (ip[field] == null) continue;
      const s = slotOf(ip);
      if (!s) { err(`${ip.name}: not found in ${ip.inv} slot ${ip.slot + 1}`); break; }
      if (field === 'qty') step(() => patchSlotQty(body, s, ip.qty), `${ip.name}: ×${s.qty} → ×${ip.qty}`);
      else step(() => patchEquipmentInt(body, { ...s.item, slot: ip.name }, field, ip[field]), `${ip.name}.${field}: ${s.item[field]} → ${ip[field]}`);
    }
  }
  for (const ip of edits.inventory.filter(x => x.remove).sort((a, b) => b.slot - a.slot)) {
    const s = slotOf(ip);
    if (!s) { err(`${ip.name}: not found in ${ip.inv} slot ${ip.slot + 1}`); continue; }
    step(() => clearSlot(M(), body, s), `${ip.name}: removed from ${ip.inv}`);
  }
  const placements = [];
  for (const add of edits.inventoryAdd || []) {
    // A stackable item the inventory already holds joins that stack, as the
    // game would (it never keeps two stacks of the same item).
    const inv = findInventory(M(), add.inv);
    const stack = itemSubclassFor(add.kind) === 'Item' && inv ? stackFor(inv.slots, add.kind) : null;
    if (stack) {
      const total = stack.qty + (add.qty ?? 1);
      if (step(() => patchSlotQty(body, stack, total), `${add.kind}: added to the existing stack in ${add.inv} (×${stack.qty} → ×${total})`))
        placements.push({ inv: add.inv, slot: stack.index, kind: add.kind, qty: total });
      continue;
    }
    const s = inv?.slots.find(x => x.empty);
    if (!s) { err(`${add.kind}: no free slot in ${add.inv}`); continue; }
    const subclass = itemSubclassFor(add.kind);
    if (!subclass) { err(`${add.kind}: this item kind can't be created`); continue; }
    const gear = subclass !== 'Item';
    const opts = gear ? { qty: 1, level: add.level ?? 1, quality: add.quality ?? 0 } : { qty: add.qty ?? 1 };
    const uid = nextUid(M());
    if (step(() => fillSlot(body, s, encodeSlotEntry(M(), uid, add.kind, subclass, opts)),
             `${add.kind}: added to ${add.inv} slot ${s.index + 1} (${gear ? `level ${opts.level}, quality ${opts.quality}` : `×${opts.qty}`}, uid ${uid})`))
      placements.push({ inv: add.inv, slot: s.index, kind: add.kind, ...opts });
  }

  return { body, header, log, errors: log.filter(l => !l.ok).map(l => l.msg), placements };
}

// Pack, unpack and re-read the whole save (which must parse to its last
// byte), then check every requested value.
export async function packAndVerify(state, body, edits, placements = [], header = state.header) {
  const packed = await pack(state.magic, header, body, state.encrypted, state.compressed);
  const lines = [];
  const check = (cond, msg, expected) =>
    lines.push({ ok: !!cond, msg: cond || expected === undefined ? msg : `${msg} (expected ${expected})` });
  let m, re;
  try {
    re = await unpack(packed);
    m = buildModel(re.body);
    check(true, `save structure intact (${m.objects.length.toLocaleString()} objects read to the last byte)`);
  } catch (e) {
    check(false, `save structure broken: ${e.message}`);
    return { allOk: false, lines, packed };
  }

  if (edits.options?.noScaling != null) {
    const want = edits.options.noScaling, got = findGameOptions(m)?.noScaling, hdr = headerBool(re.header, 'noScaling');
    const mode = v => (v ? 'Region-locked' : 'Adaptive');
    check(got === want && (hdr == null || hdr === want), `Game mode: ${mode(got)}${hdr == null ? '' : ` (load menu: ${mode(hdr)})`}`, mode(want));
  }

  const resources = findResources(m);
  for (const [name, val] of Object.entries(edits.resources)) {
    const got = resources.find(r => r.name === name)?.value;
    check(got === val, `${RESOURCE_LABEL[name] || name}: ${got ?? 'missing'}`, val);
  }
  if (Object.keys(edits.wanted).length) {
    const w = findWanted(m);
    for (const [key, want] of Object.entries(edits.wanted)) {
      const spec = WANTED_FIELDS.find(f => f.key === key);
      const got = w?.[key];
      check(spec.kind === 'f32' ? got === Math.fround(want) : got === want, `Wanted.${key}: ${got}`, want);
    }
  }
  if (edits.paths.length) {
    const prog = findProgress(m);
    for (const { path, field, val } of edits.paths) {
      const got = prog?.pathInfo.find(p => p.path === path)?.[field];
      check(got === val, `path ${path}.${field}: ${got}`, val);
    }
  }
  if (edits.talents) {
    const have = new Set(findProgress(m)?.learntMeta || []);
    for (const t of edits.talents.add || []) check(have.has(t), `talent ${t}: ${have.has(t) ? 'learnt' : 'missing'}`, 'learnt');
    for (const t of edits.talents.remove || []) check(!have.has(t), `talent ${t}: ${have.has(t) ? 'learnt' : 'removed'}`, 'removed');
  }

  const party = partyUnits(m);
  for (const cp of edits.companions) {
    const P = cp.label ?? cp.name;
    const rt = party.find(c => c.uid === Number(cp.key));
    if (cp.remove) { check(!rt, `${P}: removed from the party`); continue; }
    if (!rt) { check(false, `${P}: unit not found after patch`); continue; }
    if (cp.flags != null) check((rt.flags >>> 0) === (cp.flags >>> 0), `${P}.flags: ${hex(rt.flags)}`, hex(cp.flags));
    if (cp.personality != null) check(rt.personality === cp.personality, `${P}.personality: ${rt.personality}`, cp.personality);
    if (cp.title !== undefined) check((rt.title || null) === (cp.title || null), `${P}.title: ${titleText(rt.title)}`, titleText(cp.title));
    if (cp.class != null) check(rt.kind === cp.class, `${P}.class: ${rt.kind}`, cp.class);
    if (cp.resetBuild) check(rt.usedAp === 0 && rt.usedUpg === 0, `${P}: build reset (used ${rt.usedAp}/${rt.usedUpg})`);
    for (const [f, v] of Object.entries(cp.ints || {})) check(rt[f] === v, `${P}.${f}: ${rt[f]}`, v);
    if (cp.werewolf !== undefined && rt.sub) {
      const want = cp.werewolf || null;
      check((rt.sub.werewolf.kind ?? null) === want, `${P}.lycanthropy: ${rt.sub.werewolf.kind ?? 'none'}`, want ?? 'none');
      if (want) check(rt.statuses.some(s => s.kind === WEREWOLF_GENES[want]) && rt.post.traits.some(t => t.trait_kind === 'Werewolf'), `${P}: lycanthrope gene and trait present`);
    }
    if (cp.injections !== undefined && rt.sub?.werewolf.kind) check([...rt.injections].sort().join() === [...cp.injections].sort().join(), `${P}.injections: ${rt.injections.join(', ') || 'none'}`, cp.injections.join(', ') || 'none');
    if (cp.injection !== undefined && rt.sub?.werewolf.kind) check((rt.injection ?? null) === (cp.injection || null), `${P}.injection: ${rt.injection ?? 'none'}`, cp.injection || 'none');
    if (cp.plagued !== undefined && rt.sub?.plagued) { const got = !rt.sub.plagued.obj ? '' : rt.statuses.some(x => x.kind === PLAGUED_STATUS) ? 'mad' : 'dormant'; check(got === (cp.plagued || ''), `${P}.plagued: ${got || 'none'}`, cp.plagued || 'none'); }
    if (cp.horsemanGoalCancel && rt.sub?.horseman.obj) check(!rt.sub.horseman.goal_uid && !rt.sub.horseman.target, `${P}: no horseman goal in progress`);
    if (cp.horseman !== undefined && rt.sub) check(!!rt.sub.horseman.obj === cp.horseman, `${P}: horseman class ${rt.sub.horseman.obj ? `present (${rt.sub.horseman.kind})` : 'absent'}`);
    if (cp.mount !== undefined && cp.horseman !== false && rt.sub?.horseman.obj) {
      const want = cp.mount ? Number(cp.mount) : null, h = rt.sub.horseman;
      check(h.mount_uid === want && (!want || h.lastMount_uid === want), `${P}.mount: ${rt.mount?.name ?? 'on foot'}`, want ? party.find(c => c.uid === want)?.name : 'on foot');
      if (want) check(party.filter(c => c.sub?.horseman.mount_uid === want).length === 1, `${P}: the only rider of ${rt.mount?.name}`);
    }
    for (const [tn, lv] of Object.entries(cp.traitLevels || {})) {
      const got = rt.post.traits.find(t => t.trait_kind === tn)?.level;
      check(got === lv, `${P}: trait ${tn} ${got == null ? 'missing' : traitLevelLabel(got)}`, traitLevelLabel(lv));
    }
    for (const [tn, to] of Object.entries(cp.traitTargets || {})) {
      const nameOf = uid => (uid ? party.find(c => c.uid === uid)?.name ?? `#${uid}` : 'nobody');
      const got = rt.post.traits.find(t => t.trait_kind === tn)?.target_uid;
      check(got === to, `${P}: trait ${tn} → ${got == null ? 'missing' : nameOf(got)}`, nameOf(to));
    }
    if (cp.horsemanSkills && rt.sub?.horseman.obj) {
      const h = rt.sub.horseman, { levels, active } = cp.horsemanSkills;
      for (const [s, lv] of Object.entries(levels)) {
        const got = !h.unlocked.includes(s) ? 0 : (rt.skillLevels[s] ?? 1) >= 2 ? 2 : 1;
        check(got === lv, `${P}: horseman skill ${s} ${['locked', 'unlocked', 'upgraded'][got]}`, ['locked', 'unlocked', 'upgraded'][lv]);
      }
      const want = active.filter(s => levels[s] !== 0);
      check(want.every(s => h.active.includes(s)) && h.active.every(s => h.unlocked.includes(s)), `${P}: active horseman skills [${h.active.join(', ') || 'none'}]`);
    }
    if (cp.rank != null) check(rt.rank === cp.rank, `${P}.rank: ${UNIT_RANK_NAMES[rt.rank]}`, UNIT_RANK_NAMES[cp.rank]);
    for (const [attr, total] of Object.entries(cp.stats || {})) {
      const got = sumUpgrades(rt, attr);
      check(got === total, `${P}.${attr}: ${signed(got)}`, signed(total));
    }
    const slot = name => rt.slots.find(x => x.slot === name);
    for (const [s, kind] of Object.entries(cp.equipKinds || {})) check(slot(s)?.item_kind === kind, `${P}.${s}: ${slot(s)?.item_kind ?? 'empty'}`, kind);
    for (const { slot: s, field, val } of cp.equip || []) check(slot(s)?.[field] === val, `${P}.${s}.${field}: ${slot(s)?.[field]}`, val);
    for (const s of cp.unequip || []) if (!cp.equipAdd?.[s]) check(slot(s)?.kind === 'null', `${P}.${s}: empty`);
    for (const [s, it] of Object.entries(cp.equipAdd || {})) {
      const x = slot(s);
      const gear = x?.level_off != null;                  // plain items have no level / quality
      check(x?.item_kind === it.kind && (!gear || (x.level === it.level && x.quality === it.quality)),
            `${P}.${s}: ${x?.item_kind ?? 'empty'}${gear ? ` L${x.level} Q${x.quality}` : ''}`, it.kind);
    }
    const traits = new Map(rt.post.traits.filter(t => t.kind === 'new').map(t => [t.trait_kind, t]));
    const jobs = new Map(rt.post.jobsLevel.map(j => [j.job, j]));
    if (cp.job !== undefined) check((rt.job ?? null) === cp.job, `${P}.profession: ${rt.job ?? 'none'}`, cp.job ?? 'none');
    for (const n of cp.professionRemove || []) check(!traits.has(n) && !jobs.has(n) && rt.job !== n, `${P}: profession ${n} gone`);
    for (const [name, lv] of Object.entries(cp.professions || {})) {
      const t = traits.get(name), j = jobs.get(name);
      check((!t || t.level === lv) && (!j || j.level === lv) && (t || j), `${P}.${name}: ${j?.level ?? t?.level ?? 'missing'}`, lv);
    }
    for (const tn of cp.traitAdd || []) check(traits.has(tn), `${P}: trait ${tn} present`);
    for (const tn of cp.traitRemove || []) check(!traits.has(tn), `${P}: trait ${tn} gone`);
    const skills = new Set(rt.learntSkills);
    for (const s of cp.skillAdd || []) check(skills.has(s), `${P}: skill ${s} learnt`);
    for (const s of cp.skillRemove || []) check(!skills.has(s), `${P}: skill ${s} gone`);
    for (const [s, lv] of Object.entries(cp.skillLevels || {})) check((rt.skillLevels?.[s] ?? 1) === (lv === 2 ? 2 : 1), `${P}: skill ${s} ${lv === 2 ? 'upgraded' : 'not upgraded'}`);
  }

  for (const ip of edits.inventory) {
    const s = findInventory(m, ip.inv)?.slots[ip.slot];
    if (ip.remove) {
      const reused = placements.some(pl => pl.inv === ip.inv && pl.slot === ip.slot);
      check(s && (s.empty || reused), `${ip.name}: removed from ${ip.inv}`);
      continue;
    }
    const it = s && !s.empty ? s : null;
    if (ip.qty != null) check(it?.qty === ip.qty, `${ip.name}: ×${it?.qty ?? 'missing'}`, ip.qty);
    for (const field of ['level', 'quality'])
      if (ip[field] != null) check(it?.item[field] === ip[field], `${ip.name}.${field}: ${it?.item[field]}`, ip[field]);
  }
  for (const pl of placements) {
    const s = findInventory(m, pl.inv)?.slots[pl.slot];
    const okP = s && !s.empty && s.item.item_kind === pl.kind && s.qty === pl.qty
      && (pl.level == null || (s.item.level === pl.level && s.item.quality === pl.quality));
    check(okP, `${pl.kind}: in ${pl.inv} slot ${pl.slot + 1}`);
  }

  return { allOk: lines.every(l => l.ok), lines, packed };
}
