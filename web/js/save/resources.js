// Global resources (Gold, Influence, …). Each is an st.Item entry:
// `[enc][cache][uid] 0c 5c 01 <kind>`, where `cache` is the quantity varint
// and `enc` an XOR-obfuscated copy of it.

import {
  RESOURCE_MAX, decodeResource, encodeResource, findAll, setVarint, textEncoder, viewOf, varintWidth,
} from '../codec.js';
import { RESOURCE_LABEL } from '../catalog.js';

const ITEM_MARKER = new Uint8Array([0x0c, 0x5c, 0x01]);   // Item CLID + persist=None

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

// Quantities with an XOR copy (xor5/c1 ↔ xor5/c5) may change size: the
// copy is rewritten in place and the cache varint re-encoded. null/c1
// entries (no copy, e.g. Valour) keep their width.
export function patchResource(body, name, newVal) {
  const label = RESOURCE_LABEL[name] || name;
  const info = findResource(body, name);
  if (!info) return { ok: false, reason: `${label}: not found` };
  if (!Number.isInteger(newVal) || newVal < 0 || newVal > RESOURCE_MAX) return { ok: false, reason: `${label}: ${newVal} out of range` };
  if (qtyFits(info, newVal)) { writeQty(body, info, newVal); return { ok: true, body, old: info.value }; }
  if (info.encOff == null) return { ok: false, reason:
    `${label}: ${info.value} → ${newVal} would change the stored width of an unprotected entry — refused` };
  body[info.encOff] = 0x80;
  viewOf(body).setUint32(info.encOff + 1, encodeResource(newVal), true);   // precedes the cache
  return { ok: true, body: setVarint(body, info.cacheOff, info.value, newVal), old: info.value };
}
