#!/usr/bin/env python3
"""Wartales save patcher — decode, edit resources/companions/inventory, re-encode.

Running with no patch flags lists the current state of the save:
resources, companions (with stats), and player inventory items.

Three kinds of edits are supported:

(1) Global resources (Gold/Influence/Happiness/etc.). Each resource is
    stored twice — encoded `(value*0x1F) XOR 0x5b62db6d` plus a plaintext
    cache. We patch both. Resources whose current value is < 128 are
    stored in a 1-byte hxbit form WITHOUT the encoded copy and are skipped
    here to avoid byte-shifts.

(2) Per-companion fields on every `st.Unit` instance. Schema recovered
    from `hlboot.dat` (see `src/st/Unit.hx::doSerialize@7494`). Editable:
        xp                (i32)
        aptitudePoints    (i32, "unspent" pool)
        level             (i32)
        usedAptitudePoints, usedUpgrades   (i32, bookkeeping)
        pastAttributesUps (Array<String>) — each entry is a stat name like
            "Strength", "Dexterity", "Constitution", "Willpower",
            "Movement", "CritHitPercent" etc. Each "Strength" entry
            contributes +1 to the displayed base Strength, and so on.
            --str/--dex/--con/--wil/--mov/--crit set the COUNT of those
            entries in this array, which shifts subsequent body bytes
            (re-pack handles this transparently).

(3) Player inventory item quantities. Each inventory entry is laid out as
    `[encoded qty][cache qty][item-id varint][0c 5c 01][namelen+1][name]`,
    same convention as global resources (`0c 5c 01 <name>` marker labels
    the slot that PRECEDES it). Cross-128 patches are refused, just like
    resources, to avoid byte-shifts.

    The player can have items in multiple physical places (the party's
    carry-on, the camp stash, sub-tabs of camp like recipes/valuables).
    We don't try to label which is which — we just locate every "player-
    owned" inventory run and present them as one flat TEAM inventory.

    Detection is purely structural: a run is player-owned if it's preceded
    by the `06 01 [N] 02` class-field header (always carry-on; often the
    first array of camp). For each such anchor we also pull in any
    subsequent runs whose first-item id is within _PLAYER_INV_ID_GAP of
    the running max id — this catches camp sub-arrays that serialize
    inline without their own header but get sequential UIDs. Vendor/NPC/
    quest-container inventories sit far away in id-space and are excluded.

    If the same item name appears more than once across the team (e.g.
    RawMaterials in both carry-on and camp), `--item NAME QTY` will error
    and list the candidates with 1-based indexes so the user can re-run
    with the index instead.

Companion targeting: `--companion NAME_OR_INDEX`. Names are matched
case-insensitively (exact, then unique substring). Indexes are 1-based
in the order companions appear in the save body.

Item targeting: `--item NAME_OR_INDEX QTY`. Names are case-insensitive,
exact-match or unique substring; the same name in multiple places yields
a disambiguation error listing indexes. Indexes are 1-based across the
flat team inventory.

Examples:

  # Show resources, companions, and the team inventory:
  python3 patch_save.py save005.dat

  # Set Mikal's XP and add 6 Strength upgrades:
  python3 patch_save.py save005.dat --companion Mikal --xp 9999 --str 6

  # Add 99 unspent aptitude points to companion #3:
  python3 patch_save.py save005.dat --companion 3 --aptitude 99

  # Set Fangs to 99 (unique name, edited wherever it lives):
  python3 patch_save.py save005.dat --item Fangs 99

  # Edit a duplicated name by index (e.g. #37 = camp's RawMaterials):
  python3 patch_save.py save005.dat --item 37 50
"""
import argparse, hashlib, re, struct, sys, zlib
from pathlib import Path

# --- format constants (reversed from hlboot.dat: src/st/GameState.hx) ---
CIPHER_MAGIC      = 0xCAFECAFE
RESOURCE_KEY      = 0x5b62db6d
RESOURCE_MUL      = 0x1F
RESOURCE_MAX      = (0xFFFFFFFF // RESOURCE_MUL)   # 138,547,332

# Resources we've confirmed can be edited.
RESOURCES = [
    ('Gold',        'gold'),
    ('Influence',   'influence'),
    ('Happiness',   'happiness'),
    ('ActionPoint', 'valour'),     # in-game: "Valour Points"
    ('Discovery',   'discovery'),
    ('Knowledge',   'knowledge'),
]
RESOURCE_NAMES = [r[0] for r in RESOURCES]
RESOURCE_FLAG_FOR = {internal: flag for internal, flag in RESOURCES}
RESOURCE_LABEL = {internal: ('Valour' if internal == 'ActionPoint' else internal)
                  for internal, _ in RESOURCES}

# --- low-level codec ---
def cypher(buf: bytearray) -> None:
    """In-place XOR. Encrypt and decrypt are the same operation (involution)."""
    n = len(buf) // 4
    for i in range(n):
        p = i * 4
        w = struct.unpack_from('<I', buf, p)[0]
        struct.pack_into('<I', buf, p, (w ^ p ^ CIPHER_MAGIC) & 0xFFFFFFFF)

def make_signature(data: bytes) -> bytes:
    """SHA-1(data) + 4 mixing rounds c[k] ^= c[k+8] for k in {0,4,8,12}."""
    h = bytearray(hashlib.sha1(data).digest())
    for k in (0, 4, 8, 12):
        a = struct.unpack_from('<I', h, k)[0]
        b = struct.unpack_from('<I', h, k + 8)[0] if k + 12 <= len(h) else 0
        struct.pack_into('<I', h, k, (a ^ b) & 0xFFFFFFFF)
    return bytes(h)

def encode_resource(v: int) -> int:
    return ((v * RESOURCE_MUL) ^ RESOURCE_KEY) & 0xFFFFFFFF

def decode_resource(enc: int):
    x = enc ^ RESOURCE_KEY
    return x // RESOURCE_MUL if x % RESOURCE_MUL == 0 else None

# --- save unpack/pack ---
def unpack(raw: bytes):
    if raw[:3] != b'WTA':
        sys.exit(f"not a Wartales save (magic={raw[:4]!r})")
    magic = raw[:4]
    pos, chunks = 4, []
    while pos + 4 <= len(raw):
        n = struct.unpack_from('<i', raw, pos)[0]; pos += 4
        if n < 0 or pos + n > len(raw):
            sys.exit(f"corrupt chunk length {n} @ {pos-4}")
        chunks.append(bytearray(raw[pos:pos+n])); pos += n
    if len(chunks) < 3:
        sys.exit(f"expected 3 chunks (header/sig/body), got {len(chunks)}")
    encrypted = chunks[0][:1] != b'o'
    if encrypted:
        for c in chunks: cypher(c)
    header = bytes(chunks[0])
    body_raw = bytes(chunks[2])
    compressed = body_raw[:1] == b'\x78'
    body = zlib.decompress(body_raw) if compressed else body_raw
    return magic, header, bytes(chunks[1]), body, encrypted, compressed

def pack(magic: bytes, header: bytes, body: bytes, encrypt: bool, compress: bool) -> bytes:
    sig = make_signature(body)
    body_out = zlib.compress(body) if compress else body
    chunks = [bytearray(header), bytearray(sig), bytearray(body_out)]
    if encrypt:
        for c in chunks: cypher(c)
    out = bytearray(magic)
    for c in chunks:
        out += struct.pack('<i', len(c)); out += c
    return bytes(out)

# --- resource location ---
def find_resource(body: bytes, name: str):
    """Return info about a resource, or None if not present.

    Each resource entry is laid out as:
        <encoded>  <cache>  <id 5B>  0c 5c 01  <len+1><name>

    Three observed layouts (`enc_form`):
      * 'xor5/c5'  — 5B XOR-encoded + 5B cache  (value ≥ 128, anti-tampered)
      * 'xor5/c1'  — 5B XOR-encoded + 1B cache  (value < 128, anti-tampered)
      * 'null/c1'  — single null byte (no XOR copy) + 1B cache.
                     Used by transient resources like ActionPoint
                     ("Valour Points") that aren't anti-tampered.

    A resource name (e.g. "Gold") can appear elsewhere in the body as a
    class/type reference, NOT a resource value. We iterate every
    `0c 5c 01 <name>` marker in body order and return the first one whose
    preceding bytes match one of the three layouts above.

    Returns (enc_off, cache_off, cache_width, cache_val, enc_raw, decoded,
             enc_form). For 'null/c1', enc_raw and decoded are None.
    """
    pat = bytes([0x0c, 0x5c, 0x01, len(name) + 1]) + name.encode()
    for m in re.finditer(re.escape(pat), body):
        name_idx = m.start()
        # 'xor5/c5' — 5B encoded + 5B cache + 5B id = 15 bytes
        five_cache_off = name_idx - 10
        five_enc_off   = name_idx - 15
        if (five_enc_off >= 0 and body[five_enc_off] == 0x80
                and body[five_cache_off] == 0x80):
            cache_val = struct.unpack_from('<i', body, five_cache_off + 1)[0]
            enc_raw   = struct.unpack_from('<I', body, five_enc_off + 1)[0]
            return (five_enc_off, five_cache_off, 5, cache_val, enc_raw,
                    decode_resource(enc_raw), 'xor5/c5')
        # 'xor5/c1' — 5B encoded + 1B cache + 5B id = 11 bytes
        one_cache_off = name_idx - 6
        one_enc_off   = name_idx - 11
        if (one_enc_off >= 0 and body[one_enc_off] == 0x80
                and body[one_cache_off] < 0x80):
            cache_val = body[one_cache_off]
            enc_raw   = struct.unpack_from('<I', body, one_enc_off + 1)[0]
            return (one_enc_off, one_cache_off, 1, cache_val, enc_raw,
                    decode_resource(enc_raw), 'xor5/c1')
        # 'null/c1' — null encoded byte + 1B cache + 5B id = 7 bytes (ActionPoint)
        null_cache_off = name_idx - 6
        null_enc_off   = name_idx - 7
        if (null_enc_off >= 0 and body[null_enc_off] == 0x00
                and body[null_cache_off] < 0x80):
            cache_val = body[null_cache_off]
            return (null_enc_off, null_cache_off, 1, cache_val, None, None,
                    'null/c1')
    return None

def patch_resource(body: bytearray, name: str, new_val: int) -> bool:
    info = find_resource(bytes(body), name)
    label = RESOURCE_LABEL.get(name, name)
    if info is None:
        print(f"  {label:>12}: not found in this save (skipping)")
        return False
    enc_off, cache_off, cache_width, cache_val, enc_raw, _, enc_form = info
    new_w = 1 if 0 <= new_val < 0x80 else 5
    if new_w != cache_width:
        sys.exit(
            f"refusing to patch {label}: {cache_val} → {new_val} would change "
            f"the cache encoding width ({cache_width}B → {new_w}B), shifting "
            f"every byte after it. (Pick a value on the same side of 128, "
            f"or add explicit byte-shift support if you need to cross it.)")
    if enc_form == 'null/c1':
        # No XOR-encoded copy to update — the leading null byte stays as-is.
        body[cache_off] = new_val
        print(f"  {label:>12}: {cache_val:>10}  →  {new_val:<10}  "
              f"(no XOR copy; cache 1B)")
    else:
        new_enc = encode_resource(new_val)
        body[enc_off:enc_off+5] = b'\x80' + struct.pack('<I', new_enc)
        if cache_width == 5:
            body[cache_off:cache_off+5] = b'\x80' + struct.pack('<i', new_val)
        else:
            body[cache_off] = new_val
        print(f"  {label:>12}: {cache_val:>10}  →  {new_val:<10}  "
              f"(cache {cache_width}B; enc 0x{enc_raw:08x} → 0x{new_enc:08x})")
    return True

# --- player inventory ---
# Inventory entries use the same `0c 5c 01 <name>` marker convention as
# global resources: the marker labels the slot that PRECEDES it. Each
# entry is laid out as:
#     <encoded qty>  <cache qty>  <item-id varint>  0c 5c 01  <len+1><name>
#                                                                       (then optional `00 02` separator before next entry)
# Three slot forms — same three the resource codec uses (`xor5/c5`,
# `xor5/c1`, `null/c1`):
#   * xor5/c5 — 5B XOR-encoded + 5B cache (`80 + 4B i32`) + 5B id   (15B,
#               value ≥ 128, anti-tampered)
#   * xor5/c1 — 5B XOR-encoded + 1B cache + 5B id                   (11B,
#               value < 128, anti-tampered)
#   * null/c1 — single `00` byte (no XOR copy) + 1B cache + 5B id   ( 7B,
#               value < 128, NOT anti-tampered)
# Item-id is a 5B varint (`80 + 4-byte LE`), identifying the item kind.
INV_MARKER = b'\x0c\x5c\x01'

def _parse_inv_slot_before(body, marker_off):
    """Parse the (encoded_qty, cache_qty, id) slot that ENDS at marker_off
    (the `0c` byte of an inventory name marker). Returns dict on success,
    None on failure.

    Tries the slot forms in priority order, widest first (so the 15-byte
    xor5/c5 form is recognized before the bytes accidentally look like a
    valid 7-byte null/c1 form). The XOR-encoded forms are accepted only
    when the decoded value matches the cache byte exactly.
    """
    if marker_off < 6: return None
    if body[marker_off-5] != 0x80: return None
    item_id = int.from_bytes(body[marker_off-4:marker_off], 'little')
    # xor5/c5 — 5B encoded (`80 + 4B`) + 5B cache (`80 + 4B i32`) + 5B id.
    if (marker_off >= 15 and body[marker_off-15] == 0x80
            and body[marker_off-10] == 0x80):
        enc_raw = int.from_bytes(body[marker_off-14:marker_off-10], 'little')
        cache_val = struct.unpack_from('<i', body, marker_off-9)[0]
        decoded = decode_resource(enc_raw)
        if decoded == cache_val:
            return {'enc_w': 5, 'cache_w': 5,
                    'enc_off': marker_off-15, 'enc_raw': enc_raw,
                    'cache_off': marker_off-10, 'cache': cache_val,
                    'id_off': marker_off-5, 'id': item_id,
                    'slot_start': marker_off-15}
    # 1B-cache forms below — require the cache byte to be < 0x80 (hxbit
    # varint short form).
    cache = body[marker_off-6]
    if cache >= 0x80: return None
    # xor5/c1 — 5B encoded + 1B cache + 5B id.
    if marker_off >= 11 and body[marker_off-11] == 0x80:
        enc_raw = int.from_bytes(body[marker_off-10:marker_off-6], 'little')
        decoded = decode_resource(enc_raw)
        if decoded == cache:
            return {'enc_w': 5, 'cache_w': 1,
                    'enc_off': marker_off-11, 'enc_raw': enc_raw,
                    'cache_off': marker_off-6, 'cache': cache,
                    'id_off': marker_off-5, 'id': item_id,
                    'slot_start': marker_off-11}
    # null/c1 — 1B null + 1B cache + 5B id.
    if marker_off >= 7 and body[marker_off-7] == 0x00:
        return {'enc_w': 1, 'cache_w': 1,
                'enc_off': marker_off-7, 'enc_raw': None,
                'cache_off': marker_off-6, 'cache': cache,
                'id_off': marker_off-5, 'id': item_id,
                'slot_start': marker_off-7}
    return None

# Player-owned inventory arrays are preceded by 4 bytes serializing their
# parent class's last few fields, ending in `06 01 [N] 02` — `06` and `01`
# stay constant across saves (verified on multiple saves with very different
# item counts), `[N]` is a varint that differs per save (UID-counter-ish),
# and `02` opens the inventory field itself. Carry-on always has this
# header; the camp class's first inventory array (e.g. the valuables tab)
# also has it. Subsequent camp sub-arrays (recipes tab, main items tab) do
# NOT get a fresh `06 01 [N] 02` header — they're written inline after the
# previous sub-array, with only sequential UIDs to associate them.
def _has_player_inv_header(body, slot_start):
    if slot_start < 4: return False
    pre = body[slot_start-4:slot_start]
    return pre[0] == 0x06 and pre[1] == 0x01 and pre[3] == 0x02

# Camp sub-arrays (valuables, recipes, main tab, …) serialize separately but
# their item UIDs are allocated together, so they land within a small id-gap
# of each other. Anything further than this from the last anchor's max id is
# considered a different inventory (NPC, vendor, etc.) and skipped. Empirical
# floor; widen if a save shows camp sub-arrays with larger id holes between
# them.
_PLAYER_INV_ID_GAP = 50

def _find_all_inv_runs(body):
    """Internal: return every contiguous inventory run in body order. A run
    is a maximal sequence of `[qty][id][marker][name]` entries where each
    entry's slot starts exactly where the previous entry ends (including
    the optional `00 02` separator). Includes player inventories AND every
    vendor/NPC inventory in the save."""
    candidates = []
    for m in re.finditer(re.escape(INV_MARKER), body):
        marker_off = m.start()
        name_lp1_off = marker_off + 3
        if name_lp1_off >= len(body): continue
        plus1 = body[name_lp1_off]
        if plus1 < 2 or plus1 > 31: continue
        n = plus1 - 1
        nb = body[name_lp1_off+1:name_lp1_off+1+n]
        if not all(0x20 <= c < 0x7f for c in nb): continue
        slot = _parse_inv_slot_before(body, marker_off)
        if slot is None: continue
        name_end = name_lp1_off + 1 + n
        has_trailer = (name_end + 2 <= len(body) and
                       body[name_end] == 0x00 and body[name_end+1] == 0x02)
        entry_end = name_end + 2 if has_trailer else name_end
        candidates.append({
            'slot_start': slot['slot_start'],
            'enc_w': slot['enc_w'], 'cache_w': slot['cache_w'],
            'enc_off': slot['enc_off'], 'enc_raw': slot['enc_raw'],
            'cache_off': slot['cache_off'], 'qty': slot['cache'],
            'id_off': slot['id_off'], 'id': slot['id'],
            'marker_off': marker_off, 'name': nb.decode('utf-8'),
            'name_lp1_off': name_lp1_off, 'name_end': name_end,
            'entry_end': entry_end, 'has_trailer': has_trailer,
        })
    candidates.sort(key=lambda c: c['slot_start'])
    runs, cur = [], []
    for c in candidates:
        if cur and cur[-1]['entry_end'] == c['slot_start']:
            cur.append(c)
        else:
            if cur: runs.append(cur)
            cur = [c]
    if cur: runs.append(cur)
    return runs

def find_team_inventory(body):
    """Return every player-owned inventory entry as a single flat list,
    sorted by body offset (and within each run, by item position).

    Detection (purely structural, content-agnostic):
      1. Find every run preceded by a `06 01 [N] 02` class-field header
         (= `_has_player_inv_header`). These are the "anchors" — runs the
         parent class explicitly opens as inventory fields. Always includes
         carry-on; may include the first sub-array of a camp class.
      2. For each anchor, walk runs in ascending-id order and pull in any
         subsequent run whose first-item id is within _PLAYER_INV_ID_GAP of
         the running max id. This catches camp sub-arrays (recipes, main
         items, valuables tabs) that don't get their own `06 01 [N] 02`
         header but get sequential UIDs from the same id-cluster.
      3. Vendor/NPC/quest-container inventories sit far away in id-space and
         get filtered out by step 2.

    Empty list if no player-owned anchor exists.
    """
    runs = _find_all_inv_runs(body)
    anchors = sorted(
        [r for r in runs if _has_player_inv_header(body, r[0]['slot_start'])],
        key=lambda r: r[0]['id'])
    if not anchors:
        return []
    by_first_id = sorted(runs, key=lambda r: r[0]['id'])
    selected = set()
    for anchor in anchors:
        selected.add(id(anchor))
        max_id = anchor[-1]['id']
        for r in by_first_id:
            if id(r) in selected: continue
            first_id = r[0]['id']
            if first_id <= max_id: continue
            if first_id - max_id > _PLAYER_INV_ID_GAP: break
            selected.add(id(r))
            max_id = r[-1]['id']
    team_runs = sorted((r for r in runs if id(r) in selected),
                       key=lambda r: r[0]['slot_start'])
    return [e for r in team_runs for e in r]

# Backward-compatible alias: the old single-inventory API.
def find_inventory(body):
    """Deprecated alias for `find_team_inventory`."""
    return find_team_inventory(body)

def resolve_inventory_item(items, identifier: str):
    """Match `identifier` against a 1-based index or an item name (case-
    insensitive exact, then unique substring) in the team inventory.

    Aborts on no/ambiguous match. When a name matches multiple entries
    (same item present in both carry-on and camp), the error lists the
    candidates with their indexes so the user can re-run with the index."""
    if identifier.isdigit():
        i = int(identifier)
        if 1 <= i <= len(items):
            return items[i-1]
        sys.exit(f"--item: index {i} out of range (1..{len(items)})")
    needle = identifier.lower()
    exact = [(i+1, e) for i, e in enumerate(items)
             if e['name'].lower() == needle]
    if len(exact) == 1: return exact[0][1]
    if len(exact) > 1:
        rows = ', '.join(f"#{idx}={e['name']}(id=0x{e['id']:x},qty={e['qty']})"
                         for idx, e in exact)
        sys.exit(f"--item {identifier!r}: matches multiple entries "
                 f"({rows}). Use the 1-based index instead.")
    sub = [(i+1, e) for i, e in enumerate(items)
           if needle in e['name'].lower()]
    if len(sub) == 1: return sub[0][1]
    if len(sub) > 1:
        rows = ', '.join(f"#{idx}={e['name']}(id=0x{e['id']:x},qty={e['qty']})"
                         for idx, e in sub)
        sys.exit(f"--item {identifier!r}: ambiguous substring "
                 f"({rows}). Use the 1-based index or a more specific name.")
    names = ', '.join(f"#{i+1}:{e['name']}" for i, e in enumerate(items))
    sys.exit(f"--item {identifier!r}: not found in team inventory. "
             f"Available: {names}")

def patch_inventory_item(body: bytearray, entry: dict, new_qty: int) -> bool:
    """Patch an inventory entry's qty (cache + XOR copy if present).

    Refuses any patch that would change the cache encoding width
    (1B ↔ 5B), since that shifts every subsequent byte in the body.
    The encoded form (`00` null vs 5B XOR) is also preserved — we don't
    convert between anti-tampered and non-anti-tampered slots.
    """
    cur_qty = entry['qty']
    cur_cw = entry['cache_w']
    new_cw = 5 if new_qty >= 0x80 else 1
    if cur_cw != new_cw:
        if cur_cw == 1:
            sys.exit(
                f"refusing to patch {entry['name']}: {cur_qty} → {new_qty} "
                f"would widen the qty cache from 1B to 5B, shifting every "
                f"byte after it. Pick a value in 0..127.")
        else:
            sys.exit(
                f"refusing to patch {entry['name']}: {cur_qty} → {new_qty} "
                f"would shrink the qty cache from 5B to 1B, shifting every "
                f"byte after it. Pick a value ≥ 128.")
    if cur_cw == 5:
        body[entry['cache_off']:entry['cache_off']+5] = b'\x80' + struct.pack('<i', new_qty)
    else:
        body[entry['cache_off']] = new_qty
    if entry['enc_w'] == 5:
        new_enc = encode_resource(new_qty)
        body[entry['enc_off']:entry['enc_off']+5] = b'\x80' + struct.pack('<I', new_enc)
        old_enc = entry['enc_raw'] or 0
        form = 'xor5/c5' if cur_cw == 5 else 'xor5/c1'
        print(f"  {entry['name']:<24} {cur_qty:>10}  →  {new_qty:<10}  "
              f"({form}; enc 0x{old_enc:08x} → 0x{new_enc:08x}; id=0x{entry['id']:x})")
    else:
        print(f"  {entry['name']:<24} {cur_qty:>10}  →  {new_qty:<10}  "
              f"(null/c1; id=0x{entry['id']:x})")
    return True

# --- hxbit varint / string codec (for companion fields) ---
# addInt: 0..127 → 1 byte; otherwise → 0x80 then 4-byte LE i32.
# addString: addInt(len+1) then UTF-8 bytes; 0 means null, 1 means "".
def varint_width(v: int) -> int:
    return 1 if 0 <= v < 0x80 else 5

def encode_varint(v: int) -> bytes:
    if 0 <= v < 0x80:
        return bytes([v])
    return b'\x80' + struct.pack('<i', v)

def read_varint(b: bytes, off: int):
    """Returns (value, new_offset)."""
    bv = b[off]
    if bv < 0x80:
        return bv, off + 1
    if bv == 0x80:
        return struct.unpack_from('<i', b, off + 1)[0], off + 5
    raise ValueError(f"unexpected hxbit varint marker 0x{bv:02x} at 0x{off:x}")

def encode_string(s):
    if s is None:
        return b'\x00'
    enc = s.encode('utf-8')
    return encode_varint(len(enc) + 1) + enc

def read_string(b: bytes, off: int):
    """Returns (string-or-None, new_offset)."""
    plus1, off2 = read_varint(b, off)
    if plus1 == 0:
        return None, off2
    if plus1 == 1:
        return '', off2
    n = plus1 - 1
    return b[off2:off2+n].decode('utf-8', errors='replace'), off2 + n

# --- companion location ---
# Each st.Unit instance is preceded by a 4-byte sequence (the UID, written raw).
# Across all companions in this save the high bytes are constant: `91 6a 02`.
# That lets us locate every companion by the marker `91 6a 02` followed by
# `[len+1] [name]`.
COMPANION_MARKER = b'\x91\x6a\x02'

def enumerate_unit_names(body: bytes):
    """Yield (name_offset, raw_name) for every plausible st.Unit in the body.

    A name is a length-prefixed UTF-8 string preceded by COMPANION_MARKER.
    We require the name to be 1..30 printable ASCII chars to avoid matching
    arbitrary bytes that happen to follow the marker.
    """
    for m in re.finditer(re.escape(COMPANION_MARKER), body):
        off = m.end()
        if off >= len(body): continue
        plus1 = body[off]
        if plus1 < 2 or plus1 > 31: continue   # 1..30-char name
        n = plus1 - 1
        name_bytes = body[off+1:off+1+n]
        if not all(0x20 <= c < 0x7f for c in name_bytes): continue
        yield off, name_bytes.decode('utf-8', errors='replace')

# --- st.Unit.upgrades array (the actual stat-bonus source) ---
# Each entry is `{a: AttributeKind (string), base: Bool, v: Int}`. UnitStats.load
# folds these in via `addBonus(stats, a, v)`, so the displayed base stat for
# attribute X is `class_default(X) + sum(entry.v where entry.a == X)`.
#
# CLI keys → AttributeKind enum names:
BASE_STAT_KEYS = {
    'str':  'Strength',
    'dex':  'Dexterity',
    'con':  'Constitution',
    'wil':  'Willpower',
    'mov':  'Movement',
    'crit': 'CritHitPercent',
}

# AttributeKind names we accept as valid `a` values when parsing `upgrades`.
# Used as a heuristic filter to recognize the upgrades array start.
KNOWN_ATTRS = {
    'Strength', 'Dexterity', 'Constitution', 'Willpower', 'Movement',
    'CritHitPercent', 'CritHitDamageBonusPercent', 'MaxHealth', 'Armor',
    'Guard', 'VisionRange', 'Morale', 'Transport',
    'DamageBonusPercent', 'DamageReducePercent',
    'DamageBonusOppAttack', 'DamageBonusCrossbow',
    'DistanceBonus', 'PrecisionBonus',
}

def _looks_like_skill(s):
    """Heuristic: skill names are short alnum identifiers starting with uppercase."""
    if not s or len(s) > 30 or len(s) < 2: return False
    if not all(0x20 <= ord(c) < 0x7f for c in s): return False
    if not s[0].isalpha() or not s.replace('_', '').isalnum(): return False
    return True

def _try_parse_upgrades_block(body, off, origin_off):
    """Parse `overrideUnitClass + upgrades + learntSkills + status + skillLevels`
    starting at `off`. Validates by requiring `status` and `skillLevels` to be
    empty (matches every observed companion in our saves) and that we land at
    or before the known `originRegion` offset.

    Returns dict on success, None on failure.
    """
    cur = off
    try: ouc, cur = read_string(body, cur)
    except Exception: return None
    if ouc is not None and (len(ouc) > 30 or
                            not all(0x20 <= ord(c) < 0x7f for c in ouc)):
        return None
    upgrades_lp1_off = cur
    try: up_lp1, cur = read_varint(body, cur)
    except Exception: return None
    if not (0 <= up_lp1 <= 20): return None
    upgrades = []
    for _ in range(max(0, up_lp1 - 1)):
        try: bm_p1, cur = read_varint(body, cur)
        except Exception: return None
        bm = bm_p1 - 1
        if bm not in (0, 1): return None
        a = None
        if bm & 1:
            try: a, cur = read_string(body, cur)
            except Exception: return None
            if a not in KNOWN_ATTRS: return None
        if cur >= len(body): return None
        bb = body[cur]; cur += 1
        if bb not in (0, 1): return None
        try: v, cur = read_varint(body, cur)
        except Exception: return None
        if not (-1000 <= v <= 1000): return None
        upgrades.append({'a': a, 'base': bool(bb), 'v': v})
    upgrades_end = cur
    # learntSkills
    try: sk_lp1, cur = read_varint(body, cur)
    except Exception: return None
    if not (1 <= sk_lp1 <= 30): return None
    skills = []
    for _ in range(max(0, sk_lp1 - 1)):
        try: s, cur = read_string(body, cur)
        except Exception: return None
        if not _looks_like_skill(s): return None
        skills.append(s)
    # status (require empty for this heuristic — matches observed saves)
    if cur >= len(body) or body[cur] != 0x01: return None
    cur += 1
    # skillLevels (require empty)
    if cur >= len(body) or body[cur] != 0x01: return None
    cur += 1
    # The block must end at or before originRegion (which is past skinData).
    if cur > origin_off: return None
    # First skinData byte is a Dynamic tag — should be a small int.
    if not (0 <= body[cur] <= 15): return None
    return {
        'overrideUnitClass': ouc,
        'upgrades_lp1_off': upgrades_lp1_off,
        'upgrades_end_off': upgrades_end,
        'upgrades': upgrades,
        'learntSkills': skills,
    }

def find_unit_upgrades(body, name_off, origin_off, search_window=300):
    """Locate the upgrades array for the unit at `name_off`.

    Walks past name/woman/kind/flags exactly, then heuristically scans forward
    over the variable-length `assignedTool` reference (its hxbit `addAnyRef`
    encoding is non-trivial: null=`00`, otherwise CLID + inline content). The
    first offset whose `_try_parse_upgrades_block` succeeds — and lands at or
    before the known originRegion — is the upgrades array start.
    """
    cur = name_off
    _, cur = read_string(body, cur)        # name
    cur += 1                                # woman (1 byte bool)
    _, cur = read_string(body, cur)        # kind
    _, cur = read_varint(body, cur)        # flags (i32)
    flags_end = cur
    for delta in range(0, search_window):
        x = flags_end + delta
        if x >= len(body): break
        info = _try_parse_upgrades_block(body, x, origin_off)
        if info is not None:
            info['assignedTool_skip'] = delta
            return info
    return None

def find_companion_block(body: bytes, name_off: int, search_limit: int = 1500):
    """Locate the field block (originRegion .. pastAttributesUps) for one Unit.

    Schema (post-skinData) per Unit.hx::doSerialize:
        addString(originRegion)
        skinTextureIndex (null<i32>)   -- 1 byte flag, then optional varint
        addInt(level)
        addInt(aptitudePoints)
        aptitudePointsPreselect.length+1 (== 1 in all observed saves: empty array)
        addInt(usedAptitudePoints)
        addInt(usedUpgrades)
        addInt(xp)
        pastAttributesUps array of strings

    We scan candidate originRegion strings forward from the name and accept
    the first position whose entire field block parses with values in
    plausible ranges. Returns None if no plausible block is found.
    """
    end = min(len(body), name_off + search_limit)
    for off in range(name_off + 1, end):
        try:
            origin, p = read_string(body, off)
        except Exception:
            continue
        if not origin or len(origin) < 3 or len(origin) > 30: continue
        if not all(0x20 <= ord(c) < 0x7f for c in origin): continue
        cur = p
        if cur >= len(body): continue
        # skinTextureIndex (null<i32>)
        flag = body[cur]; cur += 1
        if flag not in (0, 1): continue
        if flag == 1:
            try:
                _, cur = read_varint(body, cur)
            except: continue
        # level
        level_off = cur
        try: level, cur = read_varint(body, cur)
        except: continue
        if not (0 <= level <= 100): continue
        # aptitudePoints
        ap_off = cur
        try: ap, cur = read_varint(body, cur)
        except: continue
        if not (0 <= ap <= 100): continue
        # aptitudePointsPreselect: require an empty array (len+1 == 1 byte)
        if cur >= len(body): continue
        ap_pre_off = cur
        if body[cur] != 0x01: continue
        cur += 1
        # usedAptitudePoints
        usedAp_off = cur
        try: usedAp, cur = read_varint(body, cur)
        except: continue
        if not (0 <= usedAp <= 100): continue
        # usedUpgrades
        usedUpg_off = cur
        try: usedUpg, cur = read_varint(body, cur)
        except: continue
        if not (0 <= usedUpg <= 100): continue
        # xp
        xp_off = cur
        try: xp, cur = read_varint(body, cur)
        except: continue
        if not (0 <= xp <= 10_000_000): continue
        # pastAttributesUps array
        paUps_lp1_off = cur
        try: paUps_lp1, cur = read_varint(body, cur)
        except: continue
        if paUps_lp1 == 0:
            paUps = []
            paUps_strings_off = cur
        else:
            paUps_strings_off = cur
            paUps = []
            ok = True
            for _ in range(paUps_lp1 - 1):
                try: s, cur = read_string(body, cur)
                except: ok = False; break
                if s is None or len(s) > 50:
                    ok = False; break
                paUps.append(s)
            if not ok: continue
        return {
            'name_off': name_off,
            'origin_region': origin,
            'origin_off': off,
            'level': level, 'level_off': level_off,
            'ap': ap, 'ap_off': ap_off,
            'ap_preselect_off': ap_pre_off,
            'usedAp': usedAp, 'usedAp_off': usedAp_off,
            'usedUpg': usedUpg, 'usedUpg_off': usedUpg_off,
            'xp': xp, 'xp_off': xp_off,
            'paUps_lp1_off': paUps_lp1_off,
            'paUps_strings_off': paUps_strings_off,
            'paUps': paUps,
            'paUps_end_off': cur,
        }
    return None

def enumerate_companions(body: bytes):
    """Return a list of dicts, one per st.Unit in body order. Each dict
    includes both the post-skinData block (level/ap/xp/paUps) AND the
    pre-skinData upgrades array (the actual stat-bonus source)."""
    out = []
    for name_off, name in enumerate_unit_names(body):
        block = find_companion_block(body, name_off)
        if block is None:
            continue
        block['name'] = name
        try:
            after_name = name_off + 1 + (body[name_off] - 1)
            woman = body[after_name]; after_woman = after_name + 1
            kind, _ = read_string(body, after_woman)
        except Exception:
            kind = '?'
            woman = 0
        block['kind'] = kind or ''
        block['woman'] = bool(woman)
        # Locate the upgrades array for this unit (best-effort — the
        # heuristic depends on status/skillLevels being empty, which holds
        # for every companion in the saves we've tested).
        ups = find_unit_upgrades(body, name_off, block['origin_off'])
        if ups is not None:
            block['upgrades_lp1_off'] = ups['upgrades_lp1_off']
            block['upgrades_end_off'] = ups['upgrades_end_off']
            block['upgrades'] = ups['upgrades']
            block['learntSkills'] = ups['learntSkills']
        else:
            block['upgrades_lp1_off'] = None
            block['upgrades_end_off'] = None
            block['upgrades'] = None
            block['learntSkills'] = None
        out.append(block)
    for i, c in enumerate(out, start=1):
        c['idx'] = i
    return out

def _encode_upgrade_entry(entry):
    """Serialize a single upgrades-array entry: bitmask byte + optional addString(a)
    + addBool(base) + addInt(v)."""
    a = entry.get('a')
    bm = 1 if a is not None else 0
    out = encode_varint(bm + 1)            # bitmask + 1
    if bm & 1:
        out += encode_string(a)             # addString(a)
    out += bytes([1 if entry['base'] else 0])  # addBool(base)
    out += encode_varint(int(entry['v']))   # addInt(v)
    return out

def rewrite_upgrades(body: bytearray, comp: dict, new_list):
    """Replace the upgrades array (length-prefix + entries) with `new_list`.
    Shifts subsequent body bytes by the size delta. pack() recomputes SHA-1."""
    if comp['upgrades_lp1_off'] is None:
        sys.exit(f"upgrades array not located for {comp['name']}; cannot patch")
    start = comp['upgrades_lp1_off']
    end = comp['upgrades_end_off']
    new_blob = encode_varint(len(new_list) + 1) + b''.join(
        _encode_upgrade_entry(e) for e in new_list)
    body[start:end] = new_blob
    delta = len(new_blob) - (end - start)
    comp['upgrades'] = list(new_list)
    comp['upgrades_end_off'] = start + len(new_blob)
    return delta

def set_upgrade_for_attr(body: bytearray, comp: dict, attr_label: str, target_v: int):
    """Set the `upgrades` total for a given attribute label to exactly `target_v`.

    Replaces all existing entries with `a == attr_label` by a single new entry
    `{a: attr_label, base: True, v: target_v}` (or removes them entirely if
    target_v == 0). Other entries are preserved in their original order.
    """
    cur = comp.get('upgrades') or []
    cur_total = sum(int(e['v']) for e in cur if e.get('a') == attr_label)
    others = [e for e in cur if e.get('a') != attr_label]
    new_list = list(others)
    if target_v != 0:
        new_list.append({'a': attr_label, 'base': True, 'v': int(target_v)})
    rewrite_upgrades(body, comp, new_list)
    print(f"  {comp['name']:>10}.upgrades.{attr_label:<14}: "
          f"{cur_total:+d} → {target_v:+d}  "
          f"(displayed base = class_default {target_v:+d})")

def resolve_companion(companions, identifier: str):
    """Match `identifier` against a 1-based index or a companion name."""
    if identifier.isdigit():
        i = int(identifier)
        if 1 <= i <= len(companions):
            return companions[i-1]
        sys.exit(f"--companion: index {i} out of range (1..{len(companions)})")
    needle = identifier.lower()
    exact = [c for c in companions if c['name'].lower() == needle]
    if len(exact) == 1: return exact[0]
    if len(exact) > 1:
        names = ', '.join(c['name'] for c in exact)
        sys.exit(f"--companion {identifier!r}: ambiguous (matches: {names})")
    sub = [c for c in companions if needle in c['name'].lower()]
    if len(sub) == 1: return sub[0]
    if len(sub) > 1:
        names = ', '.join(c['name'] for c in sub)
        sys.exit(f"--companion {identifier!r}: ambiguous (matches: {names})")
    names = ', '.join(c['name'] for c in companions)
    sys.exit(f"--companion {identifier!r}: not found. Available: {names}")

def patch_companion_int(body: bytearray, comp: dict, field: str, new_val: int):
    """Patch level / aptitudePoints / xp / usedAptitudePoints / usedUpgrades.

    Refuses if the new value would change the encoding width (1-byte ↔ 5-byte),
    so all subsequent offsets stay valid in this run. Re-list to see results.
    """
    field_to_offkey = {
        'level':  'level_off',
        'ap':     'ap_off',
        'usedAp': 'usedAp_off',
        'usedUpg':'usedUpg_off',
        'xp':     'xp_off',
    }
    off = comp[field_to_offkey[field]]
    cur_val = comp[field]
    cur_w = varint_width(cur_val)
    new_w = varint_width(new_val)
    if cur_w != new_w:
        sys.exit(
            f"refusing to patch {comp['name']}.{field}: {cur_val}→{new_val} "
            f"would change varint width ({cur_w}B→{new_w}B), shifting subsequent "
            f"bytes. (Pick a value on the same side of 128, or do an explicit "
            f"two-step patch.)")
    new_bytes = encode_varint(new_val)
    body[off:off+cur_w] = new_bytes
    print(f"  {comp['name']:>10}.{field:<7}: {cur_val:>8}  →  {new_val:<8}")
    return True

def rewrite_pastAttributesUps(body: bytearray, comp: dict, new_list):
    """Replace the entire pastAttributesUps array with `new_list` (list of strings).

    Shifts all subsequent body bytes by the size delta. Updates `comp` in place
    so callers may continue to reference its (now relative) offsets.
    """
    start = comp['paUps_lp1_off']
    end = comp['paUps_end_off']
    new_blob = encode_varint(len(new_list) + 1) + b''.join(encode_string(s) for s in new_list)
    body[start:end] = new_blob
    delta = len(new_blob) - (end - start)
    comp['paUps'] = list(new_list)
    comp['paUps_end_off'] = start + len(new_blob)
    return delta

def set_base_stat_count(body: bytearray, comp: dict, stat_key: str, target_count: int):
    """Set the count of `BASE_STAT_KEYS[stat_key]` entries in pastAttributesUps to `target_count`.

    Each entry contributes +1 to the displayed base stat for that attribute,
    so this is equivalent to setting the cumulative attribute upgrade count.
    Other entries (Movement, CritHitPercent, etc.) are preserved in order.
    """
    label = BASE_STAT_KEYS[stat_key]
    cur_list = list(comp['paUps'])
    cur_count = sum(1 for s in cur_list if s == label)
    others = [s for s in cur_list if s != label]
    new_list = others + [label] * target_count
    delta = rewrite_pastAttributesUps(body, comp, new_list)
    print(f"  {comp['name']:>10}.{stat_key:<7}: {label} ×{cur_count} → ×{target_count}  "
          f"(paUps now {new_list})")
    return delta

# --- CLI ---
def resource_int(s: str) -> int:
    """Argparse type that validates a resource value is in [0, RESOURCE_MAX]."""
    try: v = int(s)
    except ValueError: raise argparse.ArgumentTypeError(f"not an integer: {s!r}")
    if v < 0 or v > RESOURCE_MAX:
        raise argparse.ArgumentTypeError(
            f"value {v} out of range [0, {RESOURCE_MAX:,}]; encoded form would overflow u32")
    return v

def small_int(s: str) -> int:
    try: v = int(s)
    except ValueError: raise argparse.ArgumentTypeError(f"not an integer: {s!r}")
    if v < 0:
        raise argparse.ArgumentTypeError(f"value {v} must be >= 0")
    return v

def _add_companion_flags(p):
    """Attach the companion-target + per-stat flags to a parser. Used both by
    the per-group sub-parser and by the global parser's --help so the flags
    show up in `patch_save.py --help`."""
    p.add_argument('--companion', metavar='NAME_OR_INDEX',
                   help='target companion (1-based index or case-insensitive name). '
                        'Repeat to patch multiple companions in one invocation; flags '
                        'after each --companion apply to it until the next --companion.')
    p.add_argument('--xp',            type=small_int, metavar='N')
    p.add_argument('--aptitude',      type=small_int, metavar='N',
                   help='set unspent aptitude points')
    p.add_argument('--level',         type=small_int, metavar='N')
    p.add_argument('--used-aptitude', type=small_int, metavar='N')
    p.add_argument('--used-upgrades', type=small_int, metavar='N')
    # Base-stat flags now write to `st.Unit.upgrades` (the source-of-truth
    # that UnitStats.load() folds into displayed stats via addBonus). Each
    # flag SETS the cumulative bonus for that attribute to exactly N — the
    # displayed in-game base = class_default + N. Negative values are
    # accepted (lowers below class default).
    p.add_argument('--str',  dest='base_str',  type=int, metavar='N',
                   help='set Strength upgrades-bonus to +N (displayed base = class_default + N)')
    p.add_argument('--dex',  dest='base_dex',  type=int, metavar='N',
                   help='set Dexterity upgrades-bonus to +N')
    p.add_argument('--con',  dest='base_con',  type=int, metavar='N',
                   help='set Constitution upgrades-bonus to +N')
    p.add_argument('--wil',  dest='base_wil',  type=int, metavar='N',
                   help='set Willpower upgrades-bonus to +N')
    p.add_argument('--mov',  dest='base_mov',  type=int, metavar='N',
                   help='set Movement upgrades-bonus to +N')
    p.add_argument('--crit', dest='base_crit', type=int, metavar='N',
                   help='set CritHitPercent upgrades-bonus to +N')

# Argparse dests touched by _add_companion_flags. Used to detect an empty
# companion group (--companion with no field flags).
_COMPANION_INT_DESTS = ['level', 'aptitude', 'used_aptitude', 'used_upgrades', 'xp']
_COMPANION_STAT_DESTS = ['base_str', 'base_dex', 'base_con', 'base_wil',
                         'base_mov', 'base_crit']

_GLOBAL_FLAGS_NO_VALUE   = set()
_GLOBAL_FLAGS_WITH_VALUE = {'--output', '-o'} | {f'--{flag}' for _, flag in RESOURCES}
_GLOBAL_FLAGS_WITH_2_VALUES = {'--item'}
_COMPANION_FLAGS_WITH_VALUE = {
    '--companion', '--xp', '--aptitude', '--level',
    '--used-aptitude', '--used-upgrades',
    '--str', '--dex', '--con', '--wil', '--mov', '--crit',
}

def _split_companion_groups(argv):
    """Pre-extract global flags from anywhere in argv, then split the
    remainder on each `--companion`.

    Returns (global_argv, [companion_argv, ...]). This lets the user write
    `-o file.dat` (or any global flag) before, between, or after companion
    groups — each `--companion ... --xp ...` block stays self-contained
    even if `-o` follows it.
    """
    global_argv = []
    rest = []
    i = 0
    n = len(argv)
    while i < n:
        a = argv[i]
        # Long-form `--flag=value` — classify by stem. `--item=NAME` isn't
        # supported (it takes two positional values), so route it to rest if
        # someone tries — argparse will error on it.
        if a.startswith('--') and '=' in a:
            stem = a.split('=', 1)[0]
            (global_argv if stem in _GLOBAL_FLAGS_WITH_VALUE | _GLOBAL_FLAGS_NO_VALUE
             else rest).append(a)
            i += 1
            continue
        if a in _GLOBAL_FLAGS_NO_VALUE:
            global_argv.append(a); i += 1; continue
        if a in _GLOBAL_FLAGS_WITH_VALUE:
            global_argv.append(a)
            if i + 1 < n: global_argv.append(argv[i+1])
            i += 2; continue
        if a in _GLOBAL_FLAGS_WITH_2_VALUES:
            global_argv.append(a)
            if i + 1 < n: global_argv.append(argv[i+1])
            if i + 2 < n: global_argv.append(argv[i+2])
            i += 3; continue
        if a in _COMPANION_FLAGS_WITH_VALUE:
            rest.append(a)
            if i + 1 < n: rest.append(argv[i+1])
            i += 2; continue
        # Positional (the input .dat) — treat as global. Only one expected.
        if not a.startswith('-'):
            global_argv.append(a); i += 1; continue
        # Unknown flag — let the global parser error on it.
        global_argv.append(a); i += 1

    # Split the companion-side tokens on each --companion.
    idxs = [k for k, t in enumerate(rest) if t == '--companion']
    if not idxs:
        if rest:
            stray = [t for t in rest if t.startswith('-')]
            sys.exit(f"companion patches require --companion NAME_OR_INDEX "
                     f"(saw {' '.join(stray) or rest})")
        return global_argv, []
    if idxs[0] != 0:
        stray = rest[:idxs[0]]
        sys.exit(f"companion-field flags before --companion: {' '.join(stray)} "
                 f"(put them after a --companion target)")
    groups = []
    for i, idx in enumerate(idxs):
        nxt = idxs[i+1] if i+1 < len(idxs) else len(rest)
        groups.append(rest[idx:nxt])
    return global_argv, groups

def _extract_companion_patches(group_args):
    """Collect non-None companion-field patches from a parsed group namespace."""
    int_fields = {
        'level':  group_args.level,
        'ap':     group_args.aptitude,
        'usedAp': group_args.used_aptitude,
        'usedUpg':group_args.used_upgrades,
        'xp':     group_args.xp,
    }
    int_fields = {k: v for k, v in int_fields.items() if v is not None}
    stat_targets = {
        'str':  group_args.base_str,
        'dex':  group_args.base_dex,
        'con':  group_args.base_con,
        'wil':  group_args.base_wil,
        'mov':  group_args.base_mov,
        'crit': group_args.base_crit,
    }
    stat_targets = {k: v for k, v in stat_targets.items() if v is not None}
    return int_fields, stat_targets

def main():
    # Global parser owns input file, --output, resources, --item.
    # Companion flags are also added so `--help` shows them all in one place,
    # but at runtime we hand them to the per-group sub-parser instead.
    p = argparse.ArgumentParser(
        description=__doc__,
        formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('input', help='input save .dat')
    p.add_argument('--output', '-o',
                   help='output file (default: <input>_patched.dat)')
    for internal, flag in RESOURCES:
        label = RESOURCE_LABEL[internal]
        p.add_argument(f'--{flag}', dest=f'res_{flag}',
                       type=resource_int, metavar='N',
                       help=f'set {label} to N (0..{RESOURCE_MAX:,})')
    p.add_argument('--item', action='append', nargs=2,
                   metavar=('NAME_OR_INDEX', 'QTY'),
                   help='set team-inventory item qty by 1-based index or name '
                        '(case-insensitive, exact or unique substring). Repeat '
                        'to patch multiple items. Names that match multiple '
                        'entries (e.g. RawMaterials in both carry-on and camp) '
                        'error and list the indexes — re-run with the index. '
                        'Cross-128 changes are refused.')
    _add_companion_flags(p)   # for --help only; consumed by the sub-parser at runtime

    # Split sys.argv into pre-companion globals + one chunk per --companion.
    raw_argv = sys.argv[1:]
    global_argv, comp_groups = _split_companion_groups(raw_argv)

    # Parse globals against the global parser. The companion flags exposed
    # there for --help are unused here (they have no values in global_argv),
    # but they share dests with the sub-parser, which is fine.
    args = p.parse_args(global_argv)

    # Build a sub-parser used for each --companion ... block.
    sub = argparse.ArgumentParser(
        prog='--companion-group', add_help=False,
        description='per-companion patches (after each --companion)')
    _add_companion_flags(sub)

    parsed_groups = []
    for g in comp_groups:
        ga = sub.parse_args(g)
        if not ga.companion:
            sys.exit("internal: companion group missing --companion target")
        int_fields, stat_targets = _extract_companion_patches(ga)
        if not int_fields and not stat_targets:
            sys.exit(f"--companion {ga.companion!r}: no field patches given for this "
                     f"group (use --xp/--aptitude/--level/--str/--dex/--con/--wil/"
                     f"--mov/--crit/--used-aptitude/--used-upgrades)")
        parsed_groups.append({
            'identifier': ga.companion,
            'int_fields': int_fields,
            'stat_targets': stat_targets,
        })

    src = Path(args.input)
    if not src.exists(): sys.exit(f"file not found: {src}")
    raw = src.read_bytes()
    magic, header, sig, body, encrypted, compressed = unpack(raw)
    body_ba = bytearray(body)

    print(f"=== {src.name} ===")
    print(f"  magic={magic.decode('latin1')}  encrypted={encrypted}  compressed={compressed}")
    print(f"  body={len(body):,} bytes")

    print(f"\nResources currently in save:")
    for internal, _ in RESOURCES:
        label = RESOURCE_LABEL[internal]
        info = find_resource(bytes(body_ba), internal)
        if info:
            _, _, cache_width, cache_val, _, decoded, enc_form = info
            if enc_form == 'null/c1':
                tail = '(no XOR copy; 1B cache)  ✓'
            else:
                consistent = '✓' if decoded == cache_val else '✗ (cache/encoded mismatch)'
                tail = f"encoded → {decoded}  ({cache_width}B cache)  {consistent}"
            print(f"  {label:>12}: {cache_val:>10}  {tail}")
        else:
            print(f"  {label:>12}: not present")

    comps = enumerate_companions(bytes(body_ba))
    print(f"\nCompanions ({len(comps)} found):")
    print(f"  {'#':>2}  {'name':<14} {'kind':<14} "
          f"{'lvl':>3} {'ap':>3} {'used':>5} {'upg':>3} {'xp':>7}  upgrades-bonuses")
    for c in comps:
        ups = c.get('upgrades')
        if ups is None:
            upg_str = '<could not locate>'
        elif not ups:
            upg_str = '—'
        else:
            upg_str = ', '.join(
                f"{e['a']}{int(e['v']):+d}" + ('*' if not e['base'] else '')
                for e in ups)
        print(f"  {c['idx']:>2}  {c['name']:<14} {c['kind']:<14} "
              f"{c['level']:>3} {c['ap']:>3} {c['usedAp']:>5} {c['usedUpg']:>3} "
              f"{c['xp']:>7}  {upg_str}")
    print("  (upgrades-bonuses: each `Attr+N` = +N to that base stat. "
          "Trailing `*` = base:false (item/effect modifier).)")

    team_inv = find_team_inventory(bytes(body_ba))
    print(f"\nTeam inventory ({len(team_inv)} items"
          f"{', no player-owned arrays located' if not team_inv else ''}):")
    for i, e in enumerate(team_inv, start=1):
        if e['enc_w'] == 5:
            form = 'xor5/c5' if e['cache_w'] == 5 else 'xor5/c1'
        else:
            form = 'null/c1'
        print(f"  #{i:>3}  {e['name']:<24} {e['qty']:>7}  "
              f"id=0x{e['id']:04x}  ({form})")

    # Build resource patch list (keyed by internal Wartales name).
    res_patches = {internal: getattr(args, f'res_{flag}')
                   for internal, flag in RESOURCES
                   if getattr(args, f'res_{flag}') is not None}

    # Parse --item NAME QTY patches.
    inv_patches = []   # list of (name_identifier, new_qty)
    if args.item:
        for name, qty_str in args.item:
            try: qty = int(qty_str)
            except ValueError:
                sys.exit(f"--item {name!r}: not an integer: {qty_str!r}")
            if qty < 0:
                sys.exit(f"--item {name!r}: qty {qty} must be >= 0")
            inv_patches.append((name, qty))

    if not res_patches and not parsed_groups and not inv_patches:
        return

    # Apply resource patches first (no byte shifts)
    if res_patches:
        print(f"\nApplying {len(res_patches)} resource patch(es):")
        for r, v in res_patches.items():
            patch_resource(body_ba, r, v)

    # Apply each companion group. We re-enumerate before each one so byte
    # shifts from a prior group's upgrades rewrite stay consistent.
    resolved_targets = []   # for verification: [(companion_name, int_fields, stat_targets), ...]
    for grp in parsed_groups:
        comps = enumerate_companions(bytes(body_ba))
        comp = resolve_companion(comps, grp['identifier'])
        print(f"\nPatching companion #{comp['idx']} {comp['name']!r} ({comp['kind']}):")
        # Scalar int fields first (no byte shift).
        for field, val in grp['int_fields'].items():
            patch_companion_int(body_ba, comp, field, val)
        # Then upgrades-array edits (byte-shifting). Each set_upgrade_for_attr
        # call rewrites the full upgrades blob, so the comp dict's offsets
        # past upgrades_end_off become stale — we re-enumerate at the start
        # of the next group's iteration.
        if grp['stat_targets']:
            if comp.get('upgrades_lp1_off') is None:
                sys.exit(f"--companion {comp['name']!r}: upgrades array could not be "
                         f"located (heuristic failed — possibly non-empty status or "
                         f"skillLevels). Stat patches refused to avoid corrupting save.")
            for stat_key, val in grp['stat_targets'].items():
                set_upgrade_for_attr(body_ba, comp, BASE_STAT_KEYS[stat_key], val)
        resolved_targets.append((comp['name'], grp['int_fields'], grp['stat_targets']))

    # Apply inventory patches. Cross-128 patches are refused (handled inside
    # patch_inventory_item), so no byte shifts — but we re-locate the team
    # inventory before each patch in case prior companion edits shifted
    # earlier bytes. We track (id, expected_qty) for verification since item
    # IDs are stable across edits while indexes and even names may not be
    # unique.
    resolved_items = []   # [(item_id, canonical_name, expected_qty), ...]
    if inv_patches:
        print(f"\nApplying {len(inv_patches)} inventory patch(es):")
        for ident, new_qty in inv_patches:
            inv_now = find_team_inventory(bytes(body_ba))
            if not inv_now:
                sys.exit(f"--item {ident!r}: no player inventory located in "
                         f"this save")
            entry = resolve_inventory_item(inv_now, ident)
            patch_inventory_item(body_ba, entry, new_qty)
            resolved_items.append((entry['id'], entry['name'], new_qty))

    # Determine output path
    out = Path(args.output) if args.output else src.with_name(src.stem + '_patched' + src.suffix)
    new_dat = pack(magic, header, bytes(body_ba), encrypt=encrypted, compress=compressed)
    out.write_bytes(new_dat)
    print(f"\nWrote {out} ({len(new_dat):,} bytes)")

    # Round-trip verify
    _, _, _, rt_body, _, _ = unpack(new_dat)
    print(f"\nVerify (re-decoding the output):")
    all_ok = True
    for r, v in res_patches.items():
        label = RESOURCE_LABEL[r]
        info = find_resource(rt_body, r)
        if info:
            _, _, _, cache_val, _, decoded, enc_form = info
            if enc_form == 'null/c1':
                ok = (cache_val == v)
                detail = f"cache={cache_val} (no XOR copy)"
            else:
                ok = (cache_val == v == decoded)
                detail = f"cache={cache_val}  encoded→{decoded}"
            if not ok: all_ok = False
            print(f"  {label:>12}: {detail}  {'✓' if ok else '✗'}")
    if resolved_targets:
        rt_comps = enumerate_companions(rt_body)
        for name, int_fields, stat_targets in resolved_targets:
            rt = next((c for c in rt_comps if c['name'] == name), None)
            if rt is None:
                print(f"  {name}: NOT FOUND after round-trip ✗"); all_ok = False
                continue
            for field, expected in int_fields.items():
                got = rt[field]
                ok = got == expected
                if not ok: all_ok = False
                print(f"  {name}.{field}: {got}  {'✓' if ok else '✗ (expected '+str(expected)+')'}")
            for stat_key, expected in stat_targets.items():
                label = BASE_STAT_KEYS[stat_key]
                got = sum(int(e['v']) for e in (rt.get('upgrades') or [])
                          if e.get('a') == label)
                ok = got == expected
                if not ok: all_ok = False
                print(f"  {name}.upgrades.{label}: {got:+d}  "
                      f"{'✓' if ok else '✗ (expected '+str(expected)+')'}")
    if resolved_items:
        rt_inv = find_team_inventory(rt_body)
        for item_id, name, expected in resolved_items:
            got = next((e['qty'] for e in rt_inv if e['id'] == item_id), None)
            if got is None:
                print(f"  Item {name} (id=0x{item_id:x}): "
                      f"NOT FOUND after round-trip ✗")
                all_ok = False
                continue
            ok = got == expected
            if not ok: all_ok = False
            print(f"  Item {name} (id=0x{item_id:x}): {got}  "
                  f"{'✓' if ok else '✗ (expected '+str(expected)+')'}")
    if not all_ok:
        sys.exit("round-trip verification FAILED")

if __name__ == '__main__':
    main()
