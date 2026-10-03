// Apply a set of edits to a save body in a safe order, then re-pack and
// re-parse the result to verify every edit landed.
//
// edits = {
//   resources:  { [itemKind]: qty },
//   wanted:     { [field]: number|bool },
//   paths:      [{ path, field: 'level'|'xp', val }],
//   companions: [{ key, name, class?, resetBuild?, ints?: {field: v}, rank?,
//                  stats?: {attr: total}, traitAdd?: [], traitRemove?: [],
//                  equipKinds?: {slot: kind}, equip?: [{slot, field, val}],
//                  skillAdd?: [], skillRemove?: [], professions?: {name: level},
//                  flags?, personality?, remove? }],
//   inventory:  [{ inv, slot, name, qty?, level?, quality?, remove? }],   (slot = index in grid)
//   inventoryAdd: [{ inv, kind, qty, level?, quality? }],
// companions[].equipAdd = { [slot]: { kind, level, quality } }, companions[].unequip = [slot]
// }

import { pack, unpack } from '../codec.js';
import { RESOURCE_LABEL, UNIT_RANK_NAMES, itemSubclassFor } from '../catalog.js';
import { findResource, patchResource } from './resources.js';
import { clearSlot, encodeSlotEntry, fillSlot, findInventory, patchSlotQty } from './inventory.js';
import { enumerateCompanions, sumUpgrades } from './unit.js';
import {
  addTrait, baseClassOf, clearCompanionEquipment, patchCompanionInt, patchCompanionRank,
  patchEquipmentInt, patchProfession, removeTrait, removeUnit, resetCompanionBuild,
  equipNewItem, maxObservedUid, rewriteClass, rewriteEquipmentKind, setLearntSkills, unequipItem, setUnitFlags, setUnitPersonality, setUpgradeTotal,
} from './unit-edit.js';
import { WANTED_FIELDS, findProgress, findWanted, patchPathField, patchWantedField } from './world.js';

const hex = v => `0x${(v >>> 0).toString(16)}`;
const signed = v => `${v >= 0 ? '+' : ''}${v}`;

export function countEdits(e) {
  return Object.keys(e.resources).length + Object.keys(e.wanted).length + e.paths.length
       + e.companions.length + e.inventory.length + (e.inventoryAdd?.length || 0);
}

export function applyEdits(srcBody, edits) {
  let body = new Uint8Array(srcBody);
  const log = [];
  const ok  = msg => log.push({ ok: true, msg });
  const err = msg => log.push({ ok: false, msg });
  const report = (r, msg) => r.ok ? ok(msg) : err(r.reason);
  // For patches that may re-encode (and so return a new body).
  const take = (r, msg) => { if (r.ok) { body = r.body; ok(msg); } else err(r.reason); return r.ok; };

  // 1. Resources. Each is re-located, since a size change shifts the body.
  for (const [name, val] of Object.entries(edits.resources)) {
    const r = patchResource(body, name, val);
    take(r, `${RESOURCE_LABEL[name] || name}: ${r.old} → ${val}`);
  }

  // 2. Wanted (in place, fixed width).
  if (Object.keys(edits.wanted).length) {
    const w = findWanted(body);
    if (!w) err('Wanted block not located');
    else for (const [key, val] of Object.entries(edits.wanted))
      report(patchWantedField(body, w, key, val), `Wanted.${key}: ${w[key]} → ${val}`);
  }

  // 3. Paths.
  for (const { path, field, val } of edits.paths) {
    const prog = findProgress(body);
    if (!prog) { err('Progress block not located'); break; }
    const r = patchPathField(body, prog, path, field, val);
    take(r, `path ${path}.${field}: ${r.old} → ${val}`);
  }

  // 4. Per-unit edits. Splicing edits re-locate the unit afterwards.
  const locate = key => enumerateCompanions(body).find(c => c.key === key) || null;
  for (const cp of edits.companions) {
    if (cp.remove) continue;            // removals run last
    let comp = locate(cp.key);
    if (!comp) { err(`${cp.name}: not found`); continue; }
    const P = cp.label ?? cp.name;
    // Run a splicing step; returns false when the unit can't be re-located.
    const splice = (fn, describe) => {
      try {
        const res = fn(comp);
        body = res instanceof Uint8Array ? res : res.body;
        if (describe) ok(describe(res));
      } catch (e) { err(`${P}: ${e.message}`); }
      comp = locate(cp.key);
      if (!comp) err(`${P}: unit lost after edit — aborting its remaining edits`);
      return !!comp;
    };

    if (cp.class != null && cp.class !== comp.kind) {
      const old = comp.kind;
      if (!splice(c => rewriteClass(body, c, cp.class), () => `${P}.class: ${old} → ${cp.class}`)) continue;
    }

    // Reset build mirrors the Brotherhood respec: refund, wipe upgrades and
    // skills, revert to the weapon group's base class. With an explicit
    // class change the equipment is unequipped instead of reverting.
    if (cp.resetBuild) {
      const nUp = comp.upgrades?.length ?? 0, nSk = comp.learntSkills?.length ?? 0, ap = comp.ap;
      if (!splice(c => resetCompanionBuild(body, c), r => {
        const refund = !r.refund ? '' : r.refundSkipped
          ? ` · refund of ${r.refund} skipped (aptitude ${ap} can't hold it — set it by hand)`
          : ` · aptitude ${ap} → ${r.newAp}`;
        return `${P}: build reset (${nUp} upgrades, ${nSk} skills cleared)${refund}`;
      })) continue;
      if (cp.class != null) {
        if (!splice(c => clearCompanionEquipment(body, c),
                    r => `${P}: unequipped ${r.cleared.join(', ') || 'nothing'}`)) continue;
      } else {
        const base = baseClassOf(comp.kind), old = comp.kind;
        if (base && base !== comp.kind &&
            !splice(c => rewriteClass(body, c, base), () => `${P}.class: ${old} → ${base} (base class)`)) continue;
      }
    }

    // Scalar fields (re-encoded when the size changes, so re-locate).
    for (const [field, val] of Object.entries(cp.ints || {})) {
      if (comp[field] === val) continue;
      const old = comp[field];
      if (!splice(c => { const r = patchCompanionInt(body, c, field, val); if (!r.ok) throw new Error(r.reason); return r.body; },
                  () => `${P}.${field}: ${old} → ${val}`)) { comp = null; break; }
    }
    if (!comp) continue;
    if (cp.rank != null && cp.rank !== comp.rank)
      report(patchCompanionRank(body, comp, cp.rank),
             `${P}.rank: ${UNIT_RANK_NAMES[comp.rank]} → ${UNIT_RANK_NAMES[cp.rank]}`);

    let lost = false;
    for (const [attr, total] of Object.entries(cp.stats || {})) {
      const cur = sumUpgrades(comp, attr);
      if (cur === total) continue;
      if (!splice(c => setUpgradeTotal(body, c, attr, total),
                  () => `${P}.${attr}: ${signed(cur)} → ${signed(total)}`)) { lost = true; break; }
    }
    if (lost) continue;

    for (const tn of cp.traitRemove || [])
      if (!splice(c => removeTrait(body, c, tn), () => `${P}: trait ${tn} removed`)) { lost = true; break; }
    if (lost) continue;
    for (const tn of cp.traitAdd || [])
      if (!splice(c => addTrait(body, c, tn), r => `${P}: trait ${tn} added (uid ${r.uid})`)) { lost = true; break; }
    if (lost) continue;

    if (cp.skillAdd?.length || cp.skillRemove?.length) {
      const drop = new Set(cp.skillRemove || []);
      const have = comp.learntSkills || [];
      const next = [...have.filter(s => !drop.has(s)), ...(cp.skillAdd || []).filter(s => !have.includes(s))];
      const parts = [...(cp.skillAdd || []).map(s => `+${s}`), ...(cp.skillRemove || []).map(s => `−${s}`)];
      if (!splice(c => setLearntSkills(body, c, next), () => `${P}: learnt skills ${parts.join(', ')}`)) continue;
    }

    // Equipment kind swaps, later slots first so earlier offsets hold.
    const swaps = comp.slots
      .filter(s => s.kind === 'new' && cp.equipKinds?.[s.slot] && cp.equipKinds[s.slot] !== s.item_kind)
      .reverse();
    if (swaps.length && !splice(() => {
      let b = body;
      for (const s of swaps) b = rewriteEquipmentKind(b, s, cp.equipKinds[s.slot]);
      return b;
    }, () => swaps.map(s => `${P}.${s.slot}: ${s.item_kind} → ${cp.equipKinds[s.slot]}`).join('\n'))) continue;

    // Item levels / quality and profession levels (may re-encode).
    const must = r => { if (!r.ok) throw new Error(r.reason); return r.body; };
    for (const { slot, field, val } of cp.equip || []) {
      const s = comp.slots.find(x => x.slot === slot && x.kind === 'new');
      if (!s) { err(`${P}.${slot}: no item equipped`); continue; }
      if (s[field] === val) continue;
      const old = s[field];
      if (!splice(c => must(patchEquipmentInt(body, c.slots.find(x => x.slot === slot), field, val)),
                  () => `${P}.${slot}.${field}: ${old} → ${val}`)) { lost = true; break; }
    }
    if (lost) continue;
    for (const [name, lv] of Object.entries(cp.professions || {})) {
      let old;
      if (!splice(c => { const r = patchProfession(body, c, name, lv); old = r.old; return must(r); },
                  () => `${P}.${name}: ${old} → ${lv}`)) { lost = true; break; }
    }
    if (lost) continue;

    // Unequip, then equip new items into empty slots (each splices).
    for (const slot of cp.unequip || [])
      if (!splice(c => unequipItem(body, c, slot), () => `${P}.${slot}: unequipped`)) { lost = true; break; }
    if (lost) continue;
    for (const [slot, it] of Object.entries(cp.equipAdd || {}))
      if (!splice(c => equipNewItem(body, c, slot, it.kind, it),
                  r => `${P}.${slot}: equipped new ${it.kind} (level ${it.level}, quality ${it.quality}, uid ${r.uid})`)) { lost = true; break; }
    if (lost) continue;

    if (cp.flags != null && (cp.flags >>> 0) !== (comp.flags >>> 0)) {
      const old = comp.flags;
      if (!splice(c => setUnitFlags(body, c, cp.flags), () => `${P}.flags: ${hex(old)} → ${hex(cp.flags)}`)) continue;
    }
    if (cp.personality != null && cp.personality !== comp.personality) {
      const old = comp.personality;
      splice(c => setUnitPersonality(body, c, cp.personality), () => `${P}.personality: ${old} → ${cp.personality}`);
    }
  }

  // 5. Roster removals — after all unit edits, since each splices out a
  //    whole unit. Last unit first: removing it leaves earlier offsets
  //    intact.
  const removals = edits.companions.filter(cp => cp.remove);
  if (removals.length) {
    const comps = enumerateCompanions(body);
    const targets = [];
    for (const cp of removals) {
      const comp = comps.find(c => c.key === cp.key);
      if (comp) targets.push(comp); else err(`${cp.name}: not found (remove)`);
    }
    for (const t of targets.sort((a, b) => b.name_off - a.name_off)) {
      const now = enumerateCompanions(body);
      try {
        body = removeUnit(body, now, now.find(c => c.name_off === t.name_off));
        ok(`${t.name}: removed from roster (check in-game — its uid may still be referenced elsewhere)`);
      } catch (e) { err(e.message); }
    }
  }

  // 6. Inventories: in-place edits, then removals (later slots first), then
  //    new items into empty slots. Slots are addressed by grid index, which
  //    no edit changes.
  const slotOf = (inv, ip) => {
    const s = inv?.slots[ip.slot];
    return s && !s.empty && s.item.item_kind === ip.name ? s : null;
  };
  for (const ip of edits.inventory) {
    if (ip.remove) continue;
    for (const field of ['qty', 'level', 'quality']) {
      if (ip[field] == null) continue;
      const s = slotOf(findInventory(body, ip.inv), ip);   // re-found: a size change shifts the body
      if (!s) { err(`${ip.name}: not found in ${ip.inv} slot ${ip.slot + 1}`); break; }
      if (field === 'qty') take(patchSlotQty(body, s, ip.qty), `${ip.name}: ×${s.qty} → ×${ip.qty}`);
      else take(patchEquipmentInt(body, { ...s.item, slot: ip.name }, field, ip[field]),
                `${ip.name}.${field}: ${s.item[field]} → ${ip[field]}`);
    }
  }
  for (const ip of edits.inventory.filter(x => x.remove).sort((a, b) => b.slot - a.slot)) {
    const s = slotOf(findInventory(body, ip.inv), ip);
    if (!s) { err(`${ip.name}: not found in ${ip.inv} slot ${ip.slot + 1}`); continue; }
    try { body = clearSlot(body, s); ok(`${ip.name}: removed from ${ip.inv}`); }
    catch (e) { err(e.message); }
  }
  const placements = [];
  for (const add of edits.inventoryAdd || []) {
    const inv = findInventory(body, add.inv);
    const s = inv?.slots.find(x => x.empty);
    if (!s) { err(`${add.kind}: no free slot in ${add.inv}`); continue; }
    const subclass = itemSubclassFor(add.kind);
    if (!subclass) { err(`${add.kind}: this item kind can't be created`); continue; }
    const uid = maxObservedUid(body) + 1;
    const gear = subclass !== 'Item';
    const opts = gear ? { qty: 1, level: add.level ?? 1, quality: add.quality ?? 0 } : { qty: add.qty ?? 1 };
    body = fillSlot(body, s, encodeSlotEntry(uid, add.kind, subclass, opts));
    placements.push({ inv: add.inv, slot: s.index, kind: add.kind, ...opts });
    ok(`${add.kind}: added to ${add.inv} slot ${s.index + 1} (${gear ? `level ${opts.level}, quality ${opts.quality}` : `×${opts.qty}`}, uid ${uid})`);
  }

  return { body, log, errors: log.filter(l => !l.ok).map(l => l.msg), placements };
}

// Pack, unpack and re-parse; check each requested value.
export async function packAndVerify(state, body, edits, placements = []) {
  const packed = await pack(state.magic, state.header, body, state.encrypted, state.compressed);
  const re = (await unpack(packed)).body;
  const lines = [];
  const check = (cond, msg, expected) =>
    lines.push({ ok: !!cond, msg: cond || expected === undefined ? msg : `${msg} (expected ${expected})` });

  for (const [name, val] of Object.entries(edits.resources)) {
    const info = findResource(re, name);
    check(info?.value === val, `${RESOURCE_LABEL[name] || name}: ${info?.value ?? 'missing'}`, val);
  }

  if (Object.keys(edits.wanted).length) {
    const w = findWanted(re);
    for (const [key, want] of Object.entries(edits.wanted)) {
      const spec = WANTED_FIELDS.find(f => f.key === key);
      const got = w?.[key];
      // F32 fields round-trip through single precision.
      const okV = spec.kind === 'f32' ? got === Math.fround(want) : got === want;
      check(okV, `Wanted.${key}: ${got}`, want);
    }
  }

  if (edits.paths.length) {
    const prog = findProgress(re);
    for (const { path, field, val } of edits.paths) {
      const got = prog?.pathInfo.find(p => p.path === path)?.[field];
      check(got === val, `path ${path}.${field}: ${got}`, val);
    }
  }

  if (edits.companions.length) {
    const comps = enumerateCompanions(re);
    const before = enumerateCompanions(state.body);
    const ordinal = key => +key.slice(key.lastIndexOf('#') + 1);
    const removed = edits.companions.filter(cp => cp.remove);
    for (const name of new Set(removed.map(cp => cp.name))) {
      const want = before.filter(c => c.name === name).length - removed.filter(cp => cp.name === name).length;
      const got = comps.filter(c => c.name === name).length;
      check(got === want, `${name}: removed from roster`);
    }
    for (const cp of edits.companions) {
      if (cp.remove) continue;
      // A removed earlier namesake shifts this unit's ordinal down.
      const shift = removed.filter(x => x.name === cp.name && ordinal(x.key) < ordinal(cp.key)).length;
      const rt = comps.find(c => c.key === `${cp.name}#${ordinal(cp.key) - shift}`);
      const P = cp.label ?? cp.name;
      if (!rt) { check(false, `${P}: unit not found after patch`); continue; }
      if (cp.flags != null) check((rt.flags >>> 0) === (cp.flags >>> 0), `${P}.flags: ${hex(rt.flags)}`, hex(cp.flags));
      if (cp.personality != null) check(rt.personality === cp.personality, `${P}.personality: ${rt.personality}`, cp.personality);
      if (cp.class != null) check(rt.kind === cp.class, `${P}.class: ${rt.kind}`, cp.class);
      if (cp.resetBuild) {
        check(!rt.learntSkills?.length && rt.usedAp === 0 && rt.usedUpg === 0,
              `${P}: build reset (skills ${rt.learntSkills?.length ?? '?'}, used ${rt.usedAp}/${rt.usedUpg})`);
        if (cp.class != null) {
          const still = rt.slots.filter(s => s.kind === 'new').map(s => s.slot);
          check(!still.length, `${P}: unequipped${still.length ? ` (still: ${still.join(', ')})` : ''}`);
        }
      }
      for (const [f, v] of Object.entries(cp.ints || {})) check(rt[f] === v, `${P}.${f}: ${rt[f]}`, v);
      if (cp.rank != null) check(rt.rank === cp.rank, `${P}.rank: ${UNIT_RANK_NAMES[rt.rank]}`, UNIT_RANK_NAMES[cp.rank]);
      for (const [attr, total] of Object.entries(cp.stats || {})) {
        const got = sumUpgrades(rt, attr);
        check(got === total, `${P}.${attr}: ${signed(got)}`, signed(total));
      }
      for (const [slot, kind] of Object.entries(cp.equipKinds || {})) {
        const s = rt.slots.find(x => x.slot === slot);
        check(s?.item_kind === kind, `${P}.${slot}: ${s?.item_kind ?? 'missing'}`, kind);
      }
      for (const slot of cp.unequip || []) check(rt.slots.find(x => x.slot === slot)?.kind === 'null', `${P}.${slot}: empty`);
      for (const [slot, it] of Object.entries(cp.equipAdd || {})) {
        const s = rt.slots.find(x => x.slot === slot);
        check(s?.item_kind === it.kind && s.level === it.level && s.quality === it.quality,
              `${P}.${slot}: ${s?.item_kind ?? 'empty'} L${s?.level} Q${s?.quality}`, `${it.kind} L${it.level} Q${it.quality}`);
      }
      for (const { slot, field, val } of cp.equip || []) {
        const s = rt.slots.find(x => x.slot === slot);
        check(s?.[field] === val, `${P}.${slot}.${field}: ${s?.[field]}`, val);
      }
      const traits = new Map((rt.post?.traits || []).filter(t => t.kind === 'new').map(t => [t.trait_kind, t]));
      const jobs = new Map((rt.post?.jobsLevel || []).map(j => [j.job, j]));
      for (const [name, lv] of Object.entries(cp.professions || {})) {
        const t = traits.get(name), j = jobs.get(name);
        check((!t || t.level === lv) && (!j || j.level === lv) && (t || j),
              `${P}.${name}: ${j?.level ?? t?.level ?? 'missing'}`, lv);
      }
      for (const tn of cp.traitAdd || []) check(traits.has(tn), `${P}: trait ${tn} present`);
      for (const tn of cp.traitRemove || []) check(!traits.has(tn), `${P}: trait ${tn} gone`);
      const skills = new Set(rt.learntSkills || []);
      for (const s of cp.skillAdd || []) check(skills.has(s), `${P}: skill ${s} learnt`);
      for (const s of cp.skillRemove || []) check(!skills.has(s), `${P}: skill ${s} gone`);
    }
  }

  for (const ip of edits.inventory) {
    const s = findInventory(re, ip.inv)?.slots[ip.slot];
    if (ip.remove) {
      // The freed slot may have been reused by an added item.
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
    const s = findInventory(re, pl.inv)?.slots[pl.slot];
    const okP = s && !s.empty && s.item.item_kind === pl.kind && s.qty === pl.qty
      && (pl.level == null || (s.item.level === pl.level && s.item.quality === pl.quality));
    check(okP, `${pl.kind}: in ${pl.inv} slot ${pl.slot + 1}`);
  }

  return { allOk: lines.every(l => l.ok), lines, packed };
}
