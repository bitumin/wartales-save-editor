#!/usr/bin/env python3
"""Wartales save unpacker.

Usage:
    python3 unpack.py quicksave.dat [output_dir]

Output (in output_dir, defaults to <save>.unpacked/):
    header.txt    — decrypted Haxe-serializer text
    body.bin      — decrypted, decompressed hxbit binary (hex-edit this)
    sig.bin       — original 20-byte signature (informational; ignored by pack.py)
    meta.json     — magic + flags so pack.py can rebuild faithfully

The body is the raw 5+ MB hxbit blob — hex-edit it freely. pack.py will
re-cipher, re-compress, and recompute the signature.

Reversed from hlboot.dat: src/st/GameState.hx::cypher@13750, readSave@13752.
"""
import json, struct, sys, zlib
from pathlib import Path

CIPHER_MAGIC = 0xCAFECAFE

def cypher(buf: bytearray) -> bytearray:
    """In-place XOR. Encrypt and decrypt are the same operation (involution)."""
    n = len(buf) // 4
    for i in range(n):
        p = i * 4
        word = struct.unpack_from('<I', buf, p)[0]
        struct.pack_into('<I', buf, p, (word ^ p ^ CIPHER_MAGIC) & 0xFFFFFFFF)
    return buf

def main():
    if len(sys.argv) < 2 or sys.argv[1] in ('-h', '--help'):
        print(__doc__); sys.exit(0)
    src = Path(sys.argv[1])
    out_dir = Path(sys.argv[2]) if len(sys.argv) > 2 else src.with_suffix(src.suffix + '.unpacked')
    out_dir.mkdir(parents=True, exist_ok=True)

    raw = src.read_bytes()
    if raw[:3] != b'WTA':
        sys.exit(f"not a Wartales save (magic={raw[:4]!r})")
    magic = raw[:4]

    # Split into length-prefixed chunks
    chunks, pos = [], 4
    while pos + 4 <= len(raw):
        length = struct.unpack_from('<i', raw, pos)[0]; pos += 4
        if length < 0 or pos + length > len(raw):
            sys.exit(f"corrupt chunk length {length} @ {pos-4}")
        chunks.append(bytearray(raw[pos:pos+length])); pos += length

    # Detect cipher: if first byte of chunk[0] is 'o' (0x6F), it's already plaintext
    encrypted = bool(chunks) and chunks[0][:1] != b'o'
    if encrypted:
        for c in chunks: cypher(c)

    if len(chunks) < 3:
        sys.exit(f"expected 3 chunks (header/sig/body), got {len(chunks)}")
    header_text, sig, body_raw = bytes(chunks[0]), bytes(chunks[1]), bytes(chunks[2])

    # Decompress body if zlib-wrapped
    compressed = body_raw[:1] == b'\x78'
    body = zlib.decompress(body_raw) if compressed else body_raw

    (out_dir / 'header.txt').write_bytes(header_text)
    (out_dir / 'body.bin').write_bytes(body)
    (out_dir / 'sig.bin').write_bytes(sig)
    (out_dir / 'meta.json').write_text(json.dumps({
        'source': str(src),
        'magic': magic.decode('latin1'),
        'encrypted': encrypted,
        'compressed': compressed,
    }, indent=2))

    print(f"Unpacked {src} -> {out_dir}/")
    print(f"  magic: {magic.decode('latin1')}  encrypted: {encrypted}  compressed: {compressed}")
    print(f"  header.txt: {len(header_text):,} bytes")
    print(f"  body.bin:   {len(body):,} bytes  (hex-edit this)")
    print(f"  sig.bin:    {len(sig)} bytes  (informational; pack.py recomputes)")

if __name__ == '__main__':
    main()
