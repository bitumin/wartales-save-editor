// Inventories, read from the save model.
//
// st.Inventory.content is Array<{chk:Int, count:Int, k:Serializable<st.Item>}>:
// each slot is an anonymous object — null-bits (0 = empty slot, otherwise
// bit 0 says whether `k` is present), then chk (an XOR-obfuscated copy of
// count, or 0), count, and the item (defined inline the first time it's
// written, a bare uid afterwards).
//
// The player's inventories are found through their owners: ent.Player
// (carried), the camp's Chest tool, the tavern, and the global inventory
// that holds the troop's resources (Gold, Influence, …).

import {
  clidBytes, concatBytes, encodeResource, encodeString, encodeVarint, readVarint, setVarint,
  spliceBytes,
} from '../codec.js';
import { ITEM_QUALITIES, LIMITS } from '../limits.js';
import { fieldEnd, fieldOff, refAt, removalBlocker, str } from './model.js';
import { ITEM_CLIDS } from './unit.js';

const SUBCLASS_OF = {
  'st.Item': 'Item', 'st.item.Armor': 'Armor', 'st.item.Helmet': 'Helmet', 'st.item.Tool': 'Tool',
  'st.item.BrewBarrel': 'BrewBarrel', 'st.item.Weapon': 'Weapon', 'st.item.Consumable': 'Consumable',
};

function itemInfo(m, o) {
  const info = { uid: o.uid, obj: o, subclass: SUBCLASS_OF[o.cls] || o.cls,
    item_kind: str(m, fieldOff(o, 'kind')), kind_off: fieldOff(o, 'kind'), kind_end_off: fieldEnd(o, 'kind'),
    flags: fieldOff(o, 'flags') != null ? readVarint(m.body, fieldOff(o, 'flags'))[0] : 0,
    level: null, level_off: null, quality: null, quality_off: null };
  for (const f of ['level', 'quality']) {
    const off = fieldOff(o, f);
    if (off != null) { info[f] = readVarint(m.body, off)[0]; info[`${f}_off`] = off; }
  }
  return info;
}

function slotsOf(m, inv) {
  const b = m.body;
  let [n, p] = readVarint(b, fieldOff(inv, 'content'));
  const slots = [];
  for (let i = 0; i < n - 1; i++) {
    const start = p;
    let bits; [bits, p] = readVarint(b, p);
    if (bits === 0) { slots.push({ index: i, start, end: p, empty: true }); continue; }
    const chkOff = p; let chk; [chk, p] = readVarint(b, p);
    const qtyOff = p; let qty; [qty, p] = readVarint(b, p);
    if (!((bits - 1) & 1)) { slots.push({ index: i, start, end: p, empty: true, chkOff, qtyOff, qty }); continue; }
    const itemOff = p;
    const r = refAt(m, p);
    p = r.end;
    if (!r.obj) { slots.push({ index: i, start, end: p, empty: true }); continue; }
    slots.push({ index: i, start, end: p, empty: false, chkOff, chk, qtyOff, qty, itemOff,
                 isRef: !r.def, item: itemInfo(m, r.obj) });
  }
  return slots;
}

const inventoryOf = (m, owner) => {
  const off = owner && fieldOff(owner, owner.cls === 'st.player.GlobalInventory' ? 'globalInventory' : 'inventory');
  return off == null ? null : refAt(m, off).obj;
};

// [{ id, kind, obj, slots }] for the player's inventories.
export function findInventories(m) {
  const out = [];
  const push = (id, kind, inv) => { if (inv) out.push({ id, kind, obj: inv, slots: slotsOf(m, inv) }); };
  push('carried', 'carried', inventoryOf(m, m.player));
  let n = 0;
  for (const camp of m.byClass.get('st.player.Camp') || []) {
    for (const t of m.byClass.get('st.item.Tool') || []) {
      if (t.parent?.uid !== camp.uid || str(m, fieldOff(t, 'kind')) !== 'Chest') continue;
      push(`chest-${n++}`, 'chest', inventoryOf(m, t));
    }
  }
  for (const tav of m.byClass.get('st.player.Tavern') || []) push('tavern', 'tavern', inventoryOf(m, tav));
  return out;
}

export const findInventory = (m, id) => findInventories(m).find(i => i.id === id) || null;

// The troop's resources (Gold, Influence, Valour, …) are the items of the
// global inventory: [{ name, value, slot }].
export function findResources(m) {
  const g = (m.byClass.get('st.player.GlobalInventory') || [])[0];
  const inv = inventoryOf(m, g);
  if (!inv) return [];
  return slotsOf(m, inv).filter(s => !s.empty).map(s => ({ name: s.item.item_kind, value: s.qty, slot: s }));
}

// =========================================================
//  EDITS
// =========================================================
// New quantity: count is re-encoded at whatever size it needs, and the chk
// copy (when the game keeps one) is updated to match. count comes after chk,
// so it's rewritten first.
export function patchSlotQty(body, slot, qty) {
  if (!Number.isInteger(qty) || qty < 0 || qty > LIMITS.quantity[1])
    return { ok: false, reason: `${slot.item?.item_kind ?? 'slot'}: quantity ${qty} out of range` };
  let b = setVarint(body, slot.qtyOff, slot.qty, qty);
  if (slot.chk) b = setVarint(b, slot.chkOff, slot.chk, encodeResource(qty) | 0);
  return { ok: true, body: b };
}

const SUBCLASS_CLID = Object.fromEntries([...ITEM_CLIDS].map(([hex, name]) => [name, hex]));

const ITEM_CLASS = { Item: 'st.Item', Weapon: 'st.item.Weapon', Armor: 'st.item.Armor', Helmet: 'st.item.Helmet' };

// A fresh item as the game writes one, field by field in the order of the
// save's own schema for the class (it differs between game versions):
// persist None, no flags, and the subclass's defaults — no oils / sockets,
// uncoloured (colour index -1), no pattern, no seal. A field this table
// doesn't know stops the edit rather than guessing its bytes.
export function encodeNewItem(m, uid, kind, subclass, { level = 1, quality = 0 } = {}) {
  const schema = m.header.schemas.get(ITEM_CLASS[subclass]);
  if (!schema) throw new Error(`can't create a ${subclass} item in this save`);
  if (!ITEM_QUALITIES.includes(quality)) throw new Error(`the game has no item quality ${quality}`);
  const defaults = {
    persist: new Uint8Array([0x01]), kind: encodeString(kind), flags: encodeVarint(0),
    quality: encodeVarint(quality), level: encodeVarint(level),
    colorIndex: encodeVarint(-1), pattern: new Uint8Array([0x00]),
    oils: encodeVarint(1),
    damages: encodeVarint(0), slots: encodeVarint(1), color: encodeVarint(0), colorBottom: encodeVarint(-1),
    sealSrc: encodeString(null),
  };
  const parts = [encodeVarint(uid), clidBytes(SUBCLASS_CLID[subclass])];
  for (const f of schema.fields) {
    if (!defaults[f.name]) throw new Error(`can't create a ${subclass} item: unknown field '${f.name}' in this game version`);
    parts.push(defaults[f.name]);
  }
  return concatBytes(parts);
}

// Filled inventory slot: null-bits 02 (item present), chk, count, item.
export function encodeSlotEntry(m, uid, kind, subclass, { qty = 1, level, quality } = {}) {
  return concatBytes([encodeVarint(2), encodeVarint(encodeResource(qty) | 0), encodeVarint(qty),
                      encodeNewItem(m, uid, kind, subclass, { level, quality })]);
}

export function fillSlot(body, slot, entry) {
  if (!slot.empty) throw new Error(`slot ${slot.index + 1} is not empty`);
  return spliceBytes(body, slot.start, slot.end, entry);
}

// Why a slot's item can't be removed, or null. A bare reference can always
// go; a definition can't if the item (or anything inside it) is referenced
// elsewhere.
export function slotRemovalBlocker(m, slot) {
  if (slot.empty || slot.isRef) return null;
  return removalBlocker(m, slot.start, slot.end) ? 'the item is referenced elsewhere in the save' : null;
}

export function clearSlot(m, body, slot) {
  if (slot.empty) return body;
  const why = slotRemovalBlocker(m, slot);
  if (why) throw new Error(`${slot.item.item_kind}: ${why} — removal refused`);
  return spliceBytes(body, slot.start, slot.end, new Uint8Array([0x00]));
}

// Smallest unused object id.
export function nextUid(m) {
  let max = 0;
  for (const uid of m.defs.keys()) if (uid > max) max = uid;
  for (const uid of m.refs.keys()) if (uid > max) max = uid;
  return max + 1;
}

// The stack a new item of `kind` would join, as the game's st.Item.canStack
// decides: same kind, same flags (new items have none), plain Item subclass.
export const stackFor = (slots, kind) =>
  slots.find(sl => !sl.empty && sl.item.subclass === 'Item' && sl.item.item_kind === kind && !sl.item.flags) || null;
