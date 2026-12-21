// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The byte strings this browser signs or authenticates. Each must match the engine's encoder byte
// for byte: a single differing byte is a proof the engine refuses.

import { encodeDomain, encodeStr16, validateOrigin } from '@lem/runtime/lem-protocol.js';

export const ZERO32 = new Uint8Array(32);

export function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function u16(n: number): Uint8Array {
  if (!Number.isInteger(n) || n < 0 || n > 0xffff) throw new Error('u16 out of range');
  return Uint8Array.of(n >> 8, n & 0xff);
}

export function u32(n: number): Uint8Array {
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw new Error('u32 out of range');
  return Uint8Array.of(n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);
}

export function u64(n: number): Uint8Array {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('u64 out of range');
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(n));
  return out;
}

export function ascii(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c > 0x7f) throw new Error('not ASCII');
    out[i] = c;
  }
  return out;
}

export function exact(b: Uint8Array, n: number, what: string): Uint8Array {
  if (b.length !== n) throw new Error(`${what}: ${b.length} bytes, want ${n}`);
  return b;
}

export async function sha256(b: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', b));
}

export interface DeviceProofFields {
  cpOrigin: string;
  cid: string;
  machineId: string;
  keyVersion: number;
  permitHash: Uint8Array;
  res: string;
  act: 'terminal.attach' | 'app.open';
  fpH: Uint8Array;
  fpB: Uint8Array;
  dk: Uint8Array;
  rosterSeq: number;
  head: Uint8Array;
}

export function deviceProofMessage(f: DeviceProofFields): Uint8Array {
  validateOrigin(f.cpOrigin);
  if (!Number.isInteger(f.keyVersion) || f.keyVersion < 1) throw new Error('key_version below 1');
  return concat([
    encodeDomain('lem-connect-device-v1'),
    encodeStr16(f.cpOrigin),
    encodeStr16(f.cid),
    encodeStr16(f.machineId),
    u32(f.keyVersion),
    exact(f.permitHash, 32, 'permit hash'),
    encodeStr16(f.res),
    encodeStr16(f.act),
    Uint8Array.of(0x01),
    exact(f.fpH, 32, 'fp_H'),
    Uint8Array.of(0x01),
    exact(f.fpB, 32, 'fp_B'),
    exact(f.dk, 32, 'dk'),
    u32(f.rosterSeq),
    exact(f.head, 32, 'roster head'),
  ]);
}

export interface DelegationFields {
  cpOrigin: string;
  tOrigin: string;
  binding: Uint8Array;
  machineId: string;
  res: string;
  notAfterMs: number;
  dk: Uint8Array;
  rosterSeq: number;
  head: Uint8Array;
}

// What a browser signs to let a resource's own tab, at another origin and so without this
// browser's key, prove for that one resource on that one machine with a key of its own. binding
// names the tab's key and its open's secret; the machine rebuilds it from what the tab shows it.
export function delegationMessage(f: DelegationFields): Uint8Array {
  validateOrigin(f.cpOrigin);
  validateOrigin(f.tOrigin);
  return concat([
    encodeDomain('lem-device-delegate-v1'),
    encodeStr16(f.cpOrigin),
    encodeStr16(f.tOrigin),
    exact(f.binding, 32, 'binding'),
    encodeStr16(f.machineId),
    encodeStr16(f.res),
    u64(f.notAfterMs),
    exact(f.dk, 32, 'dk'),
    u32(f.rosterSeq),
    exact(f.head, 32, 'roster head'),
  ]);
}

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

// What a person compares between this page and a terminal: the first 60 bits of dk.
export function keyFingerprint(dk: Uint8Array): string {
  let s = '';
  let acc = 0;
  let bits = 0;
  for (const b of dk.subarray(0, 8)) {
    acc = ((acc << 8) | b) & 0xffff;
    bits += 8;
    while (bits >= 5 && s.length < 12) {
      bits -= 5;
      s += B32[(acc >> bits) & 31];
    }
  }
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}`;
}

// Text a person reads as a name: no control characters, and short enough for one terminal line.
export function isNameText(s: string, maxBytes = 64): boolean {
  const n = new TextEncoder().encode(s).length;
  // Format characters (bidi overrides and isolates, zero-width marks) would make a name read as
  // another.
  // eslint-disable-next-line no-control-regex
  return n >= 1 && n <= maxBytes && !/[\u0000-\u001f\u007f-\u009f]|\p{Cf}/u.test(s);
}

// This browser's name for itself, from what it says it is. Only a label for the person approving
// in a terminal: nothing is decided on it.
export function browserName(ua: string): string {
  const browser = /Edg(e|A|iOS)?\//.test(ua)
    ? 'Edge'
    : /OPR\/|Opera/.test(ua)
      ? 'Opera'
      : /Firefox\/|FxiOS\//.test(ua)
        ? 'Firefox'
        : /Chrome\/|CriOS\/|Chromium\//.test(ua)
          ? 'Chrome'
          : /Safari\//.test(ua)
            ? 'Safari'
            : 'Browser';
  const os = /iPhone|iPod/.test(ua)
    ? 'iPhone'
    : /iPad/.test(ua)
      ? 'iPad'
      : /Android/.test(ua)
        ? 'Android'
        : /CrOS/.test(ua)
          ? 'ChromeOS'
          : /Windows/.test(ua)
            ? 'Windows'
            : /Mac OS X|Macintosh/.test(ua)
              ? 'macOS'
              : /Linux/.test(ua)
                ? 'Linux'
                : null;
  return os === null ? browser : `${browser} on ${os}`;
}

// M_ack: a machine's word, under its own key, on the roster head it holds under root, after pn
// replacements of its roster by lem approve --replace.
export function rosterAckMessage(
  machineId: string,
  kv: number,
  pn: number,
  root: Uint8Array,
  seq: number,
  hash: Uint8Array,
): Uint8Array {
  return concat([
    encodeDomain('lem-roster-ack-v1'),
    encodeStr16(machineId),
    u32(kv),
    u32(pn),
    exact(root, 32, 'root'),
    u32(seq),
    exact(hash, 32, 'rh'),
  ]);
}

// The P-256 group order and half of it, big-endian.
const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const P256_HALF_N = P256_N >> 1n;

const bigOf = (b: Uint8Array): bigint => b.reduce((n, x) => (n << 8n) | BigInt(x), 0n);

// Whether a 64-byte P1363 signature has the low s every P-256 signature of the protocol carries:
// (r, s) and (r, n−s) both verify, and only one may be taken, or anyone could make a second.
export function isLowS(sig: Uint8Array): boolean {
  return sig.length === 64 && bigOf(sig.subarray(32)) <= P256_HALF_N;
}

// The low-s form of a 64-byte P1363 signature, as WebCrypto gives either.
export function lowS(sig: Uint8Array): Uint8Array {
  const out = sig.slice();
  if (sig.length !== 64 || isLowS(sig)) return out;
  let s = P256_N - bigOf(sig.subarray(32));
  for (let i = 63; i >= 32; i--) {
    out[i] = Number(s & 0xffn);
    s >>= 8n;
  }
  return out;
}
