// Player inventories: slot grids of items.
//
// An inventory object is `uid, 06 01, PArray<slot>`. A slot is either 00
// (empty) or `bitmask [secure qty] qty item`, where the bitmask is 02 when
// the XOR-obfuscated quantity copy is present (00 = no copy, 80 + u32 =
// copy), and `item` is an inline st.Item of any subclass. Weapons, armor and
// every other item kind live in the same grid.
//
// Which grid is which: the camp chest is owned by the `Chest` camp tool, the
// tavern storage sits among the tavern's data, and the carried inventory is
// the first remaining grid in the save. Merchant stock uses the same format;
// grids that can't be identified are not shown.

import {
  clidBytes, clidHex, concatBytes, decodeResource, encodeResource, encodeString, encodeVarint,
  findAll, indexOfBytes, spliceBytes, textEncoder, tryReadString, tryReadVarint, varintWidth, viewOf,
  setVarint, writeVarintInPlace,
} from '../codec.js';
import { LIMITS } from '../limits.js';
import { ITEM_CLIDS, parseItemRef } from './unit.js';

const INV_HEADER = new Uint8Array([0x06, 0x01]);
const TOOL_CLID = '0db7';

function parseSlots(body, countOff) {
  const r = tryReadVarint(body, countOff); if (!r) return null;
  const n = r[0] - 1;
  if (n < 1 || n > 2000) return null;
  let p = r[1];
  const slots = [];
  for (let i = 0; i < n; i++) {
    const start = p;
    const rb = tryReadVarint(body, p); if (!rb) return null;
    p = rb[1];
    if (rb[0] === 0) { slots.push({ index: i, start, end: p, empty: true }); continue; }
    if (rb[0] !== 1 && rb[0] !== 2) return null;
    let encOff = null;
    if (rb[0] === 2) {
      if (body[p] === 0x80) { encOff = p; p += 5; }
      else if (body[p] === 0x00) p += 1;
      else return null;
    }
    const qtyOff = p;
    const rq = tryReadVarint(body, p); if (!rq) return null;
    p = rq[1];
    if (encOff != null && decodeResource(viewOf(body).getUint32(encOff + 1, true)) !== rq[0]) return null;
    const itemOff = p;
    const item = parseItemRef(body, p);
    if (!item || item.kind !== 'new') return null;
    slots.push({ index: i, start, end: item.next_off, empty: false, encOff, qtyOff, qty: rq[0], itemOff, item });
    p = item.next_off;
  }
  return { slots, end: p };
}

// Name of the camp tool owning the inventory whose header is at `hdr`, if
// any: `<Tool CLID> 01 <kind> 00 <uid> 06 01 …`.
function owningTool(body, hdr) {
  for (const uidWidth of [5, 1]) {
    const flagsOff = hdr - uidWidth - 1;
    if (flagsOff < 0 || body[flagsOff] !== 0x00) continue;
    for (let len = 2; len <= 40; len++) {
      const strOff = flagsOff - len;
      if (strOff < 3 || body[strOff - 1] !== 0x01 || clidHex(body, strOff - 3) !== TOOL_CLID) continue;
      const rs = tryReadString(body, strOff);
      if (rs && rs[1] === flagsOff) return rs[0];
    }
  }
  return null;
}

const nearText = (body, at, text, span) =>
  indexOfBytes(body, textEncoder.encode(text), Math.max(0, at - span), at) >= 0;

export function findInventories(body) {
  const grids = [];
  for (const hdr of findAll(body, INV_HEADER)) {
    const parsed = parseSlots(body, hdr + 2);
    if (!parsed) continue;
    const tool = owningTool(body, hdr);
    if (parsed.slots.length < 3 && tool !== 'Chest') continue;   // tiny grids are world objects
    grids.push({ hdr, countOff: hdr + 2, ...parsed, tool });
  }
  const out = [];
  for (const g of grids) {
    if (g.tool === 'Chest') out.push({ ...g, id: `chest-${out.length}`, kind: 'chest' });
    else if (!g.tool && nearText(body, g.hdr, 'TavernBasicWall', 120)) out.push({ ...g, id: 'tavern', kind: 'tavern' });
  }
  const carried = grids.find(g => !g.tool && !out.some(o => o.hdr === g.hdr));
  if (carried) out.unshift({ ...carried, id: 'carried', kind: 'carried' });
  return out;
}

export const findInventory = (body, id) => findInventories(body).find(i => i.id === id) || null;

// =========================================================
//  EDITS
// =========================================================
export function patchSlotQty(body, slot, qty) {
  if (!Number.isInteger(qty) || qty < 1 || qty > LIMITS.quantity[1])
    return { ok: false, reason: `${slot.item.item_kind}: quantity ${qty} out of range` };
  // Only entries with an XOR copy are seen at every size; ones without it
  // keep their width.
  if (slot.encOff == null && varintWidth(qty) !== varintWidth(slot.qty)) return { ok: false, reason:
    `${slot.item.item_kind}: ${slot.qty} → ${qty} would change the stored width of an unprotected entry — refused` };
  if (slot.encOff != null) {
    body[slot.encOff] = 0x80;
    viewOf(body).setUint32(slot.encOff + 1, encodeResource(qty), true);   // precedes qty
  }
  return { ok: true, body: setVarint(body, slot.qtyOff, slot.qty, qty) };
}

// Subclass of a new item, from its type family. Only layouts seen in real
// saves are produced; anything else (tools, torches) can't be created.
const SUBCLASS_CLID = Object.fromEntries([...ITEM_CLIDS].map(([hex, name]) => [name, hex]));

// A fresh item as the game writes one: persist None, no flags, and the
// subclass's default fields (no oils / sockets, uncoloured, no seal).
export function encodeNewItem(uid, kind, subclass, { level = 1, quality = 0 } = {}) {
  const head = [encodeVarint(uid), clidBytes(SUBCLASS_CLID[subclass]), new Uint8Array([0x01]), encodeString(kind), encodeVarint(0)];
  const q = encodeVarint(quality), l = encodeVarint(level);
  const armorTail = [encodeVarint(0), encodeVarint(1), encodeVarint(0), encodeVarint(-1)];   // damages, slots[], color, colorBottom
  switch (subclass) {
    case 'Item':   return concatBytes(head);
    case 'Weapon': return concatBytes([...head, q, l, encodeVarint(1)]);                    // oils[]
    case 'Armor':  return concatBytes([...head, q, l, ...armorTail]);
    case 'Helmet': return concatBytes([...head, q, l, ...armorTail, encodeString(null)]);   // sealSrc
    default: throw new Error(`can't create a ${subclass} item`);
  }
}

// Filled inventory slot: bitmask 02, XOR copy of the quantity, quantity, item.
export function encodeSlotEntry(uid, kind, subclass, { qty = 1, level, quality } = {}) {
  const secure = new Uint8Array(5);
  secure[0] = 0x80;
  new DataView(secure.buffer).setUint32(1, encodeResource(qty), true);
  return concatBytes([new Uint8Array([0x02]), secure, encodeVarint(qty), encodeNewItem(uid, kind, subclass, { level, quality })]);
}

export function fillSlot(body, slot, entry) {
  if (!slot.empty) throw new Error(`slot ${slot.index + 1} is not empty`);
  return spliceBytes(body, slot.start, slot.end, entry);
}

// Is `uid` referenced anywhere besides the object's own definition? Only
// five-byte uids can be searched for; others count as referenced.
export function uidReferencedElsewhere(body, uid, defOff) {
  if (varintWidth(uid) === 1) return true;
  const pat = encodeVarint(uid);
  return findAll(body, pat).some(o => o !== defOff);
}

export function clearSlot(body, slot) {
  if (slot.empty) return body;
  if (uidReferencedElsewhere(body, slot.item.uid, slot.itemOff))
    throw new Error(`${slot.item.item_kind}: the item is referenced elsewhere in the save — removal refused`);
  return spliceBytes(body, slot.start, slot.end, new Uint8Array([0x00]));
}

// How often each five-byte uid encoding (80 + int32) occurs in the body, in
// one pass. An item whose uid occurs more than once may be referenced from
// elsewhere, so it must not be dropped.
export function uidOccurrences(body) {
  const counts = new Map();
  const view = viewOf(body);
  for (let i = body.indexOf(0x80); i >= 0 && i + 5 <= body.length; i = body.indexOf(0x80, i + 1)) {
    const v = view.getInt32(i + 1, true);
    counts.set(v, (counts.get(v) || 0) + 1);
  }
  return counts;
}
