// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The byte strings Lock signs, stores and sends. Each must match the engine's encoder byte for
// byte; protocol/lock-corpus-v1.json holds both to it.

export type Refusal =
  | 'size'
  | 'lock-id'
  | 'account-id'
  | 'number'
  | 'previous'
  | 'rp-id'
  | 'origins'
  | 'passkeys'
  | 'algorithm'
  | 'public-key'
  | 'browser-key'
  | 'binding';

// Thrown for a value the engine would refuse too, under the same code.
export class LockError extends Error {
  constructor(readonly code: Refusal) {
    super(`lock: refused: ${code}`);
  }
}

export function concat(...parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function u32(n: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n);
  return out;
}

export function u64(n: number): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(n));
  return out;
}

export const text = (s: string): Uint8Array => new TextEncoder().encode(s);

// The length in two bytes, then the bytes.
export function prefixed(b: Uint8Array): Uint8Array {
  if (b.length > 0xffff) throw new LockError('size');
  return concat(Uint8Array.of(b.length >> 8, b.length & 0xff), b);
}

// What every ID here is.
export const isId = (s: string): boolean => /^[\x21-\x7e]{1,255}$/.test(s);

export function same(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

export async function sha256(b: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', b));
}
