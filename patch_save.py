#!/usr/bin/env python3
"""Wartales save patcher — decode, edit, re-encode.

With no flags, lists the current save state. Edits available:
  Global   : --gold N / --influence N / ... / --suspicion F / --path-xp PATH N /
             --item NAME QTY / --delay F / --heretic F / --used-stolen F /
             --active 0|1 / --max-reached 0|1
  Companion: --companion NAME_OR_INDEX then any of
             --xp / --aptitude / --level / --rank / --str / --dex / --con / --wil /
             --mov / --crit / --used-aptitude / --used-upgrades /
             --gear-level / --gear-quality / --gear-kind SLOT NAME / --class NAME /
             --profession NAME LEVEL / --trait NAME / --no-trait NAME

Cross-128 edits that would change a varint width (1B↔5B) are refused.
Edits that shift bytes (upgrades array, gear add/remove, class rename)
trigger re-enumeration so subsequent edits land on the right offsets.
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
    `0c 5c 01 <name>` marker in body order, classify each by the strongest
    layout its preceding bytes satisfy, and return the strongest match
    found anywhere (xor5/c5 > xor5/c1 > null/c1). Returning on the first
    marker would mis-pick a spurious null/c1 false-positive when the real
    xor5/c5 entry lives later in the body.

    Returns (enc_off, cache_off, cache_width, cache_val, enc_raw, decoded,
             enc_form). For 'null/c1', enc_raw and decoded are None.
    """
    pat = bytes([0x0c, 0x5c, 0x01, len(name) + 1]) + name.encode()
    best, best_prio = None, -1
    for m in re.finditer(re.escape(pat), body):
        name_idx = m.start()
        # 'xor5/c5' — 5B encoded + 5B cache + 5B id = 15 bytes  (priority 2)
        five_cache_off = name_idx - 10
        five_enc_off   = name_idx - 15
        if (five_enc_off >= 0 and body[five_enc_off] == 0x80
                and body[five_cache_off] == 0x80):
            cache_val = struct.unpack_from('<i', body, five_cache_off + 1)[0]
            enc_raw   = struct.unpack_from('<I', body, five_enc_off + 1)[0]
            return (five_enc_off, five_cache_off, 5, cache_val, enc_raw,
                    decode_resource(enc_raw), 'xor5/c5')
        # 'xor5/c1' — 5B encoded + 1B cache + 5B id = 11 bytes  (priority 1)
        one_cache_off = name_idx - 6
        one_enc_off   = name_idx - 11
        if (best_prio < 1 and one_enc_off >= 0 and body[one_enc_off] == 0x80
                and body[one_cache_off] < 0x80):
            cache_val = body[one_cache_off]
            enc_raw   = struct.unpack_from('<I', body, one_enc_off + 1)[0]
            best = (one_enc_off, one_cache_off, 1, cache_val, enc_raw,
                    decode_resource(enc_raw), 'xor5/c1')
            best_prio = 1
            continue
        # 'null/c1' — null encoded byte + 1B cache + 5B id = 7 bytes (ActionPoint)
        if best_prio < 0:
            null_cache_off = name_idx - 6
            null_enc_off   = name_idx - 7
            if (null_enc_off >= 0 and body[null_enc_off] == 0x00
                    and body[null_cache_off] < 0x80):
                best = (null_enc_off, null_cache_off, 1, body[null_cache_off],
                        None, None, 'null/c1')
                best_prio = 0
    return best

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

# --- hxbit `addInt` varint codec ---
# 0..127 → 1B; otherwise 0x80 prefix + 4B LE i32 = 5B total.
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
# Every st.Unit is serialized as a new hxbit ref: the 2-byte class id
# `91 6a` (st.Unit's on-wire CLID, big-endian), then a 1-byte
# st.StatePersist enum tag, then `[len+1] [name]`. The tag is 2 for the
# active party and 1 (None) for reserve roster members and captured
# prisoners — both are real player units, so we accept either. (Matching
# only tag 2 silently hides every benched/captured unit from the editor.)
UNIT_CLID = b'\x91\x6a'
_UNIT_REF_RE = re.compile(re.escape(UNIT_CLID) + b'[\x01\x02]')

def _decode_unit_name(name_bytes: bytes):
    """Validate a length-prefixed unit name. Accepts any script (Latin,
    Cyrillic, CJK, ...) as long as the bytes are valid UTF-8 with no control
    characters. Returns the decoded str, or None to reject — rejection also
    filters random bytes that follow a coincidental CLID hit."""
    try:
        name = name_bytes.decode('utf-8')
    except UnicodeDecodeError:
        return None
    for ch in name:
        if ord(ch) < 0x20 or 0x7f <= ord(ch) <= 0x9f:   # C0/C1 control chars
            return None
    return name

def enumerate_unit_names(body: bytes):
    """Yield (name_offset, raw_name) for every plausible st.Unit in the body.

    A Unit ref is the `91 6a` CLID + a StatePersist tag (1 or 2), then a
    length-prefixed UTF-8 name (1..30 bytes). The name may be in any
    script; we reject only invalid UTF-8 or control characters, which
    also rules out arbitrary bytes that follow a coincidental CLID hit.
    """
    for m in _UNIT_REF_RE.finditer(body):
        off = m.end()
        if off >= len(body): continue
        plus1 = body[off]
        if plus1 < 2 or plus1 > 31: continue   # 1..30 bytes
        n = plus1 - 1
        name = _decode_unit_name(body[off+1:off+1+n])
        if name is None: continue
        yield off, name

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

# st.Status on-wire CLID = compute_clid("st.Status") = 0xA451 BE.
_STATUS_CLID_BE = b'\xa4\x51'

def _skip_status_array(body, p):
    """PArray<PSerializable<st.Status>>. Each entry: addInt(uid), then either
    (existing ref → nothing) or (new ref → addCLID(0xA451) + persist byte +
    body: unit-ref + kind + count + tempCount + sources-array + cancelCount).
    Returns new offset, or None on bad bytes."""
    r = _read_addInt_safe(body, p)
    if r is None: return None
    n_p1, p = r
    if not (0 <= n_p1 <= 30): return None
    for _ in range(max(0, n_p1 - 1)):
        r = _read_addInt_safe(body, p)
        if r is None: return None
        _uid, q = r
        # New ref iff the next 2 bytes match Status's CLID. Otherwise it's
        # an existing-ref (uid-only).
        if q + 2 <= len(body) and bytes(body[q:q+2]) == _STATUS_CLID_BE:
            p = q + 2
            if p >= len(body): return None
            persist = body[p]
            if persist > 6: return None
            p += 1
            if persist in (5, 6):
                if p >= len(body): return None
                p += 5 if body[p] >= 0x80 else 1
            # unit ref (assume existing — single uid byte; or null = 0x00)
            if p >= len(body): return None
            if body[p] == 0:
                p += 1
            else:
                r = _read_addInt_safe(body, p);
                if r is None: return None
                _u, p2 = r
                # If this is actually a NEW Unit ref it'd be followed by 0x91 0x6a.
                # We don't expect that here, but bail if we see it (too complex).
                if p2 + 2 <= len(body) and body[p2] == 0x91 and body[p2+1] == 0x6a:
                    return None
                p = p2
            # kind (PString)
            try: _, p = read_string(body, p)
            except Exception: return None
            # count, tempCount (PInt)
            r = _read_addInt_safe(body, p);
            if r is None: return None
            _, p = r
            r = _read_addInt_safe(body, p);
            if r is None: return None
            _, p = r
            # sources (PArray<PString>)
            r = _read_addInt_safe(body, p);
            if r is None: return None
            src_p1, p = r
            for _ in range(max(0, src_p1 - 1)):
                try: _, p = read_string(body, p)
                except Exception: return None
            # cancelCount (PInt)
            r = _read_addInt_safe(body, p);
            if r is None: return None
            _, p = r
        else:
            p = q
    return p

def _skip_skill_levels_map(body, p):
    """PMap<PString, PInt>. addInt(n+1), then n × (addString + addInt)."""
    r = _read_addInt_safe(body, p)
    if r is None: return None
    n_p1, p = r
    if not (0 <= n_p1 <= 100): return None
    for _ in range(max(0, n_p1 - 1)):
        try: _, p = read_string(body, p)
        except Exception: return None
        r = _read_addInt_safe(body, p)
        if r is None: return None
        _, p = r
    return p

def _try_parse_upgrades_block(body, off, origin_off):
    """Parse `overrideUnitClass + upgrades + learntSkills + status + skillLevels`
    starting at `off`. Walks status (Status refs) and skillLevels (str→int map)
    rather than requiring them empty. Confirms we land at or before
    originRegion, and that skinData's first byte (a Dynamic tag) is small.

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
    skills_lp1_off = cur
    try: sk_lp1, cur = read_varint(body, cur)
    except Exception: return None
    if not (1 <= sk_lp1 <= 30): return None
    skills = []
    for _ in range(max(0, sk_lp1 - 1)):
        try: s, cur = read_string(body, cur)
        except Exception: return None
        if not _looks_like_skill(s): return None
        skills.append(s)
    skills_end = cur
    # status (PArray<PSerializable<st.Status>>) and skillLevels (PMap<String,Int>)
    cur = _skip_status_array(body, cur)
    if cur is None: return None
    cur = _skip_skill_levels_map(body, cur)
    if cur is None: return None
    # The block must end at or before originRegion (which is past skinData).
    if cur > origin_off: return None
    # First skinData byte is a Dynamic tag — should be a small int.
    if not (0 <= body[cur] <= 15): return None
    return {
        'overrideUnitClass': ouc,
        'upgrades_lp1_off': upgrades_lp1_off,
        'upgrades_end_off': upgrades_end,
        'upgrades': upgrades,
        'skills_lp1_off': skills_lp1_off,
        'skills_end_off': skills_end,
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
        # rank — single byte enum<st.UnitRank> at paUps_end_off.
        # hxbit encodes enums as (constructorIndex + 1), with 0 = null.
        # UnitRank constructors: None=0 → 1, Lieutenant=1 → 2, Captain=2 → 3.
        rank_off = cur
        if rank_off >= len(body): continue
        rank_byte = body[rank_off]
        if rank_byte > 3: continue   # invalid for this enum, retry from a later origin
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
            'rank': rank_byte, 'rank_off': rank_off,
        }
    return None

# Enum<st.UnitRank> mapping. Recovered from hlboot.dat type table.
# hxbit encodes enums as (constructorIndex + 1), with 0 = null.
UNIT_RANK_NAMES = {0: 'null', 1: 'None', 2: 'Lieutenant', 3: 'Captain'}
UNIT_RANK_VALUES = {v.lower(): k for k, v in UNIT_RANK_NAMES.items()}

# --- st.Unit.flags — hxbit.EnumFlags<st.UnitFlag> -----------------------
# Serialized as a single addInt right after the `kind` string (i.e. at
# comp['kind_end_off']). Each bit is set iff the matching UnitFlag enum
# constructor is present; bit index = constructor declaration index,
# recovered from the st.UnitFlag enum in hlboot.dat.
UNIT_FLAG_BITS = {
    'Dead': 0, 'Prisoner': 1, 'SkinSetArmor': 2, 'SkinSetColor': 3,
    'FixedClass': 4, 'WasStocked': 5, 'LockName': 6, 'Accompany': 7,
    'IsReserve': 8, 'ForsakenVillageTroop': 9, '__Unused': 10,
    'WasRenamed': 11, 'AllowInvertClass': 12, 'WasCaptured': 13,
    'SportTeam': 14, 'UseSecondaryWeapon': 15, 'PlayerUnit': 16,
    'HideHelmet': 17, 'HideBackpack': 18, 'Recruitable': 19,
    'SpecialUnit': 20, 'AssignedToContextualTool': 21, 'CampReserve': 22,
    'IsPatroller': 23,
}
_FLAG_PRISONER = 1 << UNIT_FLAG_BITS['Prisoner']        # 0x000002

def unit_flag_names(value):
    """Names of every UnitFlag bit set in `value`, in bit order."""
    return [n for n, b in sorted(UNIT_FLAG_BITS.items(), key=lambda kv: kv[1])
            if value & (1 << b)]

# Player-recruitable classes — every `kind` you can find on a companion you
# hire at the inn / recruit via events, grouped by weapon archetype. The
# FIRST entry of each group is the base (unspecialised) class, the rest its
# specialisations. Enemy-only catalog entries (Rioter, Legion, Inquisition,
# Bandit, Sailor, Viking, etc.) are intentionally excluded. Verified against
# in-game saves (companions observed at level 1, then through specialisation).
STARTER_CLASSES = {
    'Sword (1H)':  ['Swordman', 'Fighter', 'Protector', 'Swordmaster', 'Duellist'],
    'Bow':         ['Bowman', 'BeastMaster', 'Hunter', 'Skirmisher'],
    'Dagger':      ['Rogue', 'Cutthroat', 'Strategist', 'Poisoner', 'Assassin'],
    'Polearm':     ['Spearman', 'Harpooner', 'Herald', 'Pikeman', 'Halberdier'],
    'Axe (2H)':    ['Axeman', 'Berserker', 'Executioner', 'Sentinel', 'Barbarian'],
    'Mace':        ['Brute', 'Vanguard', 'Smasher', 'Destroyer', 'Brawler'],
    'Fist':        ['Pugilist', 'Wrestler', 'Bruiser', 'Slayer', 'Bully'],
    'Crossbow':    ['Arbalist', 'ArbalistSpe01', 'ArbalistSpe02', 'ArbalistSpe03', 'ArbalistSpe04'],
    'Thaumaturge': ['Thaumaturge', 'ThaumaturgeSpe01', 'ThaumaturgeSpe02', 'ThaumaturgeSpe03', 'ThaumaturgeSpe04'],
}
_STARTER_CLASS_IDS = [k for v in STARTER_CLASSES.values() for k in v]

# Any class `kind` (spec or base) → the base `kind` of its weapon group: the
# first entry of each STARTER_CLASSES group. A base class maps to itself; an
# unknown `kind` is absent (revert skipped). reset_companion_build uses this
# to mirror the in-game Brotherhood respec (class → base).
_BASE_CLASS = {}
for _ids in STARTER_CLASSES.values():
    for _k in _ids:
        _BASE_CLASS[_k] = _ids[0]

def rewrite_class(body: bytearray, comp: dict, new_class: str) -> int:
    """Replace `kind` (the companion's class). Byte-shifts everything after
    if the new name's encoded length differs from the old. Returns the
    byte delta."""
    start = comp['kind_off']
    end   = comp['kind_end_off']
    new_blob = encode_string(new_class)
    delta = len(new_blob) - (end - start)
    body[start:end] = new_blob
    print(f"  {comp['name']:>10}.class  : {comp['kind']!r:>14}  →  "
          f"{new_class!r}  (delta {delta:+d}B)")
    comp['kind'] = new_class
    comp['kind_end_off'] = start + len(new_blob)
    return delta

def patch_companion_rank(body: bytearray, comp: dict, new_rank: int) -> bool:
    """Set the companion's rank byte. No byte-shift: rank is a single u8."""
    if not (0 <= new_rank <= 3):
        sys.exit(f"--rank: value must be 0..3 (got {new_rank})")
    cur = comp['rank']
    body[comp['rank_off']] = new_rank
    print(f"  {comp['name']:>10}.rank   : {UNIT_RANK_NAMES.get(cur,cur):>10}  →  "
          f"{UNIT_RANK_NAMES.get(new_rank, new_rank)}")
    return True

def enumerate_companions(body: bytes):
    """One dict per st.Unit in body order. Captures the post-skinData block
    (level/ap/xp/rank/paUps) plus the editable pre-skinData `kind` string
    and best-effort `upgrades`/`learntSkills`."""
    out = []
    for name_off, name in enumerate_unit_names(body):
        block = find_companion_block(body, name_off)
        if block is None:
            continue
        block['name'] = name
        # name → woman (1B) → kind (PString) sit at known offsets.
        after_name = name_off + 1 + (body[name_off] - 1)
        woman = body[after_name]
        kind_off = after_name + 1
        kind, kind_end = read_string(body, kind_off)
        block['kind'] = kind or ''
        block['kind_off'] = kind_off
        block['kind_end_off'] = kind_end
        block['woman'] = bool(woman)
        # flags — EnumFlags<st.UnitFlag> addInt sits right after `kind`.
        try:
            fval, fnext = read_varint(body, kind_end)
            block['flags'] = fval
            block['flags_off'] = kind_end
            block['flags_width'] = fnext - kind_end
            block['is_prisoner'] = bool(fval & _FLAG_PRISONER)
        except Exception:
            block['flags'] = None
            block['flags_off'] = None
            block['flags_width'] = None
            block['is_prisoner'] = False
        ups = find_unit_upgrades(body, name_off, block['origin_off'])
        block['upgrades_lp1_off'] = ups['upgrades_lp1_off'] if ups else None
        block['upgrades_end_off'] = ups['upgrades_end_off'] if ups else None
        block['upgrades']         = ups['upgrades']         if ups else None
        block['skills_lp1_off']   = ups['skills_lp1_off']   if ups else None
        block['skills_end_off']   = ups['skills_end_off']   if ups else None
        block['learntSkills']     = ups['learntSkills']     if ups else None
        out.append(block)
    for i, c in enumerate(out, start=1):
        c['idx'] = i
    # personality (second pass — find_companion_personality needs every
    # companion's CLID offset to bound its search window).
    clids = sorted(c['name_off'] - 3 for c in out)
    for c in out:
        pinfo = find_companion_personality(body, c, clids)
        c['personality'] = pinfo['value'] if pinfo else None
        c['personality_off'] = pinfo['off'] if pinfo else None
    return out

# --- prisoner / companion flag toggle -----------------------------------
def set_unit_flags(body: bytearray, comp: dict, new_flags: int) -> int:
    """Rewrite a unit's `flags` bitmask (hxbit.EnumFlags<st.UnitFlag>).

    Splices the `flags` addInt — width may change (a small bitmask is a
    1-byte int; anything ≥ 0x80 forces the 5-byte form) — and returns the
    byte delta. Callers must re-enumerate afterwards.
    """
    if comp.get('flags_off') is None:
        sys.exit(f"{comp['name']!r}: flags field not located; cannot edit flags")
    cur, off, width = comp['flags'], comp['flags_off'], comp['flags_width']
    new_flags &= 0xFFFFFF
    blob = encode_varint(new_flags)
    body[off:off+width] = blob
    added   = [n for n in unit_flag_names(new_flags & ~cur)]
    removed = [n for n in unit_flag_names(cur & ~new_flags)]
    chg = (('+' + ','.join(added)) if added else '') \
        + (('  -' + ','.join(removed)) if removed else '')
    print(f"  {comp['name']:>12}.flags : 0x{cur:06x} → 0x{new_flags:06x}  "
          f"({chg.strip() or 'no change'})")
    return len(blob) - width

def set_unit_prisoner(body: bytearray, comp: dict, make_prisoner: bool) -> int:
    """Convenience wrapper: set/clear ONLY the Prisoner flag.

    A captured prisoner is an st.Unit with the Prisoner flag set — every
    other flag (PlayerUnit included) is shared with normal companions and
    left untouched. Verified against a real in-game prisoner recruit
    (save030 prisoner 0x011002 → save031 companion 0x011200: only the
    Prisoner bit cleared). Note combat-captured prisoners may additionally
    carry WasCaptured / Recruitable — use set_unit_flags to edit those.
    """
    cur = comp['flags']
    new = (cur | _FLAG_PRISONER) if make_prisoner else (cur & ~_FLAG_PRISONER)
    return set_unit_flags(body, comp, new)

# --- allUnits roster removal --------------------------------------------
def _unit_uid_start(body, clid_off):
    """Offset where a Unit element's uid addInt begins. The uid is the 1- or
    5-byte addInt right before the 2-byte st.Unit CLID."""
    if clid_off >= 5 and body[clid_off - 5] == 0x80:
        return clid_off - 5
    return clid_off - 1

def find_allunits_array(body, comps=None):
    """Locate ent.BasePlayer.allUnits — the contiguous PArray<st.Unit> that
    holds the party (companions AND captured prisoners share it).

    Returns {'count', 'total_units', 'len_off', 'len_width', 'members'} or
    None. `members` are the comps in the array, in body order; `count` is
    the array's declared element count and `total_units` is how many st.Unit
    objects exist in the whole body (more than `count` ⇒ relationship-trait
    embedded units are present).
    """
    if comps is None:
        comps = enumerate_companions(body)
    if not comps:
        return None
    ordered = sorted(comps, key=lambda c: c['name_off'])
    first_clid = ordered[0]['name_off'] - 3
    uid0 = _unit_uid_start(body, first_clid)
    if uid0 < 1:
        return None
    # length prefix: addInt(count+1) immediately before the first element.
    # For any real party (< 128 units) this is a single byte.
    len_off = uid0 - 1
    try:
        lp1, after = read_varint(body, len_off)
    except Exception:
        return None
    count = lp1 - 1
    if after != uid0 or not (1 <= count <= len(ordered)):
        return None
    return {'count': count, 'total_units': len(ordered),
            'len_off': len_off, 'len_width': uid0 - len_off,
            'members': ordered[:count]}

def _has_embedded_units(body) -> bool:
    """True if any companion carries a Relationship trait whose target inlines
    a full Unit body. When that happens a unit's Unit-CLID marker sits *inside*
    another unit's body, so the consecutive-marker boundary logic that
    remove_unit relies on is no longer valid."""
    for c in enumerate_companions(body):
        slots = find_companion_equipment(body, c)
        post = find_companion_post_equipment(body, c, slots) if slots else None
        if post is None or post.get('partial'):
            return True
        if any(t.get('has_embedded_unit') for t in post.get('traits', [])):
            return True
    return False

def remove_unit(body: bytearray, comp: dict) -> int:
    """Remove a unit from the allUnits roster: splice its bytes out and
    decrement the array length prefix. Returns the (negative) byte delta.

    Elements are laid back-to-back, so a non-last unit ends exactly where
    the next unit's uid begins — an exact, safe boundary. The LAST element's
    end can't yet be determined (the trailing Unit fields aren't parsed), so
    removing it is refused rather than risk corrupting the save.

    Refused entirely when the save has relationship traits that inline
    another unit's body: a Unit-CLID marker then sits *inside* another unit,
    so the consecutive-marker boundary logic would splice the wrong range.
    """
    arr = find_allunits_array(body)
    if arr is None:
        sys.exit("--remove-companion: could not locate the allUnits roster")
    if arr['total_units'] != arr['count'] or _has_embedded_units(body):
        sys.exit("--remove-companion: this save has relationship traits that "
                 "inline another unit's body — roster boundaries are "
                 "ambiguous, so removal is unsafe here and is refused. "
                 "(Removal works in saves without inter-companion "
                 "relationships.)")
    members = arr['members']
    idx = next((i for i, m in enumerate(members)
                if m['name_off'] == comp['name_off']), None)
    if idx is None:
        sys.exit(f"--remove-companion {comp['name']!r}: not part of the allUnits "
                 f"roster")
    if arr['count'] <= 1:
        sys.exit("--remove-companion: refusing to remove the only roster unit")
    if idx == arr['count'] - 1:
        sys.exit(f"--remove-companion {comp['name']!r}: this is the LAST unit in "
                 f"the roster and its exact byte-extent can't be determined "
                 f"safely. Remove a non-last unit instead.")
    clid = comp['name_off'] - 3
    start = _unit_uid_start(body, clid)
    next_clid = members[idx + 1]['name_off'] - 3
    end = _unit_uid_start(body, next_clid)
    # decrement the length prefix in place (count < 128 ⇒ width unchanged).
    body[arr['len_off']:arr['len_off'] + arr['len_width']] = encode_varint(arr['count'])
    del body[start:end]
    removed = end - start
    print(f"  removed {comp['name']!r} ({comp['kind']}) — {removed} bytes, "
          f"roster {arr['count']} → {arr['count'] - 1} units")
    print("  ! the unit's uid may still be referenced elsewhere (UI ordering, "
          "relationship traits) — test the save in-game.")
    return -removed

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

def reset_companion_build(body: bytearray, comp: dict) -> int:
    """Emulate the in-game respecialization button: refund spent aptitude
    back into the unspent pool, zero the spent counters, and wipe the
    `upgrades` + `learntSkills` arrays. Class and equipment are untouched.

    Order of writes is chosen so each in-place edit lands on still-valid
    offsets: refund + counter-zero happen BEFORE the upgrades-section
    splice (which would shift `aptitudePoints_off` / `usedAp_off` /
    `usedUpg_off` otherwise).

    Refund is skipped — with a warning — if the new aptitudePoints value
    would cross the 1B↔5B varint boundary (write would shift bytes).
    Returns the byte delta from the array splice.
    """
    if comp.get('upgrades_lp1_off') is None or comp.get('skills_lp1_off') is None:
        sys.exit(f"--reset-build {comp['name']!r}: upgrades/learntSkills not "
                 f"located (heuristic failed). Refusing.")
    refund_total = comp['usedAp'] + comp['usedUpg']
    new_ap = comp['ap'] + refund_total
    if refund_total and varint_width(new_ap) != varint_width(comp['ap']):
        print(f"  {comp['name']:>10}.refund : SKIPPED  ({comp['ap']} + "
              f"{refund_total} = {new_ap} would change varint width). "
              f"Use --aptitude {new_ap} to set manually.")
    elif refund_total:
        body[comp['ap_off']:comp['ap_off'] + varint_width(comp['ap'])] = encode_varint(new_ap)
        print(f"  {comp['name']:>10}.refund : aptitude {comp['ap']} + {refund_total} → {new_ap}")
    if varint_width(comp['usedAp']) == 1:
        body[comp['usedAp_off']] = 0
    if varint_width(comp['usedUpg']) == 1:
        body[comp['usedUpg_off']] = 0
    start = comp['upgrades_lp1_off']
    end   = comp['skills_end_off']
    old_bytes = end - start
    n_up = len(comp['upgrades'] or [])
    n_sk = len(comp['learntSkills'] or [])
    body[start:end] = b'\x01\x01'                       # both arrays now empty
    delta = 2 - old_bytes
    print(f"  {comp['name']:>10}.reset  : upgrades ×{n_up} → 0, "
          f"learntSkills ×{n_sk} → 0  (delta {delta:+d}B)")
    return delta

def clear_companion_equipment(body: bytearray, comp: dict) -> int:
    """Replace every NEW-ref equipment slot with a single null byte (0x00),
    unequipping every wielded item. Existing-ref and already-null slots are
    untouched. Iterates slots in REVERSE so byte shifts from later splices
    don't invalidate earlier slot positions in this pass. Returns total
    byte delta.

    Items that were ONLY referenced from this unit's equipment slots are
    fully removed from the save. Items also referenced elsewhere (rare for
    personal gear) would have those refs dangle — game might handle this
    gracefully or not. Combine cautiously with --class changes.
    """
    slots = find_companion_equipment(bytes(body), comp)
    if not slots: return 0
    # Compute slot_start for each slot (start of this slot's first byte).
    p = comp['rank_off'] + 1
    spans = []
    for s in slots:
        if s is None: break
        spans.append((p, s['next_off'], s))
        p = s['next_off']
    total_delta = 0
    cleared = []
    for start, end, s in reversed(spans):
        if s['kind'] != 'new': continue
        body[start:end] = b'\x00'
        total_delta += 1 - (end - start)
        cleared.append(f"{s['slot']}({s['item_kind']})")
    if cleared:
        print(f"  {comp['name']:>10}.unequip: cleared {len(cleared)} slot(s) "
              f"({', '.join(reversed(cleared))})  (delta {total_delta:+d}B)")
    return total_delta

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

# --- per-companion equipment (weapon/armor/helmet/trinkets) ---
# Following Unit.doSerialize, after the rank byte come 9 PSerializable
# refs in this fixed order:
#   weapon, secondaryWeapon, left, armor, helmet,
#   trinket0, trinket1, trinket2, trinket3
# Each ref is encoded as:
#   null:        addByte(0)                   — 1B
#   existing:    addInt(s.__uid)              — 1B (uid<128) or 5B
#   new ref:     addInt(s.__uid)              — 1B/5B
#                + addCLID(CLIDS[clid])       — 2B BE (Item subclasses
#                                                always have CLIDS != 0)
#                + persist byte (1B, typically 1 = None for items)
#                + class-specific body (kind, level, quality, ...)
#
# We tell "new" from "existing" by peeking the two bytes after the uid:
# if they match a known Item-subclass on-wire CLID, it's a new ref and
# we descend; otherwise the uid was an existing ref.

ITEM_CLIDS_BE = {
    # on-wire CLID (BE) → human label for the Item subclass
    b'\x0c\x5c': 'Item',           # st.Item (base — uncommon as instance)
    b'\x7e\xf7': 'Armor',          # st.item.Armor
    b'\x3e\x79': 'Helmet',         # st.item.Helmet
    b'\x0d\xb7': 'Tool',           # st.item.Tool
    b'\x33\xc1': 'BrewBarrel',     # st.item.BrewBarrel
    b'\x1f\x7c': 'Weapon',         # st.item.Weapon
    b'\xd9\xcc': 'Consumable',     # st.item.Consumable
}

# Per-subclass list of fields that follow `persist, kind, flags` in the
# body. We need the offsets of `level`/`quality` to expose them as
# in-place edits, so we record where to find them per subclass.
_ITEM_BODY_LAYOUT = {
    # subclass → list of (field_name, kind), where kind is one of:
    #   'addInt' — varint (1 or 5 bytes)
    #   'addString' — varint len+1 + utf-8
    #   'addArrayString' — empty array (just `01`) or full read (we only
    #                       support empty here)
    #   'addArrayItem' — array of Item refs (we walk recursively)
    #   'addArrayPObj_oils' — Weapon.oils array (skip without parsing)
    #   'addArrayPObj_barrels' — BrewBarrel.barrels (skip)
    #   'ref' — PSerializable ref (Tool/BrewBarrel inventory, etc.)
    # 'level' and 'quality' fields are captured so the patcher can edit
    # them; everything else is just walked-past.
    'Armor':      [('quality','addInt'), ('level','addInt'), ('damages','addInt'),
                    ('slots','addArrayItem'),
                    ('color','addInt'), ('colorBottom','addInt')],
    'Helmet':     [('quality','addInt'), ('level','addInt'), ('damages','addInt'),
                    ('slots','addArrayItem'),
                    ('color','addInt'), ('colorBottom','addInt'),
                    ('sealSrc','addString')],
    'Weapon':     [('quality','addInt'), ('level','addInt'),
                    ('oils','addArrayPObj_oils')],
    'Consumable': [('usage','addInt')],
    'Tool':       [('inventory','ref'), ('selectedUnits','addArrayString'),
                    ('specialCounter','addInt')],
    'BrewBarrel': [('inventory','ref'), ('selectedUnits','addArrayString'),
                    ('specialCounter','addInt'),
                    ('barrels','addArrayPObj_barrels')],
    'Item':       [],
}

EQUIPMENT_SLOT_NAMES = [
    'weapon', 'secondaryWeapon', 'left',
    'armor', 'helmet',
    'trinket0', 'trinket1', 'trinket2', 'trinket3',
]

def _read_addInt_safe(body, off):
    """Like read_varint but returns None on bad encoding (instead of raising)."""
    try: return read_varint(body, off)
    except Exception: return None

def _parse_item_ref(body, off):
    """Parse a single PSerializable<Item> ref starting at `off`.

    Returns a dict describing the slot, advancing past the consumed bytes
    via the returned `next_off`. Three shapes:
      null            → {'kind':'null', 'next_off': off+1}
      existing-ref    → {'kind':'existing', 'uid':N, 'next_off': p}
      new ref         → {'kind':'new', 'uid':N, 'subclass':<name>,
                          'item_kind':<string>, 'level':<int|None>,
                          'quality':<int|None>, 'level_off':<int|None>,
                          'quality_off':<int|None>, 'next_off': p}

    On parse failure inside a new ref's body, returns None — the caller
    treats that as "stop iterating slots for this companion".
    """
    if off >= len(body): return None
    # Null slot
    if body[off] == 0x00:
        return {'kind': 'null', 'next_off': off + 1}
    # Read uid
    r = _read_addInt_safe(body, off)
    if r is None: return None
    uid, p = r
    # Peek next 2 bytes — match an Item subclass CLID?
    if p + 2 > len(body): return None
    clid_be = bytes(body[p:p+2])
    if clid_be not in ITEM_CLIDS_BE:
        # Existing ref (no CLID, no body)
        return {'kind': 'existing', 'uid': uid, 'next_off': p}
    subclass = ITEM_CLIDS_BE[clid_be]
    p += 2
    # persist byte (1B). Items always have persist=1 (None) in observed
    # saves; we accept 0..6 to be safe and don't follow Mode/Owner refs.
    if p >= len(body): return None
    persist = body[p]; p += 1
    if persist > 6: return None
    if persist in (5, 6):
        # Owner/Mode follow-up ref — single uid byte (existing)
        if p >= len(body): return None
        if body[p] >= 0x80:
            if p + 5 > len(body): return None
            p += 5
        else:
            p += 1
    # kind: PString
    kind_off = p
    try: item_kind, p = read_string(body, p)
    except Exception: return None
    if item_kind is None or len(item_kind) > 40: return None
    if not all(0x20 <= ord(c) < 0x7f for c in item_kind): return None
    kind_end_off = p
    # flags: PFlags(enum) → addInt(bits+1) — but we don't need the value
    r = _read_addInt_safe(body, p)
    if r is None: return None
    _, p = r
    # Subclass-specific fields. We only need to advance the offset
    # correctly; level/quality offsets are captured as we go.
    info = {'kind': 'new', 'uid': uid, 'subclass': subclass,
            'item_kind': item_kind, 'level': None, 'quality': None,
            'level_off': None, 'quality_off': None,
            'kind_off': kind_off, 'kind_end_off': kind_end_off}
    for fname, ftype in _ITEM_BODY_LAYOUT.get(subclass, []):
        if ftype == 'addInt':
            field_off = p
            r = _read_addInt_safe(body, p)
            if r is None: return None
            val, p = r
            if fname == 'level':
                info['level'] = val; info['level_off'] = field_off
            elif fname == 'quality':
                info['quality'] = val; info['quality_off'] = field_off
        elif ftype == 'addString':
            try: _, p = read_string(body, p)
            except Exception: return None
        elif ftype == 'addArrayString':
            r = _read_addInt_safe(body, p)
            if r is None: return None
            arr_p1, p = r
            for _ in range(max(0, arr_p1 - 1)):
                try: _, p = read_string(body, p)
                except Exception: return None
        elif ftype == 'addArrayItem':
            r = _read_addInt_safe(body, p)
            if r is None: return None
            arr_p1, p = r
            for _ in range(max(0, arr_p1 - 1)):
                sub = _parse_item_ref(body, p)
                if sub is None: return None
                p = sub['next_off']
        elif ftype == 'addArrayPObj_oils':
            # array of {duration:Enum, id:String}: enum is 1 byte, id
            # is addString. Only the id is bit-controlled, so bits=1
            # means present.
            r = _read_addInt_safe(body, p)
            if r is None: return None
            arr_p1, p = r
            for _ in range(max(0, arr_p1 - 1)):
                rr = _read_addInt_safe(body, p)
                if rr is None: return None
                bm_p1, p = rr; bm = bm_p1 - 1
                if p >= len(body): return None
                p += 1   # OilDuration enum (1B)
                if bm & 1:
                    try: _, p = read_string(body, p)
                    except Exception: return None
        elif ftype == 'addArrayPObj_barrels':
            # array of {alcohol:String, isProd:Bool, qty:Int}
            r = _read_addInt_safe(body, p)
            if r is None: return None
            arr_p1, p = r
            for _ in range(max(0, arr_p1 - 1)):
                rr = _read_addInt_safe(body, p)
                if rr is None: return None
                _, p = rr            # bits+1
                try: _, p = read_string(body, p)         # alcohol (nullable)
                except Exception: return None
                if p >= len(body): return None
                p += 1                                    # isProd (PBool)
                r = _read_addInt_safe(body, p)            # qty (PInt)
                if r is None: return None
                _, p = r
        elif ftype == 'ref':
            # Nested Item ref (e.g. Tool.inventory is a Serializable<Inventory>).
            # We don't fully walk Inventory here — assume null (0x00).
            # If non-null, parsing will misalign and the caller bails.
            if p >= len(body): return None
            if body[p] == 0:
                p += 1
            else:
                return None
        else:
            return None
    info['next_off'] = p
    return info

# st.UnitTrait wire-CLID = 65397 = 0xFF75 BE. Used by Unit.traits (array),
# Unit.job (single ref), and Unit.crewJob (single ref). Body schema:
#   persist (PEnum)  kind (PString)  level (PInt)  xp (PInt)
#   hidden (PNull(PBool))  target (PSerializable<Unit>)
UNIT_TRAIT_CLID_BE = b'\xff\x75'

def _parse_trait_ref(body, off):
    """Parse a single UnitTrait ref. Same envelope as _parse_item_ref:
    null / existing-ref / new-with-body.

    For 'new' refs we capture `kind`, `level`, `xp` (and their offsets so
    they can be patched in place) and the `target` ref (assumed to be
    an existing Unit ref — its body isn't followed).
    """
    if off >= len(body): return None
    if body[off] == 0x00:
        return {'kind': 'null', 'next_off': off + 1}
    r = _read_addInt_safe(body, off)
    if r is None: return None
    uid, p = r
    if p + 2 > len(body): return None
    if bytes(body[p:p+2]) != UNIT_TRAIT_CLID_BE:
        return {'kind': 'existing', 'uid': uid, 'next_off': p}
    p += 2
    if p >= len(body): return None
    persist = body[p]; p += 1
    if persist > 6: return None
    if persist in (5, 6):
        if p >= len(body): return None
        if body[p] >= 0x80:
            if p + 5 > len(body): return None
            p += 5
        else:
            p += 1
    try: trait_kind, p = read_string(body, p)
    except Exception: return None
    if trait_kind is None or len(trait_kind) > 40: return None
    if not all(0x20 <= ord(c) < 0x7f for c in trait_kind): return None
    level_off = p
    r = _read_addInt_safe(body, p)
    if r is None: return None
    level, p = r
    if not (-1 <= level <= 100): return None
    xp_off = p
    r = _read_addInt_safe(body, p)
    if r is None: return None
    xp, p = r
    if not (0 <= xp <= 10_000_000): return None
    # hidden: PNull(PBool) — 1 byte (0 = null, 1 = present) [+ 1 byte if present]
    if p >= len(body): return None
    h = body[p]; p += 1
    if h not in (0, 1): return None
    if h == 1:
        if p >= len(body): return None
        if body[p] not in (0, 1): return None
        p += 1
    # target: PSerializable<st.Unit> — null, existing uid-only, or a NEW
    # Unit. Relationship traits inline the other companion's full Unit body;
    # _skip_new_unit walks past it. If the boundary can't be pinned, return
    # None so the caller falls back to a partial-parse.
    if p >= len(body): return None
    has_embedded_unit = False
    if body[p] == 0x00:
        p += 1                              # null target
    else:
        r = _read_addInt_safe(body, p)
        if r is None: return None
        tgt_uid, p2 = r
        if p2 + 2 <= len(body) and bytes(body[p2:p2+2]) == b'\x91\x6a':
            after = _skip_new_unit(body, p2)
            if after is None: return None
            p = after
            has_embedded_unit = True
        else:
            p = p2
    return {'kind': 'new', 'uid': uid, 'trait_kind': trait_kind,
            'level': level, 'level_off': level_off,
            'xp': xp, 'xp_off': xp_off, 'next_off': p,
            'has_embedded_unit': has_embedded_unit}

# A Unit body ends with a "counter block": a 4-byte float timer, then 9
# zero bytes, then a 1-byte entry count, then the counter entries. The
# header is distinctive enough to locate.
def _looks_like_counter_header(body, p):
    if p + 15 > len(body): return False
    if (body[p] | body[p+1] | body[p+2] | body[p+3]) == 0: return False
    if any(body[p+k] != 0 for k in range(4, 13)): return False
    count = body[p+13]
    return 1 <= count <= 0x3f

# Given the offset just past an embedded Unit's counter-block header (`lo`)
# and the offset of the parent's NEXT counter-block header (`L`), find the
# byte where the parent Unit's job/jobsLevel/crewJob resumes — i.e. where
# the embedded Unit's bytes end. Returns the smallest such offset or None.
def _anchored_unit_end(body, lo, L):
    lo = max(lo, L - 1024)
    for j in range(lo, L - 1):
        job = _parse_trait_ref(body, j)
        if job is None: continue
        p = job['next_off']
        rvc = _read_addInt_safe(body, p)
        if rvc is None: continue
        jl_p1, p = rvc
        if not (0 <= jl_p1 <= 50): continue
        ok = True
        for _ in range(max(0, jl_p1 - 1)):
            try: k, p = read_string(body, p)
            except Exception: ok = False; break
            if k is None or not (2 <= len(k) <= 40): ok = False; break
            if not all(0x20 <= ord(c) < 0x7f for c in k): ok = False; break
            vv = _read_addInt_safe(body, p)
            if vv is None: ok = False; break
            if not (0 <= vv[0] <= 200): ok = False; break
            p = vv[1]
        if not ok: continue
        crew = _parse_trait_ref(body, p)
        if crew is not None and crew['next_off'] == L:
            return j
    return None

_UNIT_RECURSION_LIMIT = 4
_unit_recursion_depth = 0

def _skip_new_unit(body, clid_off):
    """Walk past an embedded NEW Unit (the target of a Relationship trait).
    `clid_off` points at the 0x91 0x6a Unit-CLID. Returns the offset where
    the parent structure resumes, or None if the boundary can't be pinned.
    """
    global _unit_recursion_depth
    if _unit_recursion_depth >= _UNIT_RECURSION_LIMIT: return None
    _unit_recursion_depth += 1
    try:
        p = clid_off + 2
        if p >= len(body): return None
        persist = body[p]; p += 1
        if persist > 6: return None
        if persist in (5, 6):
            if p >= len(body): return None
            p += 5 if body[p] >= 0x80 else 1
        block = find_companion_block(body, p)
        if block is None: return None
        slots = find_companion_equipment(body, block)
        if len(slots) != 9 or slots[-1] is None: return None
        post = find_companion_post_equipment(body, block, slots)
        if post is None or post.get('partial'): return None
        C = post['crewJob']['next_off']            # embedded Unit's counters
        if not _looks_like_counter_header(body, C): return None
        limit = min(len(body) - 15, C + 200000)
        scan = C + 14
        while scan < limit:
            if _looks_like_counter_header(body, scan):
                j = _anchored_unit_end(body, C + 14, scan)
                if j is not None: return j
            scan += 1
        return None
    finally:
        _unit_recursion_depth -= 1

def find_max_observed_uid(body):
    """Scan body for occurrences of every CLID we know about and return
    the largest preceding uid we see. Used to pick a safe uid when
    appending a new ref (we just go max+1).

    A handful of false positives is fine — the CLID byte patterns
    occasionally appear inside random data, and the "uid" we extract
    there is just whatever byte was before. As long as we pick STRICTLY
    GREATER than every legitimate uid, the result is collision-free.
    """
    known_clids = list(ITEM_CLIDS_BE) + [
        UNIT_TRAIT_CLID_BE,
        b'\x91\x6a',           # st.Unit
        b'\x35\xfd',           # ent.Player
        b'\x7f\x80',           # st.player.Wanted
        b'\x35\xa3',           # st.player.Progress
    ]
    pat = b'(' + b'|'.join(re.escape(c) for c in known_clids) + b')'
    max_uid = 0
    for m in re.finditer(pat, body):
        o = m.start()
        if o < 1: continue
        # 5-byte addInt has shape `0x80 <4B LE i32>` ending at o-1. Test
        # for the 0x80 marker FIRST so we don't mis-interpret the trailing
        # i32 byte as a 1-byte uid.
        if o >= 5 and body[o - 5] == 0x80:
            uid = struct.unpack_from('<i', body, o - 4)[0]
        elif body[o - 1] < 0x80:
            uid = body[o - 1]
        else:
            continue
        if uid > max_uid: max_uid = uid
    return max_uid

def encode_trait_ref(uid, kind):
    """Build the byte sequence for a freshly-added UnitTrait ref.

    Layout (per addKnownRef + UnitTrait.doSerialize):
      addInt(uid)            1B (uid < 128) or 5B
      addCLID(0xFF75)        2B
      addByte(1)             persist = None     1B
      addString(kind)        addInt(len+1) + UTF-8
      addInt(0)              level = 0          1B
      addInt(0)              xp = 0             1B
      addByte(0)             hidden PNull = null 1B
      addByte(0)             target = null ref   1B
    """
    out = encode_varint(uid)
    out += UNIT_TRAIT_CLID_BE
    out += b'\x01'                              # persist = None (StatePersist tag 1)
    out += encode_string(kind)
    out += b'\x00\x00'                          # level=0, xp=0
    out += b'\x00\x00'                          # hidden=null, target=null
    return out

def find_companion_equipment(body, comp):
    """Parse the 9 equipment slots starting at `comp['rank_off'] + 1`.

    Returns a list of 9 slot dicts (or None for slots that didn't parse)
    aligned with `EQUIPMENT_SLOT_NAMES`. The whole list is None if the
    very first slot fails to parse (likely heuristic mismatch).
    """
    p = comp['rank_off'] + 1
    slots = []
    for sname in EQUIPMENT_SLOT_NAMES:
        info = _parse_item_ref(body, p)
        if info is None:
            slots.append(None)
            return slots if slots else None
        info['slot'] = sname
        slots.append(info)
        p = info['next_off']
    return slots

def find_companion_post_equipment(body, comp, slots):
    """Walk past the 9 equipment slots and parse the following Unit fields:
       baseSalary (PInt)  dueSalary (PInt)
       traits (PArray<UnitTrait>)  job (PSerializable<UnitTrait>)
       jobsLevel (PMap<String, PInt>)  crewJob (PSerializable<UnitTrait>)

    Returns a dict on success. If a trait body becomes unparseable
    mid-array (typically a Relationship trait whose target inlines a
    full NEW Unit body, e.g. companion-pair affinity), returns a
    `partial=True` dict with the traits parsed so far + empty job /
    jobsLevel / crewJob and a dummy end_off so the listing can still
    show what we have. Byte-shifting edits (trait add/remove,
    jobsLevel/job/crewJob) refuse to operate on partial blocks since
    the offsets they need are unknown. Trait-level edits via
    `level_off` on the successfully-parsed traits remain safe.
    """
    if not slots or slots[-1] is None: return None
    p = slots[-1]['next_off']
    # baseSalary / dueSalary
    baseSalary_off = p
    r = _read_addInt_safe(body, p)
    if r is None: return None
    baseSalary, p = r
    if not (0 <= baseSalary <= 100_000): return None
    dueSalary_off = p
    r = _read_addInt_safe(body, p)
    if r is None: return None
    dueSalary, p = r
    if not (0 <= dueSalary <= 100_000): return None
    # traits array
    traits_lp1_off = p
    r = _read_addInt_safe(body, p)
    if r is None: return None
    traits_p1, p = r
    if not (0 <= traits_p1 <= 30): return None
    traits = []
    def _partial():
        dummy = {'kind': 'null', 'next_off': p}
        return {
            'partial': True,
            'baseSalary': baseSalary, 'baseSalary_off': baseSalary_off,
            'dueSalary': dueSalary, 'dueSalary_off': dueSalary_off,
            'traits': traits, 'traits_lp1_off': traits_lp1_off,
            'traits_end_off': p,
            'job': dummy, 'jobsLevel': [],
            'jobsLevel_lp1_off': p, 'jobsLevel_end_off': p,
            'crewJob': dummy, 'end_off': p,
        }
    for _ in range(max(0, traits_p1 - 1)):
        t = _parse_trait_ref(body, p)
        if t is None: return _partial()
        t['start_off'] = p
        traits.append(t)
        p = t['next_off']
    traits_end_off = p
    # job (single UnitTrait ref)
    job = _parse_trait_ref(body, p)
    if job is None: return None
    p = job['next_off']
    # jobsLevel: PMap<String, PInt>. addInt(len+1) + per-entry (addString, addInt).
    jobsLevel_lp1_off = p
    r = _read_addInt_safe(body, p)
    if r is None: return None
    jl_p1, p = r
    if not (0 <= jl_p1 <= 50): return None
    jobsLevel = []
    for _ in range(max(0, jl_p1 - 1)):
        try: kname, p = read_string(body, p)
        except Exception: return None
        if kname is None or len(kname) > 40: return None
        if not all(0x20 <= ord(c) < 0x7f for c in kname): return None
        val_off = p
        r = _read_addInt_safe(body, p)
        if r is None: return None
        kval, p = r
        if not (0 <= kval <= 100): return None
        jobsLevel.append({'job': kname, 'level': kval, 'level_off': val_off})
    jobsLevel_end_off = p
    # crewJob
    crewJob = _parse_trait_ref(body, p)
    if crewJob is None: return None
    p = crewJob['next_off']
    return {
        'baseSalary': baseSalary, 'baseSalary_off': baseSalary_off,
        'dueSalary': dueSalary, 'dueSalary_off': dueSalary_off,
        'traits': traits, 'traits_lp1_off': traits_lp1_off,
        'traits_end_off': traits_end_off,
        'job': job, 'jobsLevel': jobsLevel,
        'jobsLevel_lp1_off': jobsLevel_lp1_off,
        'jobsLevel_end_off': jobsLevel_end_off,
        'crewJob': crewJob,
        'end_off': p,
    }

# --- st.Unit.personality ----------------------------------------------
# `personality` is a String field on st.Unit, one of PERSONALITY_VALUES (or
# empty for units that never had one — typically plain tavern-hired mercs;
# it tends to be populated for NPC-origin units). It sits past `crewJob`,
# after the counterMap/title/owner — a region we don't parse field-by-field
# — so we anchor at crewJob.next_off and take the FIRST length-prefixed
# personality string within the unit's body. Counter/skill/trait names
# never start with 'Pers', so the first hit is the field.
PERSONALITY_VALUES = ['PersOptimist', 'PersPragmatic', 'PersCompassionate',
                      'PersAggressive', 'PersDefault', 'PersAnimal', 'PersLycan']
_PERS_PATTERNS = {pv: bytes([len(pv) + 1]) + pv.encode() for pv in PERSONALITY_VALUES}
_PERS_WINDOW = 6000

def find_companion_personality(body, comp, clids):
    """Locate a unit's `personality` String. Returns {'off','value'} or None.

    `clids` is the sorted list of every companion's Unit-CLID offset; the
    search window is capped at the next companion that starts after this
    unit's crewJob, so a personality-less unit can't false-match a later
    unit's personality string."""
    slots = find_companion_equipment(bytes(body), comp)
    if not slots or slots[-1] is None:
        return None
    post = find_companion_post_equipment(bytes(body), comp, slots)
    if post is None or post.get('partial'):
        return None
    start = post['crewJob']['next_off']
    end = min(start + _PERS_WINDOW, len(body))
    end = min(end, min((c for c in clids if c > start), default=end))
    seg = bytes(body[start:end])
    best = None
    for pv, pat in _PERS_PATTERNS.items():
        i = seg.find(pat)
        if i >= 0 and (best is None or i < best[0]):
            best = (i, pv)
    if best is None:
        return None
    return {'off': start + best[0], 'value': best[1]}

def set_unit_personality(body: bytearray, comp: dict, new_value: str) -> int:
    """Change a unit's `personality` to `new_value`. Only units that already
    HAVE a personality can be changed — adding one to a blank unit isn't
    supported. Splices the String (width may change); returns the byte
    delta — callers re-enumerate afterwards."""
    if new_value not in PERSONALITY_VALUES:
        sys.exit(f"--personality: unknown value {new_value!r}. "
                 f"Valid: {', '.join(PERSONALITY_VALUES)}")
    if comp.get('personality_off') is None:
        sys.exit(f"--personality {comp['name']!r}: this unit has no personality "
                 f"set, so it can't be changed (adding one isn't supported).")
    off = comp['personality_off']
    old = comp['personality']
    old_blob = encode_string(old)
    new_blob = encode_string(new_value)
    body[off:off + len(old_blob)] = new_blob
    print(f"  {comp['name']:>12}.personality : {old} → {new_value}  "
          f"(delta {len(new_blob) - len(old_blob):+d}B)")
    return len(new_blob) - len(old_blob)

def patch_equipment_int(body, slot, field, new_val):
    """In-place edit of a slot's `level` or `quality`. Refuses if the new
    value would change varint width."""
    off = slot[f'{field}_off']
    if off is None:
        sys.exit(f"equipment slot {slot.get('slot')!r}: field {field!r} not "
                 f"available for this subclass ({slot.get('subclass')!r})")
    cur = slot[field]
    cur_w = varint_width(cur)
    new_w = varint_width(new_val)
    if cur_w != new_w:
        sys.exit(
            f"refusing to patch equipment.{slot['slot']}.{field}: {cur}→{new_val} "
            f"would change varint width ({cur_w}B→{new_w}B), shifting subsequent "
            f"bytes.")
    body[off:off+cur_w] = encode_varint(new_val)
    slot[field] = new_val
    print(f"    {slot['slot']:>15}.{field:<7}: {cur:>4}  →  {new_val:<4}  "
          f"({slot['item_kind']!r})")


# --- Suspicion (st.player.Wanted) ---
# The Wanted system is a single instance per save, found by its on-wire
# CLID 0x7F80 (= compute_clid("st.player.Wanted") — see walker/HXBIT_NOTES.md
# for the hash algorithm). The full body layout (from `st.player.Wanted.hx
# ::doSerialize`, decompiled with hlbc) is:
#
#   addByte(persist)                — 1B, st.StatePersist enum tag 0..6
#     if persist == 5 (Mode):  followed by addAnyRef(StateMode)
#     if persist == 6 (Owner): followed by addKnownRef(State)  ← typical
#   addFloat(delay)                  — 4B f32
#   addArray<{count:i32, fine:i32, reason:String, time:f32}>(reasons)
#                                    — addInt(len+1); per entry:
#                                      addInt(bits+1) (nullable bits: reason only),
#                                      addInt(count), addInt(fine),
#                                      [addString(reason) if bit 0], addFloat(time)
#   addArray<String>(recentlySeenPlaces)
#                                    — addInt(len+1) + per addString
#   addFloat(current)                — 4B f32  ← EDITABLE: the suspicion meter
#   addBool(active)                  — 1B
#   addBool(maxReached)              — 1B
#   addFloat(currentHeretic)         — 4B f32  ← EDITABLE
#   addFloat(usedStolenItems)        — 4B f32  ← EDITABLE
#
# We validate a candidate by parsing the full body and requiring the two
# bool fields to be 0/1 and the three trailing floats to be finite. With
# the 2-byte CLID anchor and bool-byte filters, this is effectively
# unique in every save we've tested.
WANTED_CLID_BE = b'\x7f\x80'

def _try_parse_wanted(body, clid_off):
    """Try to parse a Wanted body starting at `clid_off` (the 0x7F80 byte).
    Returns dict or None.

    All offsets in the returned dict point at the start of the named
    field's bytes so a patcher can write in-place without shifting.
    """
    p = clid_off + 2
    if p >= len(body): return None
    persist = body[p]
    if persist > 6: return None
    p += 1
    # persist=5 (Mode) → addAnyRef(StateMode); =6 (Owner) → addKnownRef(State).
    # Both refs always start with addInt(__uid). If the ref is "existing"
    # (its UID is already in the serializer's `refs` map, which is the
    # common case here — the State is referenced earlier in GameState
    # body) then NOTHING else is written. We can't tell without walking,
    # but for persist=6 specifically the Owner state is almost always
    # an existing ref, so we tentatively consume a single uid byte.
    if persist in (5, 6):
        if p >= len(body): return None
        uid = body[p]
        if uid >= 0x80:
            # Multi-byte uid (rare for State refs but possible). 5 bytes.
            if p + 5 > len(body): return None
            p += 5
        else:
            p += 1
    elif persist == 0:
        return None     # null persist for Wanted itself is implausible
    # delay (4B f32)
    if p + 4 > len(body): return None
    delay_off = p
    delay = struct.unpack_from('<f', body, p)[0]
    p += 4
    # reasons array
    try: reasons_p1, p = read_varint(body, p)
    except Exception: return None
    if not (0 <= reasons_p1 <= 50): return None
    reasons = []
    for _ in range(max(0, reasons_p1 - 1)):
        try:
            bm_p1, p = read_varint(body, p)
            bm = bm_p1 - 1
            if bm not in (0, 1): return None
            count, p = read_varint(body, p)
            fine, p = read_varint(body, p)
            reason = None
            if bm & 1:
                reason, p = read_string(body, p)
                if reason is not None and len(reason) > 40: return None
            if p + 4 > len(body): return None
            t = struct.unpack_from('<f', body, p)[0]; p += 4
        except Exception: return None
        reasons.append({'count': count, 'fine': fine, 'reason': reason, 'time': t})
    # recentlySeenPlaces
    try: places_p1, p = read_varint(body, p)
    except Exception: return None
    if not (0 <= places_p1 <= 100): return None
    places = []
    for _ in range(max(0, places_p1 - 1)):
        try: s, p = read_string(body, p)
        except Exception: return None
        if s is None or len(s) > 40: return None
        if not all(0x20 <= ord(c) < 0x7f for c in s): return None
        places.append(s)
    # current (4B f32), active (1B), maxReached (1B),
    # currentHeretic (4B f32), usedStolenItems (4B f32)
    if p + 14 > len(body): return None
    current_off = p
    current = struct.unpack_from('<f', body, p)[0]; p += 4
    if not _f32_sane(current): return None
    active_off = p
    active = body[p]; p += 1
    if active not in (0, 1): return None
    maxR_off = p
    maxR = body[p]; p += 1
    if maxR not in (0, 1): return None
    heretic_off = p
    heretic = struct.unpack_from('<f', body, p)[0]; p += 4
    if not _f32_sane(heretic): return None
    stolen_off = p
    stolen = struct.unpack_from('<f', body, p)[0]; p += 4
    if not _f32_sane(stolen): return None
    return {
        'clid_off': clid_off, 'body_end_off': p,
        'persist': persist, 'delay_off': delay_off, 'delay': delay,
        'reasons': reasons, 'recentlySeenPlaces': places,
        'current_off': current_off, 'current': current,
        'active_off': active_off, 'active': bool(active),
        'maxReached_off': maxR_off, 'maxReached': bool(maxR),
        'currentHeretic_off': heretic_off, 'currentHeretic': heretic,
        'usedStolenItems_off': stolen_off, 'usedStolenItems': stolen,
    }

def _f32_sane(v):
    """Reject NaN/Inf/absurdly-large floats — anything beyond ±1e9 is
    almost certainly not a real game float at this position."""
    import math
    return math.isfinite(v) and abs(v) < 1e9

def find_wanted(body):
    """Locate the single Wanted instance in `body`. Returns dict or None.

    Searches every 2-byte occurrence of the Wanted CLID and accepts the
    first one whose body parses cleanly under `_try_parse_wanted`.
    """
    for m in re.finditer(re.escape(WANTED_CLID_BE), body):
        info = _try_parse_wanted(body, m.start())
        if info is not None:
            return info
    return None

# CLI flag → (info dict key for offset, info dict key for current value,
# human label, kind). All writes are in-place, fixed-width — no byte shift.
# 'f32' = 4-byte float; 'bool' = single 0/1 byte.
_WANTED_FIELDS = {
    'suspicion':    ('current_off',         'current',         'current',         'f32'),
    'delay':        ('delay_off',           'delay',           'delay',           'f32'),
    'active':       ('active_off',          'active',          'active',          'bool'),
    'max_reached':  ('maxReached_off',      'maxReached',      'maxReached',      'bool'),
    'heretic':      ('currentHeretic_off',  'currentHeretic',  'currentHeretic',  'f32'),
    'used_stolen':  ('usedStolenItems_off', 'usedStolenItems', 'usedStolenItems', 'f32'),
}

def patch_wanted_field(body, info, cli_name, new_val):
    off_key, val_key, label, kind = _WANTED_FIELDS[cli_name]
    off = info[off_key]
    cur = info[val_key]
    if kind == 'f32':
        struct.pack_into('<f', body, off, float(new_val))
        info[val_key] = float(new_val)
        print(f"  Wanted.{label:<16}: {cur:>12g}  →  {float(new_val):<12g}")
    else:                                       # bool
        body[off] = 1 if new_val else 0
        info[val_key] = bool(new_val)
        print(f"  Wanted.{label:<16}: {str(cur):>12}  →  {str(bool(new_val)):<12}")
    return True


# --- Paths (st.player.Progress.pathInfo) ---
# st.player.Progress is a single global object; its `pathInfo` field is a
# PArray<{completed:Bool, level:Int, path:String, xp:Int}> tracking per-
# class path progression (Warrior path, Ranger path, etc.). To get to it
# we anchor on Progress's wire-CLID 0x35A3 and walk past 10 prior fields
# (all arrays/maps of strings/ints — same shape across saves):
#
#   persist (1B)                            uniqueItemsConsumed (PArray<String>)
#   unlockedTools (PArray<String>)          unlockedJobs (PArray<String>)
#   maxLevelJobs (PMap<String,Int>)         recipeStatus (PMap<String,Enum>)
#   recipeCraftedStatus (PMap<String,Bool>) learntBonuses (PArray<String>)
#   learntMeta (PArray<String>)             unlockedClasses (PArray<String>)
#   -> pathInfo
PROGRESS_CLID_BE = b'\x35\xa3'

def _skip_array_string(body, p):
    r = _read_addInt_safe(body, p)
    if r is None: return None
    n_p1, p = r
    if not (0 <= n_p1 <= 5000): return None
    for _ in range(max(0, n_p1 - 1)):
        try: s, p = read_string(body, p)
        except Exception: return None
        if s is None or len(s) > 80: return None
    return p

def _skip_map_string_int(body, p):
    r = _read_addInt_safe(body, p)
    if r is None: return None
    n_p1, p = r
    if not (0 <= n_p1 <= 5000): return None
    for _ in range(max(0, n_p1 - 1)):
        try: k, p = read_string(body, p)
        except Exception: return None
        if k is None or len(k) > 80: return None
        r = _read_addInt_safe(body, p)
        if r is None: return None
        _, p = r
    return p

def _skip_map_string_byte_enum(body, p):
    r = _read_addInt_safe(body, p)
    if r is None: return None
    n_p1, p = r
    if not (0 <= n_p1 <= 5000): return None
    for _ in range(max(0, n_p1 - 1)):
        try: k, p = read_string(body, p)
        except Exception: return None
        if k is None or len(k) > 80: return None
        if p >= len(body): return None
        p += 1   # enum byte
    return p

def _skip_map_string_bool(body, p):
    r = _read_addInt_safe(body, p)
    if r is None: return None
    n_p1, p = r
    if not (0 <= n_p1 <= 5000): return None
    for _ in range(max(0, n_p1 - 1)):
        try: k, p = read_string(body, p)
        except Exception: return None
        if k is None or len(k) > 80: return None
        if p >= len(body): return None
        p += 1   # bool byte
    return p

def _try_parse_progress(body, clid_off):
    """Try to parse a Progress body starting at the 0x35A3 byte. Returns
    a dict (with `pathInfo` list + offsets for editing) or None.
    """
    p = clid_off + 2
    if p >= len(body): return None
    persist = body[p]
    if persist > 6: return None
    p += 1
    if persist in (5, 6):
        if p >= len(body): return None
        if body[p] >= 0x80:
            if p + 5 > len(body): return None
            p += 5
        else:
            p += 1
    # Skip the 9 fields between persist and pathInfo. Any failure here
    # means this candidate isn't Progress.
    for skipfn in (_skip_array_string, _skip_array_string, _skip_array_string,
                   _skip_map_string_int, _skip_map_string_byte_enum,
                   _skip_map_string_bool,
                   _skip_array_string, _skip_array_string, _skip_array_string):
        p = skipfn(body, p)
        if p is None: return None
    # pathInfo: addInt(n+1); per entry: addInt(bits+1) + addBool(completed)
    # + addInt(level) + [addString(path) if bit 0] + addInt(xp). `path` is
    # the only nullable in the {Bool, Int, String, Int} layout, so bits is
    # either 0 (path absent) or 1 (present).
    pi_lp1_off = p
    r = _read_addInt_safe(body, p)
    if r is None: return None
    pi_p1, p = r
    if not (0 <= pi_p1 <= 100): return None
    paths = []
    for _ in range(max(0, pi_p1 - 1)):
        r = _read_addInt_safe(body, p)
        if r is None: return None
        bm_p1, p = r
        bm = bm_p1 - 1
        if bm not in (0, 1): return None
        if p >= len(body): return None
        completed = body[p]
        if completed not in (0, 1): return None
        p += 1
        level_off = p
        r = _read_addInt_safe(body, p)
        if r is None: return None
        level, p = r
        if not (0 <= level <= 100): return None
        path = None
        if bm & 1:
            try: path, p = read_string(body, p)
            except Exception: return None
            if path is None or len(path) > 60: return None
            if not all(0x20 <= ord(c) < 0x7f for c in path): return None
        xp_off = p
        r = _read_addInt_safe(body, p)
        if r is None: return None
        xp, p = r
        if not (0 <= xp <= 10_000_000): return None
        paths.append({'path': path, 'completed': bool(completed),
                      'level': level, 'level_off': level_off,
                      'xp': xp, 'xp_off': xp_off})
    return {
        'clid_off': clid_off, 'pi_lp1_off': pi_lp1_off,
        'pathInfo': paths, 'pathInfo_end_off': p,
    }

def find_progress(body):
    """Locate Progress + pathInfo. Returns dict or None."""
    for m in re.finditer(re.escape(PROGRESS_CLID_BE), body):
        info = _try_parse_progress(body, m.start())
        if info is not None:
            return info
    return None

def patch_path_int(body, prog, path_name, field, new_val):
    """In-place edit of pathInfo[<path>].level or .xp. Refuses if varint
    width would change."""
    entry = next((p for p in prog['pathInfo'] if p['path'] == path_name), None)
    if entry is None:
        avail = ', '.join(p['path'] for p in prog['pathInfo'] if p['path'])
        sys.exit(f"--path {path_name!r}: not found. Available: {avail}")
    off = entry[f'{field}_off']
    cur = entry[field]
    cur_w = varint_width(cur)
    new_w = varint_width(new_val)
    if cur_w != new_w:
        sys.exit(f"--path {path_name!r}.{field}: {cur}→{new_val} would change "
                 f"varint width ({cur_w}B→{new_w}B); refusing.")
    body[off:off+cur_w] = encode_varint(new_val)
    entry[field] = new_val
    print(f"  path[{path_name}].{field}: {cur} → {new_val}")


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

def _rank_arg(s: str) -> int:
    """Accept either the rank name ('None'/'Lieutenant'/'Captain', case-insensitive)
    or its raw byte value 0..3 (where 0 = null)."""
    if s.isdigit() or (s.startswith('-') and s[1:].isdigit()):
        v = int(s)
        if not (0 <= v <= 3):
            raise argparse.ArgumentTypeError(f"--rank: value must be 0..3 (got {v})")
        return v
    key = s.lower()
    if key in UNIT_RANK_VALUES: return UNIT_RANK_VALUES[key]
    raise argparse.ArgumentTypeError(
        f"--rank: unknown rank {s!r}. Use None | Lieutenant | Captain (or 0..3).")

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
    p.add_argument('--rank', metavar='NAME_OR_INDEX', type=_rank_arg,
                   help='set companion rank: None | Lieutenant | Captain (or 0..3, '
                        'where 0 = null). 1 byte in-place patch.')
    p.add_argument('--class', dest='class_', metavar='NAME',
                   choices=_STARTER_CLASS_IDS,
                   help='set the companion\'s class. Accepts any player-recruitable '
                        'class id: ' + ', '.join(
                            f'{g}: ' + '/'.join(v) for g, v in STARTER_CLASSES.items()
                        ) + '. Byte-shifts when the string length differs; '
                        'subsequent edits re-locate the companion automatically.')
    p.add_argument('--reset-build', dest='reset_build', action='store_true',
                   help='wipe upgrades + learntSkills and zero usedAptitude/usedUpgrades, '
                        'so the companion can re-spec from scratch. Combine with --class '
                        'for a real class change. Per-companion --str/--dex/etc. given '
                        'in the SAME group are applied AFTER the reset.')
    p.add_argument('--gear-level', dest='gear_level', type=small_int, metavar='N',
                   help='set the level field of every equipped item that has one '
                        '(weapon/armor/helmet/etc.) to N. In-place 1-byte write — '
                        'must keep the same varint width (so N<128 if current is).')
    p.add_argument('--gear-quality', dest='gear_quality', type=small_int, metavar='N',
                   help='set the quality field of every equipped item that has one '
                        '(0=common .. 4=legendary). Same constraints as --gear-level.')
    p.add_argument('--gear-kind', dest='gear_kind', action='append', nargs=2,
                   metavar=('SLOT', 'NAME'),
                   help='swap the item-kind of an equipped SLOT (weapon, armor, '
                        'helmet, trinket0, ...) to NAME. Splices the kind PString '
                        '(byte-shift). Only existing items can be re-kinded; empty '
                        'slots are left alone. Repeat for multiple slots.')
    p.add_argument('--profession', dest='profession', action='append', nargs=2,
                   metavar=('NAME', 'LEVEL'),
                   help='set profession NAME (Tinkerer, Alchemist, Blacksmith, Cook, '
                        'Miner, Woodcutter, Thief, ...) to LEVEL. Updates BOTH the '
                        'matching UnitTrait\'s `level` AND the `jobsLevel[NAME]` map '
                        'entry, if either is present — they\'re shadow copies of the '
                        'same value in observed saves. Errors if NAME exists in '
                        'neither. In-place varint write — width must stay the same.')
    p.add_argument('--trait', dest='trait_add', action='append', metavar='NAME',
                   help='ADD a personality trait NAME (Brave, Worker, Smart, ...) '
                        'to this companion. New UnitTrait ref is appended to the '
                        'traits array with level=0/xp=0. Refuses if the trait is '
                        'already present. Repeat for multiple traits.')
    p.add_argument('--no-trait', dest='trait_remove', action='append', metavar='NAME',
                   help='REMOVE trait NAME from this companion. Deletes the ref '
                        'and decrements the array length prefix. Refuses if the '
                        'trait isn\'t present. Repeat for multiple traits.')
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
_GLOBAL_FLAGS_WITH_VALUE = (
    {'--output', '-o'}
    | {f'--{flag}' for _, flag in RESOURCES}
    | {'--suspicion', '--delay', '--heretic', '--used-stolen',
       '--active', '--max-reached'}
    | {'--free-prisoner', '--make-prisoner', '--remove-companion'}
)
_GLOBAL_FLAGS_WITH_2_VALUES = {'--item', '--path-xp', '--path-level',
                               '--personality'}
_GLOBAL_FLAGS_WITH_3_VALUES = {'--unit-flag'}
_COMPANION_FLAGS_WITH_VALUE = {
    '--companion', '--xp', '--aptitude', '--level',
    '--used-aptitude', '--used-upgrades', '--rank', '--class',
    '--str', '--dex', '--con', '--wil', '--mov', '--crit',
    '--gear-level', '--gear-quality',
    '--trait', '--no-trait',                    # single-arg add/remove
}
_COMPANION_FLAGS_NO_VALUE = {'--reset-build'}
_COMPANION_FLAGS_WITH_2_VALUES = {'--profession', '--gear-kind'}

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
        if a in _GLOBAL_FLAGS_WITH_3_VALUES:
            global_argv.append(a)
            for k in (1, 2, 3):
                if i + k < n: global_argv.append(argv[i+k])
            i += 4; continue
        if a in _COMPANION_FLAGS_NO_VALUE:
            rest.append(a); i += 1; continue
        if a in _COMPANION_FLAGS_WITH_VALUE:
            rest.append(a)
            if i + 1 < n: rest.append(argv[i+1])
            i += 2; continue
        if a in _COMPANION_FLAGS_WITH_2_VALUES:
            rest.append(a)
            if i + 1 < n: rest.append(argv[i+1])
            if i + 2 < n: rest.append(argv[i+2])
            i += 3; continue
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
    rank = group_args.rank   # already parsed to 0..3 by _rank_arg, or None
    class_name = group_args.class_
    gear = {}
    if group_args.gear_level is not None:   gear['level']   = group_args.gear_level
    if group_args.gear_quality is not None: gear['quality'] = group_args.gear_quality
    professions = []   # [(name, level_int), ...] — sets trait.level + jobsLevel[name]
    for tn, lv in (group_args.profession or []):
        try: lv_i = int(lv)
        except ValueError: sys.exit(f"--profession {tn!r}: level must be int, got {lv!r}")
        professions.append((tn, lv_i))
    gear_kinds = {}    # slot_name → new item-kind string
    for slot, name in (group_args.gear_kind or []):
        if slot not in EQUIPMENT_SLOT_NAMES:
            sys.exit(f"--gear-kind {slot!r}: unknown slot. Valid: "
                     f"{', '.join(EQUIPMENT_SLOT_NAMES)}")
        if not name or len(name) > 40 or not all(0x20 <= ord(c) < 0x7f for c in name):
            sys.exit(f"--gear-kind {slot!r}: invalid item name {name!r}")
        gear_kinds[slot] = name
    trait_add    = list(group_args.trait_add    or [])  # [name, ...]
    trait_remove = list(group_args.trait_remove or [])
    reset_build  = bool(group_args.reset_build)
    return (int_fields, stat_targets, rank, class_name, gear, professions,
            trait_add, trait_remove, reset_build, gear_kinds)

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
    p.add_argument('--suspicion', type=float, metavar='F',
                   help='set Wanted.current (suspicion meter, f32 in-place)')
    p.add_argument('--delay', dest='wanted_delay', type=float, metavar='F',
                   help='set Wanted.delay (f32 in-place)')
    p.add_argument('--heretic', dest='wanted_heretic', type=float, metavar='F',
                   help='set Wanted.currentHeretic (f32 in-place)')
    p.add_argument('--used-stolen', dest='wanted_used_stolen', type=float, metavar='F',
                   help='set Wanted.usedStolenItems (f32 in-place)')
    p.add_argument('--active', dest='wanted_active', type=int, choices=(0, 1),
                   metavar='0|1', help='set Wanted.active flag (1B bool in-place)')
    p.add_argument('--max-reached', dest='wanted_max_reached', type=int,
                   choices=(0, 1), metavar='0|1',
                   help='set Wanted.maxReached flag (1B bool in-place)')
    p.add_argument('--path-xp', dest='path_xp', action='append', nargs=2,
                   metavar=('PATH', 'N'),
                   help='set Progress.pathInfo[PATH].xp to N (in-place varint). '
                        'Repeat for multiple paths.')
    p.add_argument('--path-level', dest='path_level', action='append', nargs=2,
                   metavar=('PATH', 'N'),
                   help='set Progress.pathInfo[PATH].level to N (in-place varint). '
                        'Repeat for multiple paths.')
    p.add_argument('--free-prisoner', dest='free_prisoner', action='append',
                   metavar='NAME_OR_INDEX',
                   help='convert a captured prisoner into a normal companion '
                        '(clears the Prisoner flag, sets PlayerUnit). Repeat '
                        'for multiple units.')
    p.add_argument('--make-prisoner', dest='make_prisoner', action='append',
                   metavar='NAME_OR_INDEX',
                   help='convert a companion into a prisoner (reverse of '
                        '--free-prisoner). Repeat for multiple units.')
    p.add_argument('--remove-companion', dest='remove_companion', action='append',
                   metavar='NAME_OR_INDEX',
                   help='remove a unit from the party roster entirely. Refused '
                        'for the last roster unit. Test the save in-game after.')
    p.add_argument('--unit-flag', dest='unit_flag', action='append', nargs=3,
                   metavar=('NAME_OR_INDEX', 'FLAG', '0|1'),
                   help='set/clear one st.UnitFlag on a unit. FLAG is a flag '
                        'name (Prisoner, PlayerUnit, Dead, Recruitable, '
                        'WasCaptured, FixedClass, ...); the third arg is 1 to '
                        'set or 0 to clear. Repeat for multiple flags.')
    p.add_argument('--personality', dest='personality', action='append', nargs=2,
                   metavar=('NAME_OR_INDEX', 'VALUE'),
                   help='change a unit\'s personality (' +
                        ', '.join(PERSONALITY_VALUES) + '). Only units that '
                        'already have a personality can be changed — adding '
                        'one to a blank unit is not supported.')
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
        (int_fields, stat_targets, rank, class_name, gear, professions,
         trait_add, trait_remove, reset_build, gear_kinds) = _extract_companion_patches(ga)
        if (not int_fields and not stat_targets and rank is None
                and class_name is None and not gear and not professions
                and not trait_add and not trait_remove and not reset_build
                and not gear_kinds):
            sys.exit(f"--companion {ga.companion!r}: no field patches given for this "
                     f"group (use --xp/--aptitude/--level/--rank/--class/--str/"
                     f"--dex/--con/--wil/--mov/--crit/--used-aptitude/"
                     f"--used-upgrades/--gear-level/--gear-quality/--gear-kind/"
                     f"--profession/--trait/--no-trait/--reset-build)")
        parsed_groups.append({
            'identifier': ga.companion,
            'int_fields': int_fields,
            'stat_targets': stat_targets,
            'rank': rank, 'class_name': class_name,
            'gear': gear, 'gear_kinds': gear_kinds, 'professions': professions,
            'trait_add': trait_add, 'trait_remove': trait_remove,
            'reset_build': reset_build,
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
          f"{'lvl':>3} {'ap':>3} {'used':>5} {'upg':>3} {'xp':>7} "
          f"{'rank':<10}  upgrades-bonuses")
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
        rank_lbl = UNIT_RANK_NAMES.get(c.get('rank', 0), f"?({c.get('rank')})")
        name_lbl = c['name'] + (' [PRISONER]' if c.get('is_prisoner') else '')
        print(f"  {c['idx']:>2}  {name_lbl:<24} {c['kind']:<14} "
              f"{c['level']:>3} {c['ap']:>3} {c['usedAp']:>5} {c['usedUpg']:>3} "
              f"{c['xp']:>7} {rank_lbl:<10}  {upg_str}")
        # Equipment slots: render only non-null slots, with item kind
        # and (if present) level/quality. Cache the parsed slots on the
        # comp dict so patchers can find them again later.
        slots = find_companion_equipment(bytes(body_ba), c)
        c['equipment'] = slots
        if slots:
            shown = []
            for s in slots:
                if s is None: continue
                if s['kind'] == 'null': continue
                if s['kind'] == 'existing':
                    shown.append(f"{s['slot']}=ref#{s['uid']}")
                else:
                    parts = [s['item_kind']]
                    if s.get('level') is not None: parts.append(f"L{s['level']}")
                    if s.get('quality') is not None: parts.append(f"Q{s['quality']}")
                    shown.append(f"{s['slot']}={'/'.join(parts)}")
            if shown:
                print(f"        equipment: {', '.join(shown)}")
        # Post-equipment block: salary + traits + job + jobsLevel + crewJob.
        post = find_companion_post_equipment(bytes(body_ba), c, slots)
        c['post_equipment'] = post
        if post is not None:
            def _trait_repr(t):
                if t['kind'] == 'null': return 'none'
                if t['kind'] == 'existing': return f"ref#{t['uid']}"
                return f"{t['trait_kind']}(L{t['level']},xp{t['xp']})"
            traits_s = ', '.join(_trait_repr(t) for t in post['traits']) or '—'
            jobs_s = ', '.join(f"{j['job']}={j['level']}" for j in post['jobsLevel']) or '—'
            if post.get('partial'):
                print(f"        salary: base={post['baseSalary']} due={post['dueSalary']}  "
                      f"(partial — Relationship trait blocks parse of job/jobsLevel/crewJob)")
                print(f"        traits: {traits_s} (+ unparsed Relationship-trait remainder)")
            else:
                print(f"        salary: base={post['baseSalary']} due={post['dueSalary']}  "
                      f"job: {_trait_repr(post['job'])}  crewJob: {_trait_repr(post['crewJob'])}")
                print(f"        traits: {traits_s}")
                print(f"        jobsLevel: {jobs_s}")
    print("  (upgrades-bonuses: each `Attr+N` = +N to that base stat. "
          "Trailing `*` = base:false (item/effect modifier).)")

    wanted_info = find_wanted(bytes(body_ba))
    print(f"\nWanted (suspicion system):")
    if wanted_info is None:
        print("  not located")
    else:
        reasons_s = (', '.join(f"{r['reason']}×{r['count']} (fine {r['fine']})"
                               for r in wanted_info['reasons'])
                     if wanted_info['reasons'] else '—')
        places_s = ', '.join(wanted_info['recentlySeenPlaces']) or '—'
        print(f"  suspicion (current)   : {wanted_info['current']:g}")
        print(f"  active                : {wanted_info['active']}")
        print(f"  maxReached            : {wanted_info['maxReached']}")
        print(f"  currentHeretic        : {wanted_info['currentHeretic']:g}")
        print(f"  usedStolenItems       : {wanted_info['usedStolenItems']:g}")
        print(f"  delay                 : {wanted_info['delay']:g}")
        print(f"  reasons               : {reasons_s}")
        print(f"  recentlySeenPlaces    : {places_s}")

    prog_info = find_progress(bytes(body_ba))
    print(f"\nPaths (Progress.pathInfo):")
    if prog_info is None:
        print("  not located")
    else:
        if not prog_info['pathInfo']:
            print("  (empty)")
        for pi in prog_info['pathInfo']:
            tag = '✓' if pi['completed'] else ' '
            print(f"  [{tag}] {pi['path'] or '<unnamed>':<25} "
                  f"level={pi['level']:>3}  xp={pi['xp']:>7}")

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

    # Gather Wanted patches (in-place fixed-width writes, no byte shift).
    wanted_patches = {}     # cli_name → new_value
    if args.suspicion is not None:
        wanted_patches['suspicion'] = args.suspicion
    if args.wanted_delay is not None:
        wanted_patches['delay'] = args.wanted_delay
    if args.wanted_heretic is not None:
        wanted_patches['heretic'] = args.wanted_heretic
    if args.wanted_used_stolen is not None:
        wanted_patches['used_stolen'] = args.wanted_used_stolen
    if args.wanted_active is not None:
        wanted_patches['active'] = bool(args.wanted_active)
    if args.wanted_max_reached is not None:
        wanted_patches['max_reached'] = bool(args.wanted_max_reached)

    # Gather Path patches.
    path_patches = []   # [(path_name, field, new_val), ...]
    for path_name, val in (args.path_xp or []):
        try: v = int(val)
        except ValueError: sys.exit(f"--path-xp {path_name!r}: int, got {val!r}")
        path_patches.append((path_name, 'xp', v))
    for path_name, val in (args.path_level or []):
        try: v = int(val)
        except ValueError: sys.exit(f"--path-level {path_name!r}: int, got {val!r}")
        path_patches.append((path_name, 'level', v))

    if (not res_patches and not parsed_groups and not inv_patches
            and not wanted_patches and not path_patches
            and not args.free_prisoner and not args.make_prisoner
            and not args.remove_companion and not args.unit_flag
            and not args.personality):
        return

    # Apply resource patches first (no byte shifts)
    if res_patches:
        print(f"\nApplying {len(res_patches)} resource patch(es):")
        for r, v in res_patches.items():
            patch_resource(body_ba, r, v)

    # Apply Path patches (in-place varint writes — refuses width changes).
    if path_patches:
        pp_info = find_progress(bytes(body_ba))
        if pp_info is None:
            sys.exit("no Progress block located in this save; cannot apply "
                     "--path-xp/--path-level")
        print(f"\nApplying {len(path_patches)} path patch(es):")
        for path_name, field, val in path_patches:
            patch_path_int(body_ba, pp_info, path_name, field, val)

    # Apply Wanted patches (in-place fixed-width writes).
    if wanted_patches:
        wp_info = find_wanted(bytes(body_ba))
        if wp_info is None:
            sys.exit("no Wanted block located in this save; cannot apply Wanted patches")
        print(f"\nApplying {len(wanted_patches)} Wanted patch(es):")
        for key, val in wanted_patches.items():
            patch_wanted_field(body_ba, wp_info, key, val)

    # Apply each companion group. We re-enumerate before each one so byte
    # shifts from a prior group's upgrades rewrite stay consistent.
    resolved_targets = []   # [(companion_name, int_fields, stat_targets, rank), ...]
    for grp in parsed_groups:
        comps = enumerate_companions(bytes(body_ba))
        comp = resolve_companion(comps, grp['identifier'])
        print(f"\nPatching companion #{comp['idx']} {comp['name']!r} ({comp['kind']}):")
        # 0) Class rename FIRST — shifts every byte after `kind` for this
        #    unit (and every byte after this unit in the body). Re-enumerate
        #    so subsequent edits land on the fresh offsets.
        if grp['class_name'] is not None and grp['class_name'] != comp['kind']:
            rewrite_class(body_ba, comp, grp['class_name'])
            comps = enumerate_companions(bytes(body_ba))
            comp = resolve_companion(comps, grp['identifier'])
        # Scalar int fields (no byte shift).
        for field, val in grp['int_fields'].items():
            patch_companion_int(body_ba, comp, field, val)
        # Rank (single byte at paUps_end_off; no byte shift).
        if grp['rank'] is not None:
            patch_companion_rank(body_ba, comp, grp['rank'])
        # Reset-build: wipe upgrades + learntSkills (byte-shift, sits before
        # most other byte-shifting ops in the unit's body), refund spent
        # aptitude, zero usedAp/usedUpg. Runs BEFORE --str/--dex (else lost)
        # and BEFORE the trait/equip block (whose offsets shift along with
        # the rewrite). This mirrors the in-game Brotherhood respec, so it
        # also reverts the class to its weapon-group base. An explicit
        # --class wins instead, and then equipped items are nulled — they're
        # probably invalid for the new class.
        if grp['reset_build']:
            reset_companion_build(body_ba, comp)
            comps = enumerate_companions(bytes(body_ba))
            comp = resolve_companion(comps, grp['identifier'])
            if grp['class_name'] is not None:
                clear_companion_equipment(body_ba, comp)
                comps = enumerate_companions(bytes(body_ba))
                comp = resolve_companion(comps, grp['identifier'])
            else:
                base = _BASE_CLASS.get(comp['kind'])
                if base is not None and base != comp['kind']:
                    rewrite_class(body_ba, comp, base)
                    comps = enumerate_companions(bytes(body_ba))
                    comp = resolve_companion(comps, grp['identifier'])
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
        # Helper: re-parse the companion's equipment + post-equipment
        # blocks from the current (possibly shifted) body. Returns
        # (comp_redux, slots, post) or raises if location fails.
        def _relocate():
            cs = enumerate_companions(bytes(body_ba))
            cx = next((c for c in cs if c['name'] == comp['name']), None)
            if cx is None:
                sys.exit(f"--companion {comp['name']!r}: lost after byte-shift")
            sl = find_companion_equipment(bytes(body_ba), cx)
            po = find_companion_post_equipment(bytes(body_ba), cx, sl) if sl else None
            return cx, sl, po

        # 1) Byte-deleting ops first (--no-trait), so subsequent offsets stay valid.
        if grp['trait_remove']:
            print(f"  --no-trait:")
            for tn in grp['trait_remove']:
                _, _, post = _relocate()
                if post is None:
                    sys.exit(f"--no-trait {tn!r}: post-equipment block not located")
                if post.get('partial'):
                    sys.exit(f"--no-trait {tn!r}: {comp['name']!r}'s traits array "
                             f"is only partially parseable (Relationship trait inlines a "
                             f"NEW Unit); byte-shifting edits are refused.")
                target = next((t for t in post['traits']
                               if t.get('kind') == 'new' and t.get('trait_kind') == tn),
                              None)
                if target is None:
                    have = ', '.join(t['trait_kind'] for t in post['traits']
                                     if t.get('kind') == 'new')
                    sys.exit(f"--no-trait {tn!r}: not present on {comp['name']!r}. "
                             f"Available: {have or '(none)'}")
                if target.get('has_embedded_unit'):
                    sys.exit(f"--no-trait {tn!r}: this trait inlines another "
                             f"companion's full Unit body (a Relationship trait); "
                             f"removing it would corrupt the save — refused.")
                # Find this trait's start offset by replaying the array walk.
                start = post['traits_lp1_off']
                # Skip array length prefix.
                _, p = read_varint(bytes(body_ba), start)
                for t in post['traits']:
                    if t is target: break
                    p = t['next_off']
                trait_start = p
                trait_end = target['next_off']
                trait_bytes = trait_end - trait_start
                # Decrement array length prefix.
                old_n_p1, _ = read_varint(bytes(body_ba), start)
                new_n_p1 = old_n_p1 - 1
                old_len_w = varint_width(old_n_p1)
                new_len_w = varint_width(new_n_p1)
                if old_len_w != new_len_w:
                    sys.exit(f"--no-trait {tn!r}: array length varint would change "
                             f"width ({old_len_w}B→{new_len_w}B); refusing.")
                body_ba[start:start+old_len_w] = encode_varint(new_n_p1)
                del body_ba[trait_start:trait_end]
                print(f"    {tn:>20}: removed ({trait_bytes}B)")

        # 2) Byte-inserting ops (--trait) next.
        if grp['trait_add']:
            print(f"  --trait:")
            for tn in grp['trait_add']:
                _, _, post = _relocate()
                if post is None:
                    sys.exit(f"--trait {tn!r}: post-equipment block not located")
                if post.get('partial'):
                    sys.exit(f"--trait {tn!r}: {comp['name']!r}'s traits array "
                             f"is only partially parseable (Relationship trait inlines a "
                             f"NEW Unit); byte-shifting edits are refused.")
                existing = {t.get('trait_kind') for t in post['traits']
                            if t.get('kind') == 'new'}
                if tn in existing:
                    sys.exit(f"--trait {tn!r}: already present on {comp['name']!r}")
                start = post['traits_lp1_off']
                old_n_p1, _ = read_varint(bytes(body_ba), start)
                new_n_p1 = old_n_p1 + 1
                old_len_w = varint_width(old_n_p1)
                new_len_w = varint_width(new_n_p1)
                if old_len_w != new_len_w:
                    sys.exit(f"--trait {tn!r}: array length varint would change "
                             f"width ({old_len_w}B→{new_len_w}B); refusing.")
                # Allocate a fresh uid. Recompute max each iteration so
                # multiple --trait calls don't collide.
                new_uid = find_max_observed_uid(bytes(body_ba)) + 1
                trait_blob = encode_trait_ref(new_uid, tn)
                body_ba[start:start+old_len_w] = encode_varint(new_n_p1)
                # Insert before any embedded-unit (Relationship) trait so it
                # stays last — _skip_new_unit relies on job/jobsLevel/crewJob
                # immediately following the embedded Unit. Else append at end.
                # The length prefix kept the same width, so these offsets
                # didn't shift.
                embedded = next((t for t in post['traits']
                                 if t.get('has_embedded_unit')
                                 and t.get('start_off') is not None), None)
                ins_at = embedded['start_off'] if embedded else post['traits_end_off']
                body_ba[ins_at:ins_at] = trait_blob
                print(f"    {tn:>20}: added ({len(trait_blob)}B, uid={new_uid})")

        # 2b) Equipment kind swaps (--gear-kind) — variable-width PString
        #     splice. Apply later slots first so earlier kind_off offsets
        #     stay valid; re-locate after each so the next splice is fresh.
        if grp.get('gear_kinds'):
            print(f"  --gear-kind:")
            _, slots, _ = _relocate()
            order = []   # (slot_index, slot_name) for slots that need a swap
            for idx, s in enumerate(slots):
                if s is None or s['kind'] != 'new': continue
                want = grp['gear_kinds'].get(s['slot'])
                if want is not None and want != s['item_kind']:
                    order.append((idx, s['slot']))
            # Refuse swaps targeting an empty / nonexistent slot.
            for slot_name, want in grp['gear_kinds'].items():
                cur = next((s for s in slots if s and s['slot'] == slot_name), None)
                if cur is None or cur['kind'] != 'new':
                    sys.exit(f"--gear-kind {slot_name!r}: slot is empty or not an "
                             f"editable item on {comp['name']!r}; only existing "
                             f"items can be re-kinded.")
            for idx, slot_name in sorted(order, key=lambda t: -t[0]):
                _, slots, _ = _relocate()
                s = slots[idx]
                if s is None or s['kind'] != 'new' or s['slot'] != slot_name:
                    sys.exit(f"--gear-kind {slot_name!r}: slot moved unexpectedly")
                old_kind = s['item_kind']
                new_kind = grp['gear_kinds'][slot_name]
                body_ba[s['kind_off']:s['kind_end_off']] = encode_string(new_kind)
                print(f"    {slot_name:>20}: '{old_kind}' → '{new_kind}'")

        # 3) Equipment + profession (in-place edits — no byte shift).
        if grp['gear'] or grp['professions']:
            _, slots, post = _relocate()
            if grp['gear']:
                if not slots:
                    sys.exit(f"--companion {comp['name']!r}: equipment slots could "
                             f"not be located; --gear-* refused")
                print(f"  gear:")
                for slot in slots:
                    if slot is None or slot['kind'] != 'new': continue
                    for field, val in grp['gear'].items():
                        if slot.get(f'{field}_off') is not None:
                            patch_equipment_int(body_ba, slot, field, val)
            if grp['professions']:
                if post is None:
                    sys.exit(f"--companion {comp['name']!r}: traits/jobsLevel not "
                             f"located; --profession refused")
                trait_by_name = {t['trait_kind']: t for t in post['traits']
                                 if t['kind'] == 'new'}
                jl_by_name = {j['job']: j for j in post['jobsLevel']}
                print(f"  profession:")
                if post.get('partial'):
                    print(f"    (post-equipment is partial — jobsLevel map "
                          f"unavailable; will edit trait.level only)")
                for name, lv in grp['professions']:
                    trait = trait_by_name.get(name)
                    jl = jl_by_name.get(name)
                    if trait is None and jl is None:
                        avail_t = ', '.join(trait_by_name) or '(none)'
                        avail_j = ', '.join(jl_by_name) or '(none)'
                        sys.exit(f"--profession {name!r}: not present on "
                                 f"{comp['name']!r}. Active traits: {avail_t}. "
                                 f"jobsLevel entries: {avail_j}")
                    # Update trait.level if there's a matching trait.
                    if trait is not None:
                        cur_w = varint_width(trait['level'])
                        new_w = varint_width(lv)
                        if cur_w != new_w:
                            sys.exit(f"--profession {name!r}: trait.level "
                                     f"{trait['level']}→{lv} would change varint "
                                     f"width ({cur_w}B→{new_w}B); refusing.")
                        body_ba[trait['level_off']:trait['level_off']+cur_w] = (
                            encode_varint(lv))
                        print(f"    {name:>20}.trait.level: "
                              f"{trait['level']} → {lv}")
                        trait['level'] = lv
                    # Update jobsLevel[name] if there's a matching map entry.
                    if jl is not None:
                        cur_w = varint_width(jl['level'])
                        new_w = varint_width(lv)
                        if cur_w != new_w:
                            sys.exit(f"--profession {name!r}: jobsLevel "
                                     f"{jl['level']}→{lv} would change varint "
                                     f"width ({cur_w}B→{new_w}B); refusing.")
                        body_ba[jl['level_off']:jl['level_off']+cur_w] = (
                            encode_varint(lv))
                        print(f"    {name:>20}.jobsLevel:  "
                              f"{jl['level']} → {lv}")
                        jl['level'] = lv
                    if trait is None:
                        print(f"    (note: {name!r} has no active-profession trait; "
                              f"jobsLevel updated only)")
                    elif jl is None:
                        print(f"    (note: {name!r} has no jobsLevel entry; "
                              f"trait.level updated only)")

        resolved_targets.append((comp['name'], grp['int_fields'], grp['stat_targets'],
                                 grp['rank'], grp['class_name'], grp['gear'],
                                 grp['professions'], grp['trait_add'],
                                 grp['trait_remove'], grp['reset_build'],
                                 grp.get('gear_kinds', {})))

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

    # Prisoner-flag toggles and roster removals. Done last because both shift
    # bytes; re-enumerate before each so offsets stay valid.
    prisoner_results = []   # [(name, made_prisoner), ...]
    for ident in (args.free_prisoner or []):
        comp = resolve_companion(enumerate_companions(bytes(body_ba)), ident)
        print(f"\nFreeing prisoner {comp['name']!r}:")
        set_unit_prisoner(body_ba, comp, make_prisoner=False)
        prisoner_results.append((comp['name'], False))
    for ident in (args.make_prisoner or []):
        comp = resolve_companion(enumerate_companions(bytes(body_ba)), ident)
        print(f"\nMaking {comp['name']!r} a prisoner:")
        set_unit_prisoner(body_ba, comp, make_prisoner=True)
        prisoner_results.append((comp['name'], True))
    flag_results = []   # [(name, flag_name, on), ...]
    for ident, flag_name, val_s in (args.unit_flag or []):
        comp = resolve_companion(enumerate_companions(bytes(body_ba)), ident)
        match = next((k for k in UNIT_FLAG_BITS
                      if k.lower() == flag_name.lower()), None)
        if match is None:
            sys.exit(f"--unit-flag: unknown flag {flag_name!r}. Valid: "
                     f"{', '.join(sorted(UNIT_FLAG_BITS))}")
        if val_s not in ('0', '1'):
            sys.exit(f"--unit-flag {flag_name}: third arg must be 0 or 1 "
                     f"(got {val_s!r})")
        on = val_s == '1'
        bit = 1 << UNIT_FLAG_BITS[match]
        new = (comp['flags'] | bit) if on else (comp['flags'] & ~bit)
        print(f"\nUnit-flag {comp['name']!r} {match}={'on' if on else 'off'}:")
        set_unit_flags(body_ba, comp, new)
        flag_results.append((comp['name'], match, on))
    personality_results = []   # [(name, value), ...]
    for ident, value in (args.personality or []):
        comp = resolve_companion(enumerate_companions(bytes(body_ba)), ident)
        print(f"\nPersonality {comp['name']!r}:")
        set_unit_personality(body_ba, comp, value)
        personality_results.append((comp['name'], value))
    removed_names = []
    for ident in (args.remove_companion or []):
        comp = resolve_companion(enumerate_companions(bytes(body_ba)), ident)
        print(f"\nRemoving {comp['name']!r} from the roster:")
        remove_unit(body_ba, comp)
        removed_names.append(comp['name'])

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
        for (name, int_fields, stat_targets, rank, class_name, gear,
             professions, trait_add, trait_remove, reset_build,
             gear_kinds) in resolved_targets:
            rt = next((c for c in rt_comps if c['name'] == name), None)
            if rt is None:
                print(f"  {name}: NOT FOUND after round-trip ✗"); all_ok = False
                continue
            if class_name is not None:
                got = rt.get('kind')
                ok = got == class_name
                if not ok: all_ok = False
                print(f"  {name}.class: {got!r}  "
                      f"{'✓' if ok else f'✗ (expected {class_name!r})'}")
            if reset_build:
                # After reset, upgrades may still be non-empty if --str/--dex/...
                # were given in the same group (they're applied after the reset).
                # Always-clean indicators: learntSkills empty + counters zeroed.
                ok = (rt.get('learntSkills') == []
                      and rt.get('usedAp') == 0 and rt.get('usedUpg') == 0)
                if not ok: all_ok = False
                print(f"  {name}.reset: skills={len(rt.get('learntSkills') or [])} "
                      f"usedAp={rt.get('usedAp')} usedUpg={rt.get('usedUpg')}  "
                      f"{'✓' if ok else '✗'}")
                # If reset+class were both given, verify equipment was cleared.
                if class_name is not None:
                    rt_slots = find_companion_equipment(rt_body, rt)
                    still_equipped = [s['slot'] for s in (rt_slots or [])
                                       if s and s['kind'] == 'new']
                    ok_eq = not still_equipped
                    if not ok_eq: all_ok = False
                    print(f"  {name}.unequip: still equipped={still_equipped or '(none)'}  "
                          f"{'✓' if ok_eq else '✗'}")
            for field, expected in int_fields.items():
                got = rt[field]
                ok = got == expected
                if not ok: all_ok = False
                print(f"  {name}.{field}: {got}  {'✓' if ok else '✗ (expected '+str(expected)+')'}")
            if rank is not None:
                got = rt.get('rank')
                ok = got == rank
                if not ok: all_ok = False
                print(f"  {name}.rank: {UNIT_RANK_NAMES.get(got, got)}  "
                      f"{'✓' if ok else '✗ (expected '+UNIT_RANK_NAMES.get(rank, str(rank))+')'}")
            for stat_key, expected in stat_targets.items():
                label = BASE_STAT_KEYS[stat_key]
                got = sum(int(e['v']) for e in (rt.get('upgrades') or [])
                          if e.get('a') == label)
                ok = got == expected
                if not ok: all_ok = False
                print(f"  {name}.upgrades.{label}: {got:+d}  "
                      f"{'✓' if ok else '✗ (expected '+str(expected)+')'}")
            if gear or professions or trait_add or trait_remove or gear_kinds:
                slots_rt = find_companion_equipment(rt_body, rt)
                post_rt = (find_companion_post_equipment(rt_body, rt, slots_rt)
                           if slots_rt else None)
                for slot_name, expected in (gear_kinds or {}).items():
                    s = next((x for x in (slots_rt or [])
                              if x and x['slot'] == slot_name), None)
                    ok = s is not None and s['kind'] == 'new' and s['item_kind'] == expected
                    if not ok: all_ok = False
                    got = s['item_kind'] if s and s['kind'] == 'new' else '(missing)'
                    print(f"  {name}.{slot_name}.kind: {got}  "
                          f"{'✓' if ok else f'✗ (expected {expected})'}")
                if gear and slots_rt:
                    for field, expected in gear.items():
                        for s in slots_rt:
                            if s is None or s['kind'] != 'new': continue
                            if s.get(f'{field}_off') is None: continue
                            got = s[field]
                            ok = got == expected
                            if not ok: all_ok = False
                            print(f"  {name}.{s['slot']}.{field}: {got}  "
                                  f"{'✓' if ok else f'✗ (expected {expected})'}")
                if post_rt:
                    rt_traits = {t['trait_kind']: t for t in post_rt['traits']
                                 if t['kind'] == 'new'}
                    rt_jobs = {j['job']: j for j in post_rt['jobsLevel']}
                    for pn, expected in professions:
                        # Verify EVERY side that was supposed to be updated.
                        for label, lookup in (('trait', rt_traits),
                                              ('jobsLevel', rt_jobs)):
                            entry = lookup.get(pn)
                            if entry is None: continue
                            got = entry['level']
                            ok = got == expected
                            if not ok: all_ok = False
                            print(f"  {name}.profession[{pn}].{label}: {got}  "
                                  f"{'✓' if ok else f'✗ (expected {expected})'}")
                    for tn in trait_add:
                        ok = tn in rt_traits
                        if not ok: all_ok = False
                        print(f"  {name}.trait[{tn}] added: "
                              f"{'✓' if ok else '✗ (not in round-tripped save)'}")
                    for tn in trait_remove:
                        ok = tn not in rt_traits
                        if not ok: all_ok = False
                        print(f"  {name}.trait[{tn}] removed: "
                              f"{'✓' if ok else '✗ (still present)'}")
    if path_patches:
        rt_p = find_progress(rt_body)
        if rt_p is None:
            print("  Progress: NOT FOUND after round-trip ✗"); all_ok = False
        else:
            by_name = {p['path']: p for p in rt_p['pathInfo']}
            for path_name, field, expected in path_patches:
                got = by_name.get(path_name, {}).get(field)
                ok = got == expected
                if not ok: all_ok = False
                print(f"  path[{path_name}].{field}: {got}  "
                      f"{'✓' if ok else f'✗ (expected {expected})'}")
    if wanted_patches:
        rt_w = find_wanted(rt_body)
        if rt_w is None:
            print("  Wanted: NOT FOUND after round-trip ✗"); all_ok = False
        else:
            for key, expected in wanted_patches.items():
                _, vkey, label, kind = _WANTED_FIELDS[key]
                got = rt_w[vkey]
                if kind == 'f32':
                    ok = abs(got - float(expected)) < 1e-4
                else:
                    ok = bool(got) == bool(expected)
                if not ok: all_ok = False
                print(f"  Wanted.{label}: {got}  "
                      f"{'✓' if ok else f'✗ (expected {expected})'}")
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
    if prisoner_results or removed_names or flag_results or personality_results:
        rt_comps = enumerate_companions(rt_body)
        rt_by_name = {c['name']: c for c in rt_comps}
        for name, made_prisoner in prisoner_results:
            rt = rt_by_name.get(name)
            ok = rt is not None and rt['is_prisoner'] == made_prisoner
            if not ok: all_ok = False
            state = 'prisoner' if made_prisoner else 'companion'
            print(f"  {name}: now a {state}  "
                  f"{'✓' if ok else '✗'}")
        for name, flag_name, on in flag_results:
            rt = rt_by_name.get(name)
            bit = 1 << UNIT_FLAG_BITS[flag_name]
            ok = rt is not None and rt.get('flags') is not None \
                and bool(rt['flags'] & bit) == on
            if not ok: all_ok = False
            print(f"  {name}.{flag_name}: {'set' if on else 'cleared'}  "
                  f"{'✓' if ok else '✗'}")
        for name, value in personality_results:
            rt = rt_by_name.get(name)
            ok = rt is not None and rt.get('personality') == value
            if not ok: all_ok = False
            print(f"  {name}.personality: {value}  {'✓' if ok else '✗'}")
        for name in removed_names:
            ok = name not in rt_by_name
            if not ok: all_ok = False
            print(f"  {name}: removed from roster  {'✓' if ok else '✗ (still present)'}")

    if not all_ok:
        sys.exit("round-trip verification FAILED")

if __name__ == '__main__':
    main()
