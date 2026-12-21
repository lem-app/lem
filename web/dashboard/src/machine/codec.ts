// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The byte strings this page seals, opens or authenticates for a machine. Each must match the
// engine's encoder byte for byte.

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

// Text a person reads as a name: no control characters, and short enough for one terminal line.
export function isNameText(s: string, maxBytes = 64): boolean {
  const n = new TextEncoder().encode(s).length;
  // Format characters (bidi overrides and isolates, zero-width marks) would make a name read as
  // another.
  // eslint-disable-next-line no-control-regex
  return n >= 1 && n <= maxBytes && !/[\u0000-\u001f\u007f-\u009f]|\p{Cf}/u.test(s);
}

// This browser's name for itself, from what it says it is: the machine's terminal names who added
// it. Only a label: nothing is decided on it.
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
