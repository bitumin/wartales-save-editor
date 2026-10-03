// Global resources (Gold, Influence, …) and the team inventory. Both are
// st.Item entries: `[enc][cache][uid] 0c 5c 01 <kind>` where `cache` is the
// quantity varint and `enc` an XOR-obfuscated copy of it.

import {
  decodeResource, encodeResource, findAll, textDecoder, textEncoder, viewOf, varintWidth,
} from '../codec.js';
import { RESOURCE_LABEL } from '../catalog.js';

const ITEM_MARKER = new Uint8Array([0x0c, 0x5c, 0x01]);   // Item CLID + persist=None
const PLAYER_INV_ID_GAP = 50;

// Three quantity layouts precede the uid (5B) + marker:
//   xor5/c5 — 5B encoded + 5B cache      (qty ≥ 128)
//   xor5/c1 — 5B encoded + 1B cache      (qty < 128)
//   null/c1 — 0x00 + 1B cache, no XOR copy (ActionPoint)
// The XOR copy must decode to the cache value; that rejects coincidental
// byte patterns that merely look like a layout.
function parseQtyBefore(body, uidOff) {
  const view = viewOf(body);
  if (uidOff >= 10 && body[uidOff - 10] === 0x80 && body[uidOff - 5] === 0x80) {
    const encRaw = view.getUint32(uidOff - 9, true);
    const cache  = view.getInt32(uidOff - 4, true);
    if (decodeResource(encRaw) === cache)
      return { form: 'xor5/c5', encOff: uidOff - 10, cacheOff: uidOff - 5, cacheWidth: 5, cache, start: uidOff - 10 };
  }
  if (uidOff < 1) return null;
  const cache = body[uidOff - 1];
  if (cache >= 0x80) return null;
  if (uidOff >= 6 && body[uidOff - 6] === 0x80) {
    const encRaw = view.getUint32(uidOff - 5, true);
    if (decodeResource(encRaw) === cache)
      return { form: 'xor5/c1', encOff: uidOff - 6, cacheOff: uidOff - 1, cacheWidth: 1, cache, start: uidOff - 6 };
  }
  if (uidOff >= 2 && body[uidOff - 2] === 0x00)
    return { form: 'null/c1', encOff: null, cacheOff: uidOff - 1, cacheWidth: 1, cache, start: uidOff - 2 };
  return null;
}

// Write a new quantity in place (cache + XOR copy). The encoded width must
// not change; callers check with `qtyFits` first.
function writeQty(body, q, newQty) {
  const view = viewOf(body);
  if (q.cacheWidth === 5) {
    body[q.cacheOff] = 0x80;
    view.setInt32(q.cacheOff + 1, newQty, true);
  } else body[q.cacheOff] = newQty;
  if (q.encOff != null) {
    body[q.encOff] = 0x80;
    view.setUint32(q.encOff + 1, encodeResource(newQty), true);
  }
}

const qtyFits = (q, v) => varintWidth(v) === q.cacheWidth && v >= 0;

// =========================================================
//  RESOURCES
// =========================================================
// A resource name can also appear as a plain type reference, so every
// marker is checked and the strongest layout wins (xor5/c5 > xor5/c1 >
// null/c1): a spurious null/c1 hit may come before the real entry.
export function findResource(body, name) {
  const nameBytes = textEncoder.encode(name);
  const pat = new Uint8Array(4 + nameBytes.length);
  pat.set(ITEM_MARKER, 0);
  pat[3] = nameBytes.length + 1;
  pat.set(nameBytes, 4);
  const rank = { 'xor5/c5': 2, 'xor5/c1': 1, 'null/c1': 0 };
  let best = null;
  for (const markerOff of findAll(body, pat)) {
    if (markerOff < 5 || body[markerOff - 5] !== 0x80) continue;   // 5B uid
    const q = parseQtyBefore(body, markerOff - 5);
    if (!q) continue;
    if (!best || rank[q.form] > rank[best.form]) best = q;
    if (q.form === 'xor5/c5') break;
  }
  return best && { ...best, name, value: best.cache };
}

export function scanResources(body, names) {
  return names.map(name => findResource(body, name)).filter(Boolean);
}

export function patchResource(body, name, newVal) {
  const label = RESOURCE_LABEL[name] || name;
  const info = findResource(body, name);
  if (!info) return { ok: false, reason: `${label}: not found` };
  if (!qtyFits(info, newVal)) return { ok: false, reason:
    `${label}: ${info.value} → ${newVal} would change the stored width (${info.cacheWidth}B) — refused` };
  writeQty(body, info, newVal);
  return { ok: true, old: info.value };
}

// =========================================================
//  TEAM INVENTORY
// =========================================================
// Player inventories start with a `06 01 [N] 02` class-field header
// (carry-on always; camp's first sub-array usually). Camp sub-arrays without
// the header are caught by uid proximity.
function hasPlayerInvHeader(body, start) {
  return start >= 4 && body[start - 4] === 0x06 && body[start - 3] === 0x01 && body[start - 1] === 0x02;
}

function findAllInvRuns(body) {
  const candidates = [];
  const view = viewOf(body);
  for (const markerOff of findAll(body, ITEM_MARKER)) {
    const lenOff = markerOff + 3;
    if (lenOff >= body.length) continue;
    const plus1 = body[lenOff];
    if (plus1 < 2 || plus1 > 31) continue;
    const nameStart = lenOff + 1, nameEnd = nameStart + plus1 - 1;
    if (nameEnd > body.length) continue;
    let printable = true;
    for (let k = nameStart; k < nameEnd; k++) {
      if (body[k] < 0x20 || body[k] >= 0x7f) { printable = false; break; }
    }
    if (!printable) continue;
    if (markerOff < 5 || body[markerOff - 5] !== 0x80) continue;
    const q = parseQtyBefore(body, markerOff - 5);
    if (!q) continue;
    const hasTrailer = nameEnd + 2 <= body.length && body[nameEnd] === 0x00 && body[nameEnd + 1] === 0x02;
    candidates.push({
      ...q, qty: q.cache,
      id: view.getUint32(markerOff - 4, true),
      name: textDecoder.decode(body.subarray(nameStart, nameEnd)),
      end: hasTrailer ? nameEnd + 2 : nameEnd,
    });
  }
  candidates.sort((a, b) => a.start - b.start);
  const runs = []; let cur = [];
  for (const c of candidates) {
    if (cur.length && cur[cur.length - 1].end === c.start) cur.push(c);
    else { if (cur.length) runs.push(cur); cur = [c]; }
  }
  if (cur.length) runs.push(cur);
  return runs;
}

export function findTeamInventory(body) {
  const runs = findAllInvRuns(body);
  const anchors = runs.filter(r => hasPlayerInvHeader(body, r[0].start))
                      .sort((a, b) => a[0].id - b[0].id);
  if (!anchors.length) return [];
  const byFirstId = [...runs].sort((a, b) => a[0].id - b[0].id);
  const selected = new Set();
  for (const anchor of anchors) {
    selected.add(anchor);
    let maxId = anchor[anchor.length - 1].id;
    for (const r of byFirstId) {
      if (selected.has(r)) continue;
      const firstId = r[0].id;
      if (firstId <= maxId) continue;
      if (firstId - maxId > PLAYER_INV_ID_GAP) break;
      selected.add(r);
      maxId = r[r.length - 1].id;
    }
  }
  return runs.filter(r => selected.has(r))
             .sort((a, b) => a[0].start - b[0].start)
             .flat();
}

export function patchInventoryItem(body, entry, newQty) {
  if (!qtyFits(entry, newQty)) return { ok: false, reason:
    `${entry.name}: ${entry.qty} → ${newQty} would change the stored width (${entry.cacheWidth}B) — refused` };
  writeQty(body, entry, newQty);
  return { ok: true };
}
