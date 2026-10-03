// Smoke test over real saves: parse every .dat in a directory, apply a broad
// set of edits to each, then re-pack, re-parse and verify. Also checks that
// units that weren't edited come out unchanged.
//
//   node tests/smoke.mjs [save-dir]      (default: the repo root)
//
// Needs Node 18+ (DecompressionStream, WebCrypto).

import fs from 'node:fs';
import path from 'node:path';
import { unpack, varintWidth } from '../web/js/codec.js';
import {
  ALL_TREE_SKILLS, RESOURCES, TRAIT_OPTIONS, PERSONALITY_VALUES, UNIT_FLAG_BITS, itemOptionsFor,
} from '../web/js/catalog.js';
import { scanResources, findTeamInventory } from '../web/js/save/resources.js';
import { enumerateCompanions, rosterRemovalBlocker, sumUpgrades } from '../web/js/save/unit.js';
import { findProgress, findWanted } from '../web/js/save/world.js';
import { applyEdits, packAndVerify } from '../web/js/save/apply.js';
import { hiddenTraitMayExist } from '../web/js/save/unit-edit.js';

const dir = process.argv[2] || path.resolve(import.meta.dirname, '..');
const files = fs.readdirSync(dir).filter(f => f.endsWith('.dat') && f !== 'hlboot.dat').sort();
if (!files.length) { console.error(`no .dat saves in ${dir}`); process.exit(2); }

// Nudge a value by ±1 without changing its varint width.
const nudge = (v, lo = 0, hi = 100) => {
  for (const c of [v + 1, v - 1]) if (c >= lo && c <= hi && varintWidth(c) === varintWidth(v)) return c;
  return v;
};
const summarize = c => JSON.stringify([c.kind, c.level, c.ap, c.xp, c.rank, c.flags, c.personality,
  c.upgrades, c.learntSkills, c.slots.map(s => [s.item_kind, s.level, s.quality]),
  c.post?.traits.map(t => [t.trait_kind, t.level]), c.post?.jobsLevel.map(j => [j.job, j.level])]);

let failed = 0;
for (const f of files) {
  const raw = new Uint8Array(fs.readFileSync(path.join(dir, f)));
  const t0 = performance.now();
  let state;
  try { state = await unpack(raw); } catch (e) { console.log(`✗ ${f}: ${e.message}`); failed++; continue; }
  const body = state.body;
  const comps = enumerateCompanions(body);
  const res = scanResources(body, RESOURCES.map(([n]) => n));
  const inv = findTeamInventory(body);
  const wanted = findWanted(body);
  const prog = findProgress(body);

  const edits = { resources: {}, wanted: {}, paths: [], companions: [], inventory: [] };
  for (const r of res) edits.resources[r.name] = nudge(r.value, 0, 1e8);
  if (wanted) Object.assign(edits.wanted, { current: wanted.current + 0.1, active: !wanted.active });
  const p0 = prog?.pathInfo.find(p => p.path);
  if (p0) edits.paths.push({ path: p0.path, field: 'xp', val: nudge(p0.xp, 0, 1e7) });
  if (inv.length) edits.inventory.push({ id: inv[0].id, name: inv[0].name, qty: nudge(inv[0].qty, 0, 1e8) });

  const allTraits = TRAIT_OPTIONS.flatMap(([, names]) => names);
  const edited = new Set();
  const pickEdits = c => {
    const cp = { key: c.key, name: c.name, ints: { level: nudge(c.level), xp: nudge(c.xp, 0, 1e7) },
                 rank: c.rank === 3 ? 2 : 3,
                 flags: c.flags ^ (1 << UNIT_FLAG_BITS.HideHelmet) };
    if (c.upgrades) cp.stats = { Strength: sumUpgrades(c, 'Strength') + 1 };
    if (c.personality) cp.personality = PERSONALITY_VALUES.find(p => p !== c.personality);
    if (c.post) {
      const have = new Set(c.post.traits.map(t => t.trait_kind));
      cp.traitAdd = [allTraits.find(t => !have.has(t) && !/^Tavern/.test(t) && (!c.post.partial || !hiddenTraitMayExist(body, c.post, t)))];
      const rm = c.post.traits.find(t => t.kind === 'new' && !t.hasEmbeddedUnit && t.level <= 0);
      if (rm) cp.traitRemove = [rm.trait_kind];
      const job = c.post.jobsLevel[0];
      if (job) cp.professions = { [job.job]: nudge(job.level) };
    }
    const w = c.slots.find(s => s.kind === 'new' && s.level_off != null);
    if (w) cp.equip = [{ slot: w.slot, field: 'level', val: nudge(w.level, 0, 1e6) }];
    const swap = c.slots.find(s => s.kind === 'new' && itemOptionsFor(s.item_kind));
    if (swap) cp.equipKinds = { [swap.slot]: itemOptionsFor(swap.item_kind).flatMap(([, ids]) => ids).find(id => id !== swap.item_kind) };
    if (c.learntSkills) {
      cp.skillAdd = [ALL_TREE_SKILLS.find(s => !c.learntSkills.includes(s))];
      if (c.learntSkills.length) cp.skillRemove = [c.learntSkills[0]];
    }
    edited.add(c.key);
    return cp;
  };
  if (comps[0]) edits.companions.push(pickEdits(comps[0]));
  // A second unit sharing a name with an earlier one exercises key ordinals.
  const twin = comps.find(c => !c.key.endsWith('#1'));
  if (twin) edits.companions.push(pickEdits(twin));
  // Remove one unit when the roster allows it.
  const removable = comps.find(c => !edited.has(c.key) && !rosterRemovalBlocker(body, comps, c));
  if (removable) { edits.companions.push({ key: removable.key, name: removable.name, remove: true }); edited.add(removable.key); }

  const { body: out, errors } = applyEdits(body, edits);
  const verify = await packAndVerify(state, out, edits);
  const after = enumerateCompanions(out);
  const untouched = comps.filter(c => !edited.has(c.key) && c.name !== removable?.name);
  const drift = untouched.filter(c => {
    const a = after.find(x => x.key === c.key);
    return !a || summarize(a) !== summarize(c);
  });

  const ok = !errors.length && verify.allOk && !drift.length;
  if (!ok) failed++;
  const ms = Math.round(performance.now() - t0);
  console.log(`${ok ? '✓' : '✗'} ${f}: ${comps.length} units, ${res.length} resources, ${inv.length} items, `
    + `${verify.lines.length} checks${removable ? ', 1 removal' : ''}${twin ? `, twin ${twin.key}` : ''} (${ms} ms)`);
  for (const e of errors) console.log(`    apply: ${e}`);
  for (const l of verify.lines) if (!l.ok) console.log(`    verify: ${l.msg}`);
  for (const c of drift) console.log(`    drift: ${c.key} changed without being edited`);
}
console.log(failed ? `\n${failed} of ${files.length} saves failed` : `\nall ${files.length} saves passed`);
process.exit(failed ? 1 : 0);
