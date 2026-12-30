// Smoke test over real saves: every save must be read exactly (to its last
// byte), then a broad set of edits is applied to each, the result re-packed,
// re-read and verified, and units that weren't edited must come out unchanged.
//
//   node tests/smoke.mjs [save-dir]      (default: the repo root)
//
// Needs Node 18+ (DecompressionStream, WebCrypto).

import fs from 'node:fs';
import path from 'node:path';
import { unpack } from '../web/js/codec.js';
import {
  ALL_TREE_SKILLS, BASE_STATS, EQUIPMENT_SLOT_NAMES, PROFESSION_LIST, TALENT_GROUPS, classBaseStat, itemStats, itemTooltip, FACTION_PASSIVE_GROUPS, PERSONALITY_VALUES, TRAIT_OPTIONS, UNIT_FLAG_BITS, isAnimalClass, isMountClass, traitLevels, addableItems, itemOptionsFor, itemsForSlot,
} from '../web/js/catalog.js';
import { CLASS_STATS, GEAR_SKILLS, ITEM_GEAR, UP_VALUE_LEVEL_REF } from '../web/js/gamedata.js';
import { ITEM_QUALITIES, RED_QUALITY } from '../web/js/limits.js';
import { buildModel } from '../web/js/save/model.js';
import { findInventories, findResources, slotRemovalBlocker } from '../web/js/save/inventory.js';
import { partyUnits, rosterRemovalBlocker, sumUpgrades } from '../web/js/save/unit.js';
import { slotBlocked, traitRemovalBlocker } from '../web/js/save/unit-edit.js';
import { findGameOptions, findProgress, findWanted } from '../web/js/save/world.js';
import { applyEdits, packAndVerify } from '../web/js/save/apply.js';

// --data-only: just the game data checks, which need no saves.
const dataOnly = process.argv[2] === '--data-only';
const dir = process.argv[2] || path.resolve(import.meta.dirname, '..');
const files = dataOnly ? [] : fs.readdirSync(dir).filter(f => f.endsWith('.dat') && f !== 'hlboot.dat').sort();
if (!files.length && !dataOnly) { console.error(`no .dat saves in ${dir}`); process.exit(2); }

const nudge = (v, lo = 0, hi = 100) => {
  for (const c of [v + 1, v - 1]) if (c >= lo && c <= hi) return c;
  return v;
};
// Values crossing the 1-byte / 5-byte varint boundary exercise re-encoding.
const cross = v => (v < 128 ? 4321 : 77);
const summarize = c => JSON.stringify([c.name, c.kind, c.level, c.ap, c.xp, c.rank, c.flags, c.personality, c.title,
  c.upgrades, c.learntSkills, c.slots.map(s => [s.item_kind, s.level, s.quality]),
  c.post.traits.map(t => [t.trait_kind, t.level]), c.post.jobsLevel.map(j => [j.job, j.level])]);
const TITLES = ['BoarsKilled', 'CraftsDone', 'EnemiesEngaged'];

let failed = 0;

// Class base stats: every class starts at its listed value and reaches its
// upValue at UP_VALUE_LEVEL_REF.
{
  const bad = [];
  for (const [kind, stats] of Object.entries(CLASS_STATS))
    for (const [attr, [value, up, ap = 0]] of Object.entries(stats))
      for (const [lvl, want] of [[1, value + ap], [UP_VALUE_LEVEL_REF, (value > 0 ? (up ?? value) : value) + ap]])
        if (classBaseStat(kind, attr, lvl) !== want) bad.push(`${kind}.${attr}@${lvl}: ${classBaseStat(kind, attr, lvl)} ≠ ${want}`);
  if (BASE_STATS.some(([, a]) => classBaseStat('Civil', a, 7) == null)) bad.push('Civil base stats missing');
  if (bad.length) { failed++; console.log(`✗ class base stats: ${bad.slice(0, 5).join('; ')}`); }
  else console.log(`✓ class base stats: ${Object.keys(CLASS_STATS).length} classes`);
}
// Gear stats: every gear item gives whole, finite stats at every level and
// quality, never lower at a higher level (bonuses only grow), and a required
// level within the game's range.
{
  const bad = [];
  for (const kind of Object.keys(ITEM_GEAR)) for (const q of ITEM_QUALITIES) {
    let prev = null;
    for (let lvl = 1; lvl <= UP_VALUE_LEVEL_REF; lvl++) {
      const st = itemStats(kind, lvl, q);
      if (st.bonuses.some(b => !Number.isInteger(b.value))) bad.push(`${kind}@${lvl}q${q}: non-integer stat`);
      if (st.requiredLevel < 0 || st.requiredLevel > UP_VALUE_LEVEL_REF) bad.push(`${kind}@${lvl}: required level ${st.requiredLevel}`);
      for (const b of st.bonuses) {
        const p = prev?.find(x => x.attr === b.attr);
        if (p && b.value >= 0 && b.value < p.value) bad.push(`${kind}.${b.attr}@${lvl}q${q}: ${p.value} → ${b.value}`);
      }
      prev = st.bonuses;
    }
  }
  // Tooltips describe what every gear skill does, with no placeholder left.
  for (const kind of Object.keys(ITEM_GEAR)) {
    const text = itemTooltip(kind).join('\n');
    if (/::|[<>[\]]|undefined|NaN/.test(text)) bad.push(`${kind} tooltip: ${text}`);
    for (const id of ITEM_GEAR[kind].slice(2, 4)) if (id && !GEAR_SKILLS[id]?.every(([, t]) => t)) bad.push(`${kind}: ${id} has no description`);
  }
  if (bad.length) { failed++; console.log(`✗ gear stats: ${bad.slice(0, 5).join('; ')}`); }
  else console.log(`✓ gear stats: ${Object.keys(ITEM_GEAR).length} items`);
}
for (const f of files) {
  const t0 = performance.now();
  let state, m;
  try {
    state = await unpack(new Uint8Array(fs.readFileSync(path.join(dir, f))));
    m = buildModel(state.body);
  } catch (e) { console.log(`✗ ${f}: ${e.message}`); failed++; continue; }
  const body = state.body;
  const comps = partyUnits(m);
  // Every equipment slot the save's st.Unit has must be read (the list grew
  // to 10 with horseWeapon in 1.0.49836).
  const slotFields = m.header.schemas.get('st.Unit').fields.filter(x => EQUIPMENT_SLOT_NAMES.includes(x.name)).length;
  const short = comps.find(c => c.slots.length !== slotFields || c.slots.length < 9);
  if (short) { console.log(`✗ ${f}: ${short.name} has ${short.slots.length} of ${slotFields} equipment slots`); failed++; continue; }
  const res = findResources(m);
  const invs = findInventories(m);
  const wanted = findWanted(m), prog = findProgress(m);

  const edits = { resources: {}, wanted: {}, paths: [], companions: [], inventory: [], inventoryAdd: [], options: {} };
  const gameOpts = findGameOptions(m);
  if (gameOpts) edits.options.noScaling = !gameOpts.noScaling;          // flip region-locked / adaptive
  for (const r of res) edits.resources[r.name] = cross(r.value);
  if (wanted) Object.assign(edits.wanted, { current: wanted.current + 0.1, active: !wanted.active });
  const p0 = prog?.pathInfo.find(p => p.path);
  if (p0) edits.paths.push({ path: p0.path, field: 'xp', val: cross(p0.xp) });
  // Troop talents: learn one (the second Valour talent if missing) and forget one.
  if (prog?.meta_off != null) {
    const add = ['ActionPointBonus2', ...TALENT_GROUPS.flatMap(([, ids]) => ids)].find(t => !prog.learntMeta.includes(t));
    edits.talents = { add: [add], remove: prog.learntMeta.slice(0, 1) };
  }

  // Inventories: change a stack, level up a piece of gear, remove one item,
  // add a stackable and a weapon into empty slots.
  const used = new Set();
  const pickSlot = pred => { for (const i of invs) for (const sl of i.slots) if (!sl.empty && !used.has(i.id + sl.index) && pred(sl, i)) { used.add(i.id + sl.index); return [i, sl]; } return []; };
  const [si, stack] = pickSlot(sl => sl.item.subclass === 'Item');
  if (stack) edits.inventory.push({ inv: si.id, slot: stack.index, name: stack.item.item_kind, qty: cross(stack.qty) });
  const [gi, gear] = pickSlot(sl => sl.item.level_off != null);
  if (gear) edits.inventory.push({ inv: gi.id, slot: gear.index, name: gear.item.item_kind, level: nudge(gear.item.level, 1, 15), quality: gear.item.quality === RED_QUALITY ? 3 : RED_QUALITY });
  const [ri, rm] = pickSlot(sl => !slotRemovalBlocker(m, sl));
  if (rm) edits.inventory.push({ inv: ri.id, slot: rm.index, name: rm.item.item_kind, remove: true });
  const carried = invs.find(i => i.id === 'carried');
  const free = carried ? carried.slots.filter(x => x.empty).length + (ri === carried ? 1 : 0) : 0;
  const all = addableItems();
  if (free >= 1) edits.inventoryAdd.push({ inv: 'carried', kind: all.find(([t]) => t === 'Component')[1][0], qty: 3 });
  if (free >= 2) edits.inventoryAdd.push({ inv: 'carried', kind: all.find(([t]) => t === 'Sword')[1][0], level: 4, quality: 2 });

  const allTraits = TRAIT_OPTIONS.flatMap(([, names]) => names);
  const edited = new Set();
  const pickEdits = (c, i) => {
    const cp = { key: c.key, name: c.name, label: c.name, ints: { level: nudge(c.level, 1, 15), xp: cross(c.xp) },
                 rank: c.rank === 3 ? 2 : 3, flags: c.flags ^ (1 << UNIT_FLAG_BITS.HideHelmet),
                 stats: { Strength: sumUpgrades(c, 'Strength') + 1 },
                 ...(c.personality_off != null ? { personality: PERSONALITY_VALUES.find(p => p !== c.personality) } : {}),
                 title: c.title ? null : TITLES[i % TITLES.length] };
    const have = new Set(c.post.traits.map(t => t.trait_kind));
    cp.traitAdd = [allTraits.find(t => !have.has(t) && !/^Tavern/.test(t))];
    // Subclasses (1.0.49836+): a lycanthrope form and the horseman class.
    if (i >= 2 && c.sub?.plagued?.canAdd && !c.sub.plagued.obj && !c.sub.werewolf.kind && !isAnimalClass(c.kind)) cp.plagued = i % 2 ? 'mad' : 'dormant';
    else if (c.sub?.werewolf.canAdd && !c.sub.werewolf.kind && !have.has('Werewolf') && cp.traitAdd[0] !== 'Werewolf') { cp.werewolf = i ? 'WerewolfBear' : 'Werewolf'; if (i) cp.injection = 'WerewolfMetabolic'; else cp.injections = ['WerewolfPackInstinct', 'WerewolfCorrosiveBite']; }

    if (c.sub?.horseman.canAdd && !c.sub.horseman.obj) cp.horseman = true;
    if (cp.horseman || c.sub?.horseman.obj) cp.horsemanSkills = { levels: { CrucialPrep: 2, SteelBulwark: 1, PreciseMomentum: 1, SupremeKnight: 0 }, active: ['CrucialPrep', 'PreciseMomentum'] };
    const removable = c.post.traits.find(t => t.kind === 'new' && t.isRef === false && t.level <= 0 && !t.hasEmbeddedUnit);
    if (removable) cp.traitRemove = [removable.trait_kind];
    const job = c.post.jobsLevel[0];
    if (job) cp.professions = { [job.job]: nudge(job.level, 0, 5) };
    const w = c.slots.find(s => s.kind === 'new' && s.level_off != null);
    if (w) cp.equip = [{ slot: w.slot, field: 'level', val: nudge(w.level, 1, 15) }];
    const swap = c.slots.find(s => s.kind === 'new' && s !== w && itemOptionsFor(s.item_kind, s.slot, c));
    if (swap) cp.equipKinds = { [swap.slot]: itemOptionsFor(swap.item_kind, swap.slot, c).flatMap(([, ids]) => ids).find(id => id !== swap.item_kind) };
    const empty = c.slots.find(s => s.kind === 'null' && itemsForSlot(s.slot, c));
    if (empty) cp.equipAdd = { [empty.slot]: { kind: itemsForSlot(empty.slot, c)[0][1][0], level: 3, quality: 1 } };
    // one class-tree skill and one faction passive (e.g. the Guard's Lawful Fervour)
    cp.skillAdd = [ALL_TREE_SKILLS.find(s => !c.learntSkills.includes(s)),
                   FACTION_PASSIVE_GROUPS.flatMap(([, ids]) => ids).find(s => !c.learntSkills.includes(s))];
    if (c.learntSkills.length) cp.skillRemove = [c.learntSkills[0]];
    edited.add(c.key);
    return cp;
  };
  comps.slice(0, 2).forEach((c, i) => edits.companions.push(pickEdits(c, i)));
  // Change a unit's class and swap its weapon for one the new class wields.
  const swapper = comps.find(c => !edited.has(c.key) && c.slots.some(s => s.slot === 'weapon' && s.kind === 'new' && !slotBlocked(c, s)));
  if (swapper) {
    const cls = ['Bowman', 'Swordman'].find(k => k !== swapper.kind);
    const kind = itemsForSlot('weapon', { ...swapper, kind: cls })[0][1][0];
    edits.companions.push({ key: swapper.key, name: swapper.name, label: swapper.name, class: cls,
                            unequip: ['weapon'], equipAdd: { weapon: { kind, level: 2, quality: 1 } } });
    edited.add(swapper.key);
  }
  // Professions: switch one unit's profession, give one without a profession one.
  for (const c of [comps.find(c => !edited.has(c.key) && c.job), comps.find(c => !edited.has(c.key) && !c.job)]) {
    if (!c) continue;
    const have = new Set(c.post.traits.map(t => t.trait_kind));
    const job = PROFESSION_LIST.find(j => !have.has(j));
    // the new one at level 4, plus two the unit never had, only remembered
    const had = new Set([...have, ...c.post.jobsLevel.map(j => j.job), job]);
    const extra = PROFESSION_LIST.filter(j => !had.has(j)).slice(0, 2);
    edits.companions.push({ key: c.key, name: c.name, label: c.name, job, professions: { [job]: 4, ...Object.fromEntries(extra.map((j, i) => [j, 5 - i])) } });
    edited.add(c.key);
  }
  const removable = comps.find(c => !edited.has(c.key) && !rosterRemovalBlocker(c));
  if (removable) { edits.companions.push({ key: removable.key, name: removable.name, remove: true }); edited.add(removable.key); }

  const { body: out, header, errors, placements } = applyEdits(body, edits, state.header);
  const verify = await packAndVerify(state, out, edits, placements, header);
  const after = partyUnits(buildModel(out));
  const drift = comps.filter(c => !edited.has(c.key)).filter(c => {
    const a = after.find(x => x.uid === c.uid);
    return !a || summarize(a) !== summarize(c);
  });

  const ok = !errors.length && verify.allOk && !drift.length;
  if (!ok) failed++;
  const items = invs.reduce((n, i) => n + i.slots.filter(x => !x.empty).length, 0);
  console.log(`${ok ? '✓' : '✗'} ${f}: ${m.objects.length} objects, ${comps.length} units, ${res.length} resources, `
    + `${items} items in ${invs.map(i => i.id).join('/')}, ${verify.lines.length} checks`
    + `${removable ? ', 1 removal' : ''} (${Math.round(performance.now() - t0)} ms)`);
  for (const e of errors) console.log(`    apply: ${e}`);
  for (const l of verify.lines) if (!l.ok) console.log(`    verify: ${l.msg}`);
  for (const c of drift) console.log(`    drift: ${c.name} changed without being edited`);

  // Professions taken away: the current one kept as a remembered level, or
  // removed altogether along with every other one.
  {
    const c = comps.find(x => x.job && PROFESSION_LIST.includes(x.job)), bad = [];
    const others = c ? c.post.jobsLevel.map(j => j.job).filter(j => j !== c.job && PROFESSION_LIST.includes(j)) : [];
    for (const more of c ? [{ job: null }, { job: null, professionRemove: [c.job, ...others] }, ...others.slice(0, 1).map(o => ({ job: o, professionRemove: [c.job] }))] : []) {
      const e = { resources: {}, wanted: {}, paths: [], companions: [{ key: c.key, name: c.name, ...more }], inventory: [], inventoryAdd: [] };
      const r = applyEdits(body, e, state.header), v = await packAndVerify(state, r.body, e, r.placements, r.header);
      const then = partyUnits(buildModel(r.body)), me = then.find(x => x.uid === c.uid);
      bad.push(...r.errors, ...v.lines.filter(l => !l.ok).map(l => l.msg));
      if (!more.professionRemove && me.post.jobsLevel.find(j => j.job === c.job)?.level == null) bad.push(`${c.job} level forgotten`);
      if (comps.some(x => x !== c && summarize(then.find(y => y.uid === x.uid)) !== summarize(x))) bad.push('another unit changed');
    }
    if (bad.length) failed++;
    console.log(`  ${bad.length ? '✗' : c ? '✓' : '–'} profession removal${c ? '' : ' (nobody has one)'}${bad.length ? `: ${bad.slice(0, 5).join('; ')}` : ''}`);
  }

  // Trait targets, one after the other on the same save: couples between units
  // stored early and late (either way round, so definitions move), a pet and
  // its owner, a change of partner, then every added trait removed again. No
  // object may be lost, and at the end all units are as they were.
  {
    const people = comps.filter(c => !isAnimalClass(c.kind)), animals = comps.filter(c => isAnimalClass(c.kind));
    const a = people[0], z = people.at(-1), mid = people[Math.floor(people.length / 2)];
    const free = (c, t) => !c.post.traits.some(x => x.trait_kind === t);
    const steps = [];
    const add = (c, t, to) => steps.push([`${t} of ${to.name}`, { key: c.key, name: c.name, ...(free(c, t) && !steps.some(([, s]) => s.key === c.key && s.traitAdd?.includes(t)) ? { traitAdd: [t] } : {}), traitTargets: { [t]: to.uid } }]);
    if (people.length > 2 && [a, z, mid].every(c => ['Relationship', 'Admirer'].every(t => free(c, t)))) {
      add(a, 'Relationship', z); add(z, 'Admirer', a); add(a, 'Admirer', mid); add(mid, 'Admirer', z); add(a, 'Relationship', mid);
    }
    const pet = animals.at(-1);
    if (pet && free(pet, 'Pet') && free(a, 'AnimalOwner')) add(a, 'AnimalOwner', pet);
    let b = body, bad = [];
    const run = async (name, cp) => {
      const e = { resources: {}, wanted: {}, paths: [], companions: [cp], inventory: [], inventoryAdd: [] };
      const r = applyEdits(b, e, state.header), v = await packAndVerify(state, r.body, e, r.placements, r.header);
      bad.push(...r.errors.map(x => `${name}: ${x}`), ...v.lines.filter(l => !l.ok).map(l => `${name}: ${l.msg}`));
      b = r.body;
    };
    for (const [name, cp] of steps) await run(name, cp);
    const now = () => partyUnits(buildModel(b));
    const target = (c, t) => now().find(x => x.uid === c.uid).post.traits.find(x => x.trait_kind === t)?.target_uid;
    if (steps.length >= 5 && (target(mid, 'Relationship') !== a.uid || target(z, 'Relationship') !== a.uid)) bad.push('couple not mirrored');
    if (pet && steps.some(([n]) => n.startsWith('AnimalOwner')) && target(pet, 'Pet') !== a.uid) bad.push('pet has no owner');
    for (const c of now()) {
      const extra = c.post.traits.filter(t => !comps.find(x => x.uid === c.uid).post.traits.some(o => o.uid === t.uid));
      for (const t of extra) if (traitRemovalBlocker(c, t)) bad.push(`${c.name}: ${t.trait_kind} can't be removed`);
      if (extra.length) await run('removal', { key: c.key, name: c.name, traitRemove: extra.map(t => t.trait_kind) });
    }
    const m2 = buildModel(b);
    if (m2.objects.length !== m.objects.length) bad.push(`${m.objects.length} objects became ${m2.objects.length}`);
    if (comps.some(c => summarize(now().find(x => x.uid === c.uid)) !== summarize(c))) bad.push('a unit changed');
    if (bad.length) failed++;
    console.log(`  ${bad.length ? '✗' : '✓'} trait targets: ${steps.length} steps${b.length === body.length ? '' : ` (${b.length - body.length} bytes)`}${bad.length ? `\n    ${bad.slice(0, 6).join('\n    ')}` : ''}`);
  }

  // Mounts (1.0.49836+), each scenario from the untouched save: every rider
  // dismounts; an unmounted horseman takes each horse in turn (its rider, if
  // any, dismounts); a rider loses the horseman class; a horse's trait level.
  const horses = comps.filter(c => isMountClass(c.kind)), riders = comps.filter(c => c.sub?.horseman.obj);
  if (horses.length && riders.length) {
    const blank = () => ({ resources: {}, wanted: {}, paths: [], companions: [], inventory: [], inventoryAdd: [] });
    const cp = (c, more) => ({ key: c.key, name: c.name, label: c.name, ...more });
    const scenarios = [
      ['all on foot', riders.filter(c => c.mount).map(c => cp(c, { mount: null }))],
      ...horses.map(h => [`${h.name} changes rider`, [cp(riders.find(c => c.mount?.uid !== h.uid) || riders[0], { mount: h.uid })]]),
      ['a rider loses the class', riders.filter(c => c.mount).slice(0, 1).map(c => cp(c, { horseman: false }))],
      ['horse trait level', horses.filter(h => h.post.traits.some(t => traitLevels(t.trait_kind) > 1)).slice(0, 1)
        .map(h => cp(h, { traitLevels: { [h.post.traits.find(t => traitLevels(t.trait_kind) > 1).trait_kind]: 3 }, traitAdd: ['Legendary'] }))],
    ].filter(([, list]) => list.length);
    let bad = 0, checks = 0;
    for (const [name, list] of scenarios) {
      const e = { ...blank(), companions: list };
      const r = applyEdits(body, e, state.header);
      const v = await packAndVerify(state, r.body, e, r.placements, r.header);
      const then = partyUnits(buildModel(r.body));
      // every party unit is still there, and no horse has two riders
      const lost = comps.filter(c => !then.some(x => x.uid === c.uid)).map(c => c.name);
      const twice = horses.filter(h => then.filter(x => x.sub?.horseman.mount_uid === h.uid).length > 1).map(h => h.name);
      checks += v.lines.length;
      if (r.errors.length || !v.allOk || lost.length || twice.length) {
        bad++;
        console.log(`    ✗ mounts · ${name}: ${[...r.errors, ...v.lines.filter(l => !l.ok).map(l => l.msg), ...lost.map(n => `${n} lost`), ...twice.map(n => `${n} has two riders`)].join('; ')}`);
      }
    }
    // Two steps: a rider loses the class (its horse is then stored further on
    // in the save), then gets it back and mounts again.
    const back = riders.find(c => c.mount);
    if (back) {
      const e1 = { ...blank(), companions: [cp(back, { horseman: false })] };
      const r1 = applyEdits(body, e1, state.header);
      const e2 = { ...blank(), companions: [cp(back, { horseman: true, mount: back.mount.uid })] };
      const r2 = applyEdits(r1.body, e2, r1.header);
      const v = await packAndVerify(state, r2.body, e2, r2.placements, r2.header);
      const then = partyUnits(buildModel(r2.body));
      scenarios.push(['class removed, re-added and mounted']); checks += v.lines.length;
      if (r1.errors.length || r2.errors.length || !v.allOk || then.length !== comps.length) {
        bad++;
        console.log(`    ✗ mounts · remount: ${[...r1.errors, ...r2.errors, ...v.lines.filter(l => !l.ok).map(l => l.msg)].join('; ')}`);
      }
    }
    if (bad) failed++;
    console.log(`  ${bad ? '✗' : '✓'} mounts: ${scenarios.length} scenarios (${scenarios.map(([n]) => n).join(', ')}), ${checks} checks`);
  }
}
if (dataOnly) console.log(failed ? '\ngame data checks failed' : '\ngame data checks passed (no saves tested)');
else console.log(failed ? `\n${failed} of ${files.length} saves failed` : `\nall ${files.length} saves passed`);
process.exit(failed ? 1 : 0);
