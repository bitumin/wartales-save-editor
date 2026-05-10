#!/usr/bin/env python3
"""Wartales save patcher — decode, edit resources/companions, re-encode.

Two kinds of edits are supported:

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

Companion targeting: `--companion NAME_OR_INDEX`. Names are matched
case-insensitively (exact, then unique substring). Indexes are 1-based
in the order companions appear in the save body.

Examples:

  # List companions and their current state:
  python3 patch_save.py save005.dat --list-companions

  # Set Mikal's XP and add 6 Strength upgrades:
  python3 patch_save.py save005.dat --companion Mikal --xp 9999 --str 6

  # Add 99 unspent aptitude points to companion #3:
  python3 patch_save.py save005.dat --companion 3 --aptitude 99
"""
import argparse, hashlib, re, struct, sys, zlib
from pathlib import Path

# --- format constants (reversed from hlboot.dat: src/st/GameState.hx) ---
CIPHER_MAGIC      = 0xCAFECAFE
RESOURCE_KEY      = 0x5b62db6d
RESOURCE_MUL      = 0x1F
RESOURCE_MAX      = (0xFFFFFFFF // RESOURCE_MUL)   # 138,547,332

# Resources we've confirmed can be edited via the encoded/cache pair.
RESOURCES = [
    'Gold',
    'Influence',
    'Happiness',
    'ActionPoint',
    'Discovery',
    'Knowledge',
]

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
    Layout in body (one of these per resource):
        <encoded 5B>  <cache 5B>  <id 5B>  0c 5c 01  <len+1><name>
    """
    pat = bytes([0x0c, 0x5c, 0x01, len(name) + 1]) + name.encode()
    m = re.search(re.escape(pat), body)
    if not m: return None
    name_idx = m.start()
    cache_off = name_idx - 10
    enc_off   = name_idx - 15
    if enc_off < 0: return None
    if body[cache_off] != 0x80 or body[enc_off] != 0x80:
        return None
    cache_val = struct.unpack_from('<i', body, cache_off + 1)[0]
    enc_raw   = struct.unpack_from('<I', body, enc_off + 1)[0]
    decoded   = decode_resource(enc_raw)
    return (enc_off, cache_off, cache_val, enc_raw, decoded)

def patch_resource(body: bytearray, name: str, new_val: int) -> bool:
    info = find_resource(bytes(body), name)
    if info is None:
        print(f"  {name:>12}: not found in this save (skipping)")
        return False
    enc_off, cache_off, cache_val, enc_raw, _ = info
    new_enc = encode_resource(new_val)
    body[enc_off:enc_off+5]     = b'\x80' + struct.pack('<I', new_enc)
    body[cache_off:cache_off+5] = b'\x80' + struct.pack('<i', new_val)
    print(f"  {name:>12}: {cache_val:>10}  →  {new_val:<10}  "
          f"(enc 0x{enc_raw:08x} → 0x{new_enc:08x})")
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

# Stats whose past-upgrade entries map directly to displayed base stats.
# Each occurrence in `pastAttributesUps` is +1 to the corresponding base stat.
BASE_STAT_KEYS = {
    'str':  'Strength',
    'dex':  'Dexterity',
    'con':  'Constitution',
    'wil':  'Willpower',
    'mov':  'Movement',
    'crit': 'CritHitPercent',
}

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
    """Return a list of dicts, one per st.Unit in body order."""
    out = []
    for name_off, name in enumerate_unit_names(body):
        block = find_companion_block(body, name_off)
        if block is None:
            continue
        block['name'] = name
        # `kind` is the addString right after `[woman]` (1 byte), starting
        # at name_off + len-prefixed name. We read it for display only.
        try:
            after_name = name_off + 1 + (body[name_off] - 1)
            woman = body[after_name]; after_woman = after_name + 1
            kind, _ = read_string(body, after_woman)
        except Exception:
            kind = '?'
            woman = 0
        block['kind'] = kind or ''
        block['woman'] = bool(woman)
        out.append(block)
    # 1-based index
    for i, c in enumerate(out, start=1):
        c['idx'] = i
    return out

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

def main():
    p = argparse.ArgumentParser(
        description=__doc__,
        formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('input', help='input save .dat')
    p.add_argument('--output', '-o',
                   help='output file (default: <input>_patched.dat)')
    for r in RESOURCES:
        p.add_argument(f'--{r.lower()}', type=resource_int, metavar='N',
                       help=f'set {r} to N (0..{RESOURCE_MAX:,})')
    # companion ops
    p.add_argument('--list-companions', action='store_true',
                   help='print all companions and their current state')
    p.add_argument('--companion', metavar='NAME_OR_INDEX',
                   help='target a specific companion for --xp/--str/etc.')
    p.add_argument('--xp',           type=small_int, metavar='N')
    p.add_argument('--aptitude',     type=small_int, metavar='N',
                   help='set unspent aptitude points')
    p.add_argument('--level',        type=small_int, metavar='N')
    p.add_argument('--used-aptitude',type=small_int, metavar='N')
    p.add_argument('--used-upgrades',type=small_int, metavar='N')
    p.add_argument('--str', dest='base_str', type=small_int, metavar='N',
                   help='set count of "Strength" past-attribute-ups (each = +1 base STR)')
    p.add_argument('--dex', dest='base_dex', type=small_int, metavar='N',
                   help='set count of "Dexterity" past-attribute-ups (each = +1 base DEX)')
    p.add_argument('--con', dest='base_con', type=small_int, metavar='N',
                   help='set count of "Constitution" past-attribute-ups (each = +1 base CON)')
    p.add_argument('--wil', dest='base_wil', type=small_int, metavar='N',
                   help='set count of "Willpower" past-attribute-ups (each = +1 base WIL)')
    p.add_argument('--mov', dest='base_mov', type=small_int, metavar='N',
                   help='set count of "Movement" past-attribute-ups (each = +1 movement points)')
    p.add_argument('--crit', dest='base_crit', type=small_int, metavar='N',
                   help='set count of "CritHitPercent" past-attribute-ups (each = +1% crit chance)')
    args = p.parse_args()

    src = Path(args.input)
    if not src.exists(): sys.exit(f"file not found: {src}")
    raw = src.read_bytes()
    magic, header, sig, body, encrypted, compressed = unpack(raw)
    body_ba = bytearray(body)

    print(f"=== {src.name} ===")
    print(f"  magic={magic.decode('latin1')}  encrypted={encrypted}  compressed={compressed}")
    print(f"  body={len(body):,} bytes")

    print(f"\nResources currently in save:")
    for r in RESOURCES:
        info = find_resource(bytes(body_ba), r)
        if info:
            _, _, cache_val, _, decoded = info
            consistent = '✓' if decoded == cache_val else '✗ (cache/encoded mismatch)'
            print(f"  {r:>12}: {cache_val:>10}  encoded → {decoded}  {consistent}")
        else:
            print(f"  {r:>12}: not present")

    if args.list_companions:
        comps = enumerate_companions(bytes(body_ba))
        print(f"\nCompanions ({len(comps)} found):")
        print(f"  {'#':>2}  {'name':<14} {'kind':<14} {'origin':<12} "
              f"{'lvl':>3} {'ap':>3} {'used':>5} {'upg':>3} {'xp':>7}  pastAttributesUps")
        for c in comps:
            paUps_str = ', '.join(c['paUps']) if c['paUps'] else '—'
            print(f"  {c['idx']:>2}  {c['name']:<14} {c['kind']:<14} "
                  f"{c['origin_region']:<12} {c['level']:>3} {c['ap']:>3} "
                  f"{c['usedAp']:>5} {c['usedUpg']:>3} {c['xp']:>7}  [{paUps_str}]")

    # Build resource patch list
    res_patches = {r: getattr(args, r.lower()) for r in RESOURCES
                   if getattr(args, r.lower()) is not None}

    # Build companion patch list
    comp_int_fields = {
        'level':  args.level,
        'ap':     args.aptitude,
        'usedAp': args.used_aptitude,
        'usedUpg':args.used_upgrades,
        'xp':     args.xp,
    }
    comp_int_fields = {k: v for k, v in comp_int_fields.items() if v is not None}
    base_stat_targets = {
        'str': args.base_str,  'dex':  args.base_dex,
        'con': args.base_con,  'wil':  args.base_wil,
        'mov': args.base_mov,  'crit': args.base_crit,
    }
    base_stat_targets = {k: v for k, v in base_stat_targets.items() if v is not None}
    needs_companion = bool(comp_int_fields) or bool(base_stat_targets)

    if needs_companion and not args.companion:
        sys.exit("companion patches require --companion NAME_OR_INDEX")
    if args.companion and not needs_companion:
        sys.exit("--companion given without any companion-field patches "
                 "(--xp/--aptitude/--level/--str/--dex/--con/--wil/--mov/--crit/"
                 "--used-aptitude/--used-upgrades)")

    if not res_patches and not needs_companion:
        if not args.list_companions:
            print("\nNo patches given. Nothing to write.")
        return

    # Apply resource patches first (no byte shifts)
    if res_patches:
        print(f"\nApplying {len(res_patches)} resource patch(es):")
        for r, v in res_patches.items():
            patch_resource(body_ba, r, v)

    # Apply companion patches
    if needs_companion:
        comps = enumerate_companions(bytes(body_ba))
        comp = resolve_companion(comps, args.companion)
        print(f"\nPatching companion #{comp['idx']} {comp['name']!r} ({comp['kind']}):")
        # Apply scalar int patches first (no shift)
        for field, val in comp_int_fields.items():
            patch_companion_int(body_ba, comp, field, val)
        # Then base-stat patches (these shift bytes; do last)
        for stat_key, val in base_stat_targets.items():
            set_base_stat_count(body_ba, comp, stat_key, val)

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
        info = find_resource(rt_body, r)
        if info:
            _, _, cache_val, _, decoded = info
            ok = (cache_val == v == decoded)
            if not ok: all_ok = False
            print(f"  {r:>12}: cache={cache_val}  encoded→{decoded}  {'✓' if ok else '✗'}")
    if needs_companion:
        rt_comps = enumerate_companions(rt_body)
        rt = next((c for c in rt_comps if c['name'] == comp['name']), None)
        if rt is None:
            print(f"  {comp['name']}: NOT FOUND after round-trip ✗"); all_ok = False
        else:
            for field, expected in comp_int_fields.items():
                got = rt[field]
                ok = got == expected
                if not ok: all_ok = False
                print(f"  {comp['name']}.{field}: {got}  {'✓' if ok else '✗ (expected '+str(expected)+')'}")
            for stat_key, expected in base_stat_targets.items():
                label = BASE_STAT_KEYS[stat_key]
                got = sum(1 for s in rt['paUps'] if s == label)
                ok = got == expected
                if not ok: all_ok = False
                print(f"  {comp['name']}.{stat_key}: {label}×{got}  "
                      f"{'✓' if ok else '✗ (expected ×'+str(expected)+')'}")
    if not all_ok:
        sys.exit("round-trip verification FAILED")

if __name__ == '__main__':
    main()
