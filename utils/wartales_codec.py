#!/usr/bin/env python3
"""Wartales save round-trip codec — decode + re-encode.

Usage:
    decode quicksave.dat  ->  quicksave.header.txt + quicksave.body.bin
    encode quicksave.header.txt quicksave.body.bin  ->  quicksave.new.dat

Reversed from hlboot.dat (see src/st/GameState.hx in the bytecode).
"""
import argparse, hashlib, struct, sys, zlib

CIPHER_MAGIC = 0xCAFECAFE  # found at fn cypher@13750

def cypher(buf: bytearray) -> bytearray:
    """In-place involution. Encrypt and decrypt are the same operation."""
    n = len(buf) // 4
    for i in range(n):
        p = i * 4
        word = struct.unpack_from('<I', buf, p)[0]
        word ^= (p ^ CIPHER_MAGIC) & 0xFFFFFFFF
        struct.pack_into('<I', buf, p, word & 0xFFFFFFFF)
    return buf

def make_signature(data: bytes) -> bytes:
    """20-byte signature: SHA-1(data), then mix c[k] ^= c[k+8] for k in {0,4,8,12}.
    The k=12 round reads at offset 20 which is past SHA-1's end — Haxe's
    haxe.io.Bytes.getInt32 returns 0 there, so it's a no-op for the 13..16 bytes.
    Replicated faithfully to match the game's bit-exact output."""
    h = bytearray(hashlib.sha1(data).digest())
    for k in (0, 4, 8, 12):
        a = struct.unpack_from('<I', h, k)[0]
        b = 0
        if k + 8 + 4 <= len(h):
            b = struct.unpack_from('<I', h, k + 8)[0]
        struct.pack_into('<I', h, k, (a ^ b) & 0xFFFFFFFF)
    return bytes(h)

def decode(raw: bytes):
    if raw[:3] != b'WTA':
        raise ValueError(f"not a Wartales save (magic={raw[:4]!r})")
    pos = 4
    chunks = []
    while pos + 4 <= len(raw):
        length = struct.unpack_from('<i', raw, pos)[0]; pos += 4
        if length < 0 or pos + length > len(raw):
            raise ValueError(f"corrupt chunk length {length} @ {pos-4}")
        chunks.append(bytearray(raw[pos:pos+length])); pos += length
    encrypted = chunks and chunks[0][:1] != b'o'
    if encrypted:
        for c in chunks: cypher(c)
    return raw[:4], chunks

def encode(magic: bytes, header_text: bytes, body: bytes,
           encrypt: bool = True, compress: bool = True) -> bytes:
    """Re-pack a save. magic is e.g. b'WTA5'; header_text is the haxe-serialized
    object (must reflect compressed=true if compress=True); body is the raw
    decompressed hxbit blob."""
    if compress:
        body_c = zlib.compress(body)
    else:
        body_c = body
    sig = make_signature(body)
    chunks = [bytearray(header_text), bytearray(sig), bytearray(body_c)]
    if encrypt:
        for c in chunks: cypher(c)
    out = bytearray(magic)
    for c in chunks:
        out += struct.pack('<i', len(c))
        out += c
    return bytes(out)

def cmd_decode(args):
    with open(args.input, 'rb') as f: raw = f.read()
    magic, chunks = decode(raw)
    print(f"Magic: {magic!r}, chunks: {[len(c) for c in chunks]}")
    base = args.output_prefix or args.input.rsplit('.', 1)[0]
    with open(f'{base}.header.txt', 'wb') as f: f.write(bytes(chunks[0]))
    with open(f'{base}.sig.bin', 'wb') as f: f.write(bytes(chunks[1]))
    body = bytes(chunks[2]) if len(chunks) > 2 else b''
    # auto-decompress if header.compressed is true
    body_decomp = zlib.decompress(body) if body[:2] == b'x\x9c' or body[:2] == b'x\x01' or body[:2] == b'x\xda' else body
    with open(f'{base}.body.bin', 'wb') as f: f.write(body_decomp)
    print(f"Wrote {base}.header.txt, {base}.sig.bin, {base}.body.bin (body decompressed: {len(body_decomp)} bytes)")

def cmd_encode(args):
    with open(args.header, 'rb') as f: header_text = f.read()
    with open(args.body, 'rb') as f: body = f.read()
    out = encode(args.magic.encode(), header_text, body,
                 encrypt=not args.no_encrypt, compress=not args.no_compress)
    with open(args.output, 'wb') as f: f.write(out)
    print(f"Wrote {args.output} ({len(out)} bytes)")

def cmd_roundtrip(args):
    """Decode then re-encode and verify byte-identity."""
    with open(args.input, 'rb') as f: raw = f.read()
    magic, chunks = decode(raw)
    body = zlib.decompress(bytes(chunks[2]))
    re_encoded = encode(magic, bytes(chunks[0]), body)
    if re_encoded == raw:
        print("ROUND TRIP MATCH (byte-identical)")
    else:
        print(f"DIFFER: input={len(raw)} re={len(re_encoded)}")
        # Find first differing byte
        for i in range(min(len(raw), len(re_encoded))):
            if raw[i] != re_encoded[i]:
                print(f"  first diff @ 0x{i:x}: {raw[i]:02x} vs {re_encoded[i]:02x}")
                break

if __name__ == "__main__":
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest='cmd', required=True)
    pd = sub.add_parser('decode'); pd.add_argument('input'); pd.add_argument('--output-prefix'); pd.set_defaults(func=cmd_decode)
    pe = sub.add_parser('encode'); pe.add_argument('header'); pe.add_argument('body')
    pe.add_argument('output'); pe.add_argument('--magic', default='WTA5')
    pe.add_argument('--no-encrypt', action='store_true'); pe.add_argument('--no-compress', action='store_true')
    pe.set_defaults(func=cmd_encode)
    pr = sub.add_parser('roundtrip'); pr.add_argument('input'); pr.set_defaults(func=cmd_roundtrip)
    args = p.parse_args(); args.func(args)
