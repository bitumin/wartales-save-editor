// st.Unit parsing: party members (companions and prisoners), their
// progression block, upgrades, equipment, traits, jobsLevel and personality.
//
// Units are located heuristically: every st.Unit CLID hit followed by a
// plausible name is a candidate, and a candidate counts only if its
// progression block parses. Offsets returned here are into the body passed
// in; any splice invalidates them, so callers re-locate after byte shifts.

import {
  clidHex, findAll, indexOfBytes, isPrintableAscii, skipPersist,
  textDecoderStrict, textEncoder, tryReadString, tryReadVarint,
} from '../codec.js';
import {
  EQUIPMENT_SLOT_NAMES, FLAG_PRISONER, KNOWN_ATTRS, PERSONALITY_VALUES,
} from '../catalog.js';
import { LIMITS } from '../limits.js';

const inRange = (v, [lo, hi]) => v >= lo && v <= hi;

// On-wire CLIDs (2-byte BE). See the hxbit CLID hash in the game bytecode.
export const UNIT_CLID       = new Uint8Array([0x91, 0x6a]);   // st.Unit
export const UNIT_TRAIT_CLID = 'ff75';                         // st.UnitTrait
const STATUS_CLID            = 'a451';                         // st.Status
export const ITEM_CLIDS = new Map([                            // Item subclasses
  ['0c5c', 'Item'], ['7ef7', 'Armor'], ['3e79', 'Helmet'],
  ['0db7', 'Tool'], ['33c1', 'BrewBarrel'], ['1f7c', 'Weapon'],
  ['d9cc', 'Consumable'],
]);
const isUnitClidAt = (b, p) => p + 2 <= b.length && b[p] === 0x91 && b[p + 1] === 0x6a;

// Per Item-subclass body layout after `persist + kind + flags`. Only level
// and quality offsets are captured; the rest is walked past.
const ITEM_BODY_LAYOUT = {
  Armor:      [['quality','int'],['level','int'],['damages','int'],
               ['slots','arrItem'],['color','int'],['colorBottom','int']],
  Helmet:     [['quality','int'],['level','int'],['damages','int'],
               ['slots','arrItem'],['color','int'],['colorBottom','int'],
               ['sealSrc','string']],
  Weapon:     [['quality','int'],['level','int'],['oils','arrOils']],
  Consumable: [['usage','int']],
  Tool:       [['inventory','refNull'],['selectedUnits','arrString'],['specialCounter','int']],
  BrewBarrel: [['inventory','refNull'],['selectedUnits','arrString'],['specialCounter','int'],
               ['barrels','arrBarrels']],
  Item:       [],
};

// =========================================================
//  UNIT CANDIDATES
// =========================================================
// st.Unit CLID + st.StatePersist tag (2 = active party, 1 = reserve roster
// and prisoners) + name. A name may be in any script; only invalid UTF-8 and
// control characters are rejected.
function* enumerateUnitNames(body) {
  for (const m of findAll(body, UNIT_CLID)) {
    const persist = body[m + 2];
    if (persist !== 1 && persist !== 2) continue;
    const off = m + 3;
    if (off >= body.length) continue;
    const plus1 = body[off];
    if (plus1 < 2 || plus1 > 31) continue;   // 1..30 bytes
    let name;
    try { name = textDecoderStrict.decode(body.subarray(off + 1, off + plus1)); }
    catch { continue; }
    let valid = true;
    for (const ch of name) {
      const o = ch.codePointAt(0);
      if (o < 0x20 || (o >= 0x7f && o <= 0x9f)) { valid = false; break; }
    }
    if (valid) yield [off, name];
  }
}

// =========================================================
//  PROGRESSION BLOCK — originRegion … pastAttributesUps + rank
// =========================================================
export function findCompanionBlock(body, nameOff, searchLimit = 1500) {
  const end = Math.min(body.length, nameOff + searchLimit);
  for (let off = nameOff + 1; off < end; off++) {
    const rs = tryReadString(body, off); if (!rs) continue;
    const [origin] = rs; let cur = rs[1];
    if (!origin || origin.length < 3 || origin.length > 30 || !isPrintableAscii(origin)) continue;
    if (cur >= body.length) continue;
    const flag = body[cur++];                                   // skinTextureIndex null<i32>
    if (flag !== 0 && flag !== 1) continue;
    if (flag === 1) { const r = tryReadVarint(body, cur); if (!r) continue; cur = r[1]; }
    const fields = {};
    let ok = true;
    for (const [key, range] of [['level', LIMITS.unitLevel], ['ap', LIMITS.unitAptitude]]) {
      const r = tryReadVarint(body, cur);
      if (!r || !inRange(r[0], range)) { ok = false; break; }
      fields[key] = r[0]; fields[`${key}_off`] = cur; cur = r[1];
    }
    if (!ok) continue;
    if (cur >= body.length || body[cur] !== 0x01) continue;     // aptitudePointsPreselect: empty
    cur += 1;
    for (const [key, range] of [['usedAp', LIMITS.unitUsedAp], ['usedUpg', LIMITS.unitUsedUpg],
                                ['xp', LIMITS.unitXp]]) {
      const r = tryReadVarint(body, cur);
      if (!r || !inRange(r[0], range)) { ok = false; break; }
      fields[key] = r[0]; fields[`${key}_off`] = cur; cur = r[1];
    }
    if (!ok) continue;
    const rp = tryReadVarint(body, cur); if (!rp) continue;
    cur = rp[1];
    const paUps = [];
    for (let i = 0; i < rp[0] - 1; i++) {
      const s = tryReadString(body, cur);
      if (!s || s[0] === null || s[0].length > 50) { ok = false; break; }
      paUps.push(s[0]); cur = s[1];
    }
    if (!ok) continue;
    if (cur >= body.length) continue;
    const rank = body[cur];
    if (rank > 3) continue;                                     // enum<UnitRank> 0..3
    return { name_off: nameOff, origin_region: origin, origin_off: off,
             ...fields, paUps, rank, rank_off: cur };
  }
  return null;
}

// =========================================================
//  UPGRADES BLOCK — overrideUnitClass + upgrades + learntSkills + status + skillLevels
// =========================================================
export const looksLikeSkill = s => !!s && s.length >= 2 && s.length <= 30 && /^[A-Za-z][A-Za-z0-9_]*$/.test(s);

// PArray<PSerializable<st.Status>>: uid + (new: CLID + body | existing: nothing).
function skipStatusArray(body, p) {
  const rv = tryReadVarint(body, p); if (!rv) return null;
  let [n_p1, q] = rv;
  if (!(n_p1 >= 0 && n_p1 <= 30)) return null;
  for (let i = 0; i < n_p1 - 1; i++) {
    const r = tryReadVarint(body, q); if (!r) return null;
    let p2 = r[1];
    if (p2 + 2 <= body.length && clidHex(body, p2) === STATUS_CLID) {
      p2 = skipPersist(body, p2 + 2); if (p2 == null) return null;
      if (p2 >= body.length) return null;
      if (body[p2] === 0) p2 += 1;                              // unit ref: null
      else {                                                    // or existing uid
        const ru = tryReadVarint(body, p2); if (!ru) return null;
        if (isUnitClidAt(body, ru[1])) return null;
        p2 = ru[1];
      }
      const rk = tryReadString(body, p2); if (!rk) return null; p2 = rk[1];   // kind
      for (let k = 0; k < 2; k++) {                                         // count, tempCount
        const ri = tryReadVarint(body, p2); if (!ri) return null; p2 = ri[1];
      }
      const rs = tryReadVarint(body, p2); if (!rs) return null;
      p2 = rs[1];
      for (let j = 0; j < rs[0] - 1; j++) {                                 // sources
        const s = tryReadString(body, p2); if (!s) return null; p2 = s[1];
      }
      const rc = tryReadVarint(body, p2); if (!rc) return null;             // cancelCount
      q = rc[1];
    } else q = p2;
  }
  return q;
}

function skipSkillLevelsMap(body, p) {
  const rv = tryReadVarint(body, p); if (!rv) return null;
  let [n_p1, q] = rv;
  if (!(n_p1 >= 0 && n_p1 <= 100)) return null;
  for (let i = 0; i < n_p1 - 1; i++) {
    const s = tryReadString(body, q); if (!s) return null;
    const r = tryReadVarint(body, s[1]); if (!r) return null;
    q = r[1];
  }
  return q;
}

function tryParseUpgradesBlock(body, off, originOff) {
  const ro = tryReadString(body, off); if (!ro) return null;
  if (ro[0] != null && ro[0].length > 30) return null;
  let cur = ro[1];
  const upgrades_lp1_off = cur;
  const ru = tryReadVarint(body, cur); if (!ru) return null;
  const up_lp1 = ru[0]; cur = ru[1];
  if (!(up_lp1 >= 0 && up_lp1 <= LIMITS.upgradeEntries + 1)) return null;
  const upgrades = [];
  for (let i = 0; i < up_lp1 - 1; i++) {
    const rb = tryReadVarint(body, cur); if (!rb) return null;
    const bm = rb[0] - 1; cur = rb[1];
    if (bm !== 0 && bm !== 1) return null;
    let a = null;
    if (bm & 1) {
      const rs = tryReadString(body, cur); if (!rs) return null;
      a = rs[0]; cur = rs[1];
      if (!KNOWN_ATTRS.has(a)) return null;
    }
    if (cur >= body.length) return null;
    const bb = body[cur++];
    if (bb !== 0 && bb !== 1) return null;
    const rv = tryReadVarint(body, cur); if (!rv) return null;
    if (!inRange(rv[0], LIMITS.upgradeValue)) return null;
    cur = rv[1];
    upgrades.push({ a, base: !!bb, v: rv[0] });
  }
  const upgrades_end_off = cur;
  const rk = tryReadVarint(body, cur); if (!rk) return null;
  const sk_lp1 = rk[0]; cur = rk[1];
  if (!(sk_lp1 >= 1 && sk_lp1 <= LIMITS.skillEntries + 1)) return null;
  const learntSkills = [];
  for (let i = 0; i < sk_lp1 - 1; i++) {
    const rs = tryReadString(body, cur); if (!rs) return null;
    if (!looksLikeSkill(rs[0])) return null;
    learntSkills.push(rs[0]); cur = rs[1];
  }
  const skills_end_off = cur;
  cur = skipStatusArray(body, cur); if (cur == null) return null;
  cur = skipSkillLevelsMap(body, cur); if (cur == null) return null;
  if (cur > originOff) return null;
  if (!(body[cur] >= 0 && body[cur] <= 15)) return null;
  return { upgrades_lp1_off, upgrades_end_off, upgrades, skills_end_off, learntSkills };
}

// name, woman, kind, flags, then a variable-length assignedTool ref; the
// upgrades block is found by scanning forward over the ref.
function findUnitUpgrades(body, kindEnd, flagsEnd, originOff, searchWindow = 300) {
  const start = flagsEnd ?? kindEnd;
  for (let d = 0; d < searchWindow; d++) {
    const info = tryParseUpgradesBlock(body, start + d, originOff);
    if (info) return info;
  }
  return null;
}

// =========================================================
//  EQUIPMENT — 9 item refs after rank
// =========================================================
function skipArray(body, p, maxCount, skipEntry) {
  const r = tryReadVarint(body, p); if (!r) return null;
  let [np1, q] = r;
  if (maxCount != null && !(np1 >= 0 && np1 <= maxCount + 1)) return null;
  for (let i = 0; i < np1 - 1; i++) {
    q = skipEntry(q); if (q == null) return null;
  }
  return q;
}
const skipStr = body => q => tryReadString(body, q)?.[1] ?? null;

const ITEM_FIELD_SKIPPERS = {
  string:     (body, p) => skipStr(body)(p),
  arrString:  (body, p) => skipArray(body, p, null, skipStr(body)),
  arrItem:    (body, p) => skipArray(body, p, null, q => parseItemRef(body, q)?.next_off ?? null),
  arrOils:    (body, p) => skipArray(body, p, null, q => {   // {duration:Enum, id:String?}
    const r = tryReadVarint(body, q); if (!r) return null;
    let x = r[1];
    if (x >= body.length) return null;
    x += 1;
    return ((r[0] - 1) & 1) ? skipStr(body)(x) : x;
  }),
  arrBarrels: (body, p) => skipArray(body, p, null, q => {   // {alcohol:String, isProd:Bool, qty:Int}
    const r = tryReadVarint(body, q); if (!r) return null;
    let x = skipStr(body)(r[1]); if (x == null || x >= body.length) return null;
    return tryReadVarint(body, x + 1)?.[1] ?? null;
  }),
  refNull:    (body, p) => body[p] === 0 ? p + 1 : null,
};

export function parseItemRef(body, off) {
  if (off >= body.length) return null;
  if (body[off] === 0x00) return { kind: 'null', next_off: off + 1 };
  const r = tryReadVarint(body, off); if (!r) return null;
  const [uid, p0] = r;
  if (p0 + 2 > body.length) return null;
  const subclass = ITEM_CLIDS.get(clidHex(body, p0));
  if (!subclass) return { kind: 'existing', uid, next_off: p0 };
  let p = skipPersist(body, p0 + 2); if (p == null) return null;
  const kind_off = p;
  const rk = tryReadString(body, p); if (!rk) return null;
  const itemKind = rk[0]; p = rk[1];
  if (!itemKind || itemKind.length > 40 || !isPrintableAscii(itemKind)) return null;
  const kind_end_off = p;
  const rf = tryReadVarint(body, p); if (!rf) return null;     // flags
  p = rf[1];
  const info = { kind: 'new', uid, subclass, item_kind: itemKind, kind_off, kind_end_off,
                 level: null, level_off: null, quality: null, quality_off: null };
  for (const [fname, ftype] of ITEM_BODY_LAYOUT[subclass]) {
    if (ftype === 'int') {
      const rv = tryReadVarint(body, p); if (!rv) return null;
      if (fname === 'level' || fname === 'quality') { info[fname] = rv[0]; info[`${fname}_off`] = p; }
      p = rv[1];
    } else {
      p = ITEM_FIELD_SKIPPERS[ftype](body, p);
      if (p == null) return null;
    }
  }
  info.next_off = p;
  return info;
}

// Returns up to 9 slot refs; fewer when a slot fails to parse.
export function findCompanionEquipment(body, comp) {
  let p = comp.rank_off + 1;
  const slots = [];
  for (const slotName of EQUIPMENT_SLOT_NAMES) {
    const info = parseItemRef(body, p);
    if (!info) break;
    info.slot = slotName;
    info.start_off = p;
    slots.push(info);
    p = info.next_off;
  }
  return slots;
}

// =========================================================
//  TRAITS, job, jobsLevel, crewJob — after the 9 equipment slots
// =========================================================
function parseTraitRef(body, off) {
  if (off >= body.length) return null;
  if (body[off] === 0x00) return { kind: 'null', next_off: off + 1 };
  const r = tryReadVarint(body, off); if (!r) return null;
  const [uid, p0] = r;
  if (p0 + 2 > body.length) return null;
  if (clidHex(body, p0) !== UNIT_TRAIT_CLID) return { kind: 'existing', uid, next_off: p0 };
  let p = skipPersist(body, p0 + 2); if (p == null) return null;
  const rk = tryReadString(body, p); if (!rk) return null;
  const traitKind = rk[0]; p = rk[1];
  if (!traitKind || traitKind.length > 40 || !isPrintableAscii(traitKind)) return null;
  const level_off = p;
  let rv = tryReadVarint(body, p); if (!rv || !inRange(rv[0], LIMITS.traitLevel)) return null;
  const level = rv[0]; p = rv[1];
  const xp_off = p;
  rv = tryReadVarint(body, p); if (!rv || !inRange(rv[0], LIMITS.traitXp)) return null;
  const xp = rv[0]; p = rv[1];
  if (p >= body.length) return null;
  const hidden = body[p++]; if (hidden !== 0 && hidden !== 1) return null;   // null<Bool>
  if (hidden === 1) {
    if (p >= body.length || (body[p] !== 0 && body[p] !== 1)) return null;
    p += 1;
  }
  // target ref — null, existing uid, or a NEW Unit. Relationship traits
  // inline the other companion's full Unit body; that is walked past with
  // skipNewUnit, and if its end can't be pinned the caller falls back to a
  // partial parse.
  if (p >= body.length) return null;
  let hasEmbeddedUnit = false;
  if (body[p] === 0) p += 1;
  else {
    const r2 = tryReadVarint(body, p); if (!r2) return null;
    if (isUnitClidAt(body, r2[1])) {
      const after = skipNewUnit(body, r2[1]);
      if (after == null) return null;
      p = after;
      hasEmbeddedUnit = true;
    } else p = r2[1];
  }
  return { kind: 'new', uid, trait_kind: traitKind,
           level, level_off, xp, xp_off, next_off: p, hasEmbeddedUnit };
}

// A Unit body ends with a counter block: a 4-byte float timer, 9 zero
// bytes, a 1-byte entry count, then the entries.
function looksLikeCounterHeader(body, p) {
  if (p + 15 > body.length) return false;
  if ((body[p] | body[p+1] | body[p+2] | body[p+3]) === 0) return false;
  for (let k = 4; k < 13; k++) if (body[p+k] !== 0) return false;
  const count = body[p+13];
  return count >= 1 && count <= 0x3f;
}

// Parses job + jobsLevel starting at `p`. Returns { job, jobsLevel,
// jl_lp1_off, next_off } or null. `strict` adds the tighter key checks used
// when anchor-searching for an embedded unit's end.
function parseJobAndLevels(body, p, strict) {
  const job = parseTraitRef(body, p); if (!job) return null;
  p = job.next_off;
  const jl_lp1_off = p;
  const rv = tryReadVarint(body, p); if (!rv) return null;
  const jl_p1 = rv[0]; p = rv[1];
  if (!(jl_p1 >= 0 && jl_p1 <= 50)) return null;
  const jobsLevel = [];
  for (let i = 0; i < jl_p1 - 1; i++) {
    const rs = tryReadString(body, p); if (!rs) return null;
    const k = rs[0]; p = rs[1];
    if (!k || k.length > 40) return null;
    if (strict && (k.length < 2 || !isPrintableAscii(k))) return null;
    const rl = tryReadVarint(body, p); if (!rl) return null;
    if (!inRange(rl[0], strict ? [0, 200] : LIMITS.jobLevel)) return null;
    jobsLevel.push({ job: k, level: rl[0], level_off: p });
    p = rl[1];
  }
  return { job, jobsLevel, jl_lp1_off, next_off: p };
}

// Between an embedded Unit's counter block (from `lo`) and the parent's
// counter block at `L` sit the parent's job/jobsLevel/crewJob. Returns the
// smallest offset whose parse lands exactly on `L`, i.e. where the embedded
// Unit's bytes end.
function anchoredUnitEnd(body, lo, L) {
  lo = Math.max(lo, L - 1024);   // job/jobsLevel/crewJob are small
  for (let j = lo; j < L - 1; j++) {
    const jl = parseJobAndLevels(body, j, true); if (!jl) continue;
    const crew = parseTraitRef(body, jl.next_off);
    if (crew && crew.next_off === L) return j;
  }
  return null;
}

// Walk past an embedded NEW Unit. `clidOff` points at its st.Unit CLID.
// Returns the offset where the parent structure resumes, or null.
let unitRecursionDepth = 0;
const UNIT_RECURSION_LIMIT = 4;
function skipNewUnit(body, clidOff) {
  if (unitRecursionDepth >= UNIT_RECURSION_LIMIT) return null;
  unitRecursionDepth++;
  try {
    const p = skipPersist(body, clidOff + 2); if (p == null) return null;
    const block = findCompanionBlock(body, p);
    if (!block) return null;
    const slots = findCompanionEquipment(body, block);
    if (slots.length !== EQUIPMENT_SLOT_NAMES.length) return null;
    const post = findCompanionPostEquipment(body, slots);
    if (!post || post.partial) return null;
    const C = post.crewJob.next_off;           // embedded Unit's counter block
    if (!looksLikeCounterHeader(body, C)) return null;
    const limit = Math.min(body.length - 15, C + 200_000);
    for (let scan = C + 14; scan < limit; scan++) {
      if (!looksLikeCounterHeader(body, scan)) continue;
      const j = anchoredUnitEnd(body, C + 14, scan);
      if (j != null) return j;
    }
    return null;
  } finally {
    unitRecursionDepth--;
  }
}

// salary, traits, job, jobsLevel, crewJob.
//
// When the walk breaks down (an embedded unit whose end was mis-pinned or
// couldn't be pinned), only the traits before the first uncertain one are
// trustworthy. The result then has `partial: true`, `traits` holds that
// prefix plus the uncertain trait itself (flagged `endUnknown`, when its
// header parsed), and `insertAt` is where the uncertain trait starts. Traits
// in the prefix can be removed and new ones inserted at `insertAt`; nothing
// after it (other traits, jobsLevel, personality) is known.
export function findCompanionPostEquipment(body, slots) {
  if (slots.length !== EQUIPMENT_SLOT_NAMES.length) return null;
  let p = slots[slots.length - 1].next_off;
  const baseSalary_off = p;
  let rv = tryReadVarint(body, p); if (!rv || !inRange(rv[0], LIMITS.salary)) return null;
  const baseSalary = rv[0]; p = rv[1];
  const dueSalary_off = p;
  rv = tryReadVarint(body, p); if (!rv || !inRange(rv[0], LIMITS.salary)) return null;
  const dueSalary = rv[0]; p = rv[1];
  const traits_lp1_off = p;
  rv = tryReadVarint(body, p); if (!rv) return null;
  const traits_p1 = rv[0]; p = rv[1];
  if (!(traits_p1 >= 0 && traits_p1 <= LIMITS.traitEntries + 1)) return null;
  const traits = [];
  const base = { baseSalary, baseSalary_off, dueSalary, dueSalary_off, traits_lp1_off,
                 declaredTraits: traits_p1 - 1 };
  const partial = failAt => {
    const emb = traits.findIndex(t => t.hasEmbeddedUnit);
    const kept = emb >= 0 ? traits.slice(0, emb + 1) : traits;
    if (emb >= 0) kept[emb] = { ...kept[emb], endUnknown: true };
    const insertAt = emb >= 0 ? kept[emb].start_off : failAt;
    return { ...base, partial: true, traits: kept, insertAt, traits_end_off: insertAt, jobsLevel: [], crewJob: null };
  };
  for (let i = 0; i < traits_p1 - 1; i++) {
    const t = parseTraitRef(body, p);
    if (!t) return partial(p);
    t.start_off = p;
    traits.push(t); p = t.next_off;
  }
  const traits_end_off = p;
  const jl = parseJobAndLevels(body, p, false);
  const crewJob = jl && parseTraitRef(body, jl.next_off);
  if (!crewJob) return traits.some(t => t.hasEmbeddedUnit) ? partial(p) : null;
  return { ...base, partial: false, traits, traits_end_off, insertAt: null,
           job: jl.job, jobsLevel: jl.jobsLevel, jl_lp1_off: jl.jl_lp1_off, crewJob };
}

// =========================================================
//  PERSONALITY — a String past crewJob
// =========================================================
// Anchored at crewJob's end, the first length-prefixed personality value
// within the unit is the field: counter/skill/trait names never start with
// 'Pers'. Bounded by the next unit's CLID.
const PERS_PATTERNS = PERSONALITY_VALUES.map(value => {
  const b = textEncoder.encode(value);
  const pat = new Uint8Array(b.length + 1);
  pat[0] = b.length + 1; pat.set(b, 1);
  return { value, pat };
});
const PERS_WINDOW = 6000;

function findCompanionPersonality(body, post, unitClids) {
  if (!post || post.partial) return null;
  const start = post.crewJob.next_off;
  let end = Math.min(start + PERS_WINDOW, body.length);
  for (const c of unitClids) if (c > start) { end = Math.min(end, c); break; }
  let best = null;
  for (const { value, pat } of PERS_PATTERNS) {
    const i = indexOfBytes(body, pat, start, end);
    if (i >= 0 && (best === null || i < best.off)) best = { off: i, value };
  }
  return best;
}

// =========================================================
//  ENUMERATION
// =========================================================
// Every party unit with its progression block and derived sections.
// `key` identifies a unit across re-parses: name plus its ordinal among
// units of the same name (two companions can share a name).
export function enumerateCompanions(body) {
  const out = [];
  const seen = new Map();
  for (const [nameOff, name] of enumerateUnitNames(body)) {
    const block = findCompanionBlock(body, nameOff);
    if (!block) continue;
    const n = (seen.get(name) || 0) + 1;
    seen.set(name, n);
    const c = { ...block, name, key: `${name}#${n}`, idx: out.length + 1 };
    const afterName = nameOff + body[nameOff];
    c.woman = !!body[afterName];
    c.kind_off = afterName + 1;
    const rk = tryReadString(body, c.kind_off);
    c.kind = rk?.[0] || '';
    c.kind_end_off = rk ? rk[1] : c.kind_off;
    // flags — EnumFlags<st.UnitFlag> addInt right after `kind`.
    const rf = rk ? tryReadVarint(body, c.kind_end_off) : null;
    c.flags        = rf ? rf[0] : null;
    c.flags_off    = rf ? c.kind_end_off : null;
    c.flags_width  = rf ? rf[1] - c.kind_end_off : null;
    c.is_prisoner  = rf ? !!(rf[0] & FLAG_PRISONER) : false;
    const ups = findUnitUpgrades(body, c.kind_end_off, rf?.[1], c.origin_off);
    c.upgrades_lp1_off = ups?.upgrades_lp1_off ?? null;
    c.upgrades_end_off = ups?.upgrades_end_off ?? null;
    c.upgrades         = ups?.upgrades         ?? null;
    c.skills_end_off   = ups?.skills_end_off   ?? null;
    c.learntSkills     = ups?.learntSkills     ?? null;
    c.slots = findCompanionEquipment(body, c);
    c.post  = findCompanionPostEquipment(body, c.slots);
    out.push(c);
  }
  distrustSharedTails(out);
  const clids = out.map(c => c.name_off - 3).sort((a, b) => a - b);
  for (const c of out) {
    const p = findCompanionPersonality(body, c.post, clids);
    c.personality     = p ? p.value : null;
    c.personality_off = p ? p.off : null;
  }
  return out;
}

// A unit whose trait embeds another unit (e.g. a "Couple" partner) can have
// that partner's end mis-pinned so that its own job/jobsLevel/crewJob walk
// lands on the partner's. Two units then share one tail, and edits to the
// outer unit's professions or personality would hit the partner. Only the
// innermost unit (the one stored last) owns that tail; the outer ones are
// downgraded to a partial parse: traits up to the linking trait stay
// editable, everything after it is treated as unknown.
function distrustSharedTails(units) {
  const byTail = new Map();
  for (const u of units) {
    const end = u.post && !u.post.partial ? u.post.crewJob.next_off : null;
    if (end == null) continue;
    if (!byTail.has(end)) byTail.set(end, []);
    byTail.get(end).push(u);
  }
  for (const group of byTail.values()) {
    if (group.length < 2) continue;
    const owner = group.reduce((a, b) => (b.name_off > a.name_off ? b : a));
    for (const u of group) {
      if (u === owner) continue;
      const post = u.post;
      const emb = post.traits.findIndex(t => t.hasEmbeddedUnit);
      if (emb < 0) { u.post = null; continue; }
      const traits = post.traits.slice(0, emb + 1);
      traits[emb] = { ...traits[emb], endUnknown: true };
      u.post = { ...post, partial: true, traits, insertAt: traits[emb].start_off,
                 traits_end_off: traits[emb].start_off, jobsLevel: [], job: null, crewJob: null };
    }
  }
}

export const sumUpgrades = (comp, attr) =>
  (comp.upgrades || []).filter(e => e.a === attr).reduce((s, e) => s + (e.v | 0), 0);

// =========================================================
//  ROSTER — ent.BasePlayer.allUnits
// =========================================================
// Offset where a Unit element's uid addInt begins (1 or 5 bytes, right
// before the 2-byte CLID).
export function unitUidStart(body, clidOff) {
  if (clidOff >= 5 && body[clidOff - 5] === 0x80) return clidOff - 5;
  return clidOff - 1;
}

// The contiguous PArray<st.Unit> holding the party (companions and
// prisoners). Returns { count, total_units, len_off, len_width, members }.
export function findAllunitsArray(body, comps) {
  if (!comps.length) return null;
  const ordered = comps.slice().sort((a, b) => a.name_off - b.name_off);
  const uid0 = unitUidStart(body, ordered[0].name_off - 3);
  if (uid0 < 1) return null;
  const lenOff = uid0 - 1;
  const r = tryReadVarint(body, lenOff); if (!r) return null;
  const count = r[0] - 1;
  if (r[1] !== uid0 || count < 1 || count > ordered.length) return null;
  return { count, total_units: ordered.length, len_off: lenOff,
           len_width: uid0 - lenOff, members: ordered.slice(0, count) };
}

// Why a unit can't be removed from the roster, or null when it can. A unit
// that inlines another unit (Relationship trait) breaks the "next CLID ends
// this unit" boundary logic, and the last roster element's end is unknown.
export function rosterRemovalBlocker(body, comps, comp) {
  const arr = findAllunitsArray(body, comps);
  if (!arr) return 'party roster not located';
  if (arr.total_units !== arr.count || comps.some(c => !c.post || c.post.partial
      || c.post.traits.some(t => t.hasEmbeddedUnit)))
    return 'this save has relationship traits that inline another unit, so roster boundaries are ambiguous';
  const idx = arr.members.findIndex(m => m.name_off === comp.name_off);
  if (idx < 0) return 'not part of the party roster';
  if (arr.count <= 1) return 'the only unit in the roster';
  if (idx === arr.count - 1) return "the last unit in the roster (its end can't be determined safely)";
  return null;
}
