// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The byte strings Lock signs, stores and sends. Each must match the engine's encoder byte for
// byte; protocol/lock-corpus-v1.json holds both to it.

export type Refusal =
  | 'size'
  | 'encoding'
  | 'kind'
  // The browser's own: a kind it knows, in a version from after this page.
  | 'newer'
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
  | 'names-key'
  | 'machines'
  | 'binding'
  | 'client-data'
  | 'type'
  | 'challenge'
  | 'origin'
  | 'cross-origin'
  | 'authenticator-data'
  | 'rp-id-hash'
  | 'user-present'
  | 'user-verified'
  | 'backup-state'
  | 'not-signed'
  | 'not-locked'
  | 'other-account'
  | 'other-lock'
  | 'genesis'
  | 'head'
  | 'chain-full'
  | 'labels'
  | 'rp-id-changed'
  | 'epoch'
  | 'sequence'
  | 'fork'
  | 'lifetime'
  | 'issued-ahead'
  | 'expired'
  // The browser's own: this machine had another key when this browser last knew it.
  // Also: the passkey touched is of another lock, such as one that was turned off.
  | 'other-passkey'
  | 'unsaid'
  // Also: the edit leaves none of the present passkeys, so nobody could sign it and stay.
  | 'no-passkey-stays';

// Thrown for a value the engine would refuse too, under the same code.
export class LockError extends Error {
  constructor(readonly code: Refusal) {
    super(`lock: refused: ${code}`);
  }
}

// A statement begins with its kind and version, as in lem-lock-change-v1, and a zero byte.
function versionOf(b: Uint8Array): { kind: string; version: number } {
  const tag = String.fromCharCode(...b.subarray(0, Math.max(b.subarray(0, 64).indexOf(0), 0)));
  const at = tag.lastIndexOf('-v');
  return { kind: tag.slice(0, at), version: Number(tag.slice(at + 2)) };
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

// Reads the shape alone; whoever decodes checks the values. Views, not copies: what is
// kept after the call has to be read from bytes that are the reader's own.
export class Reader {
  private at = 0;
  constructor(private readonly b: Uint8Array) {}

  take(n: number): Uint8Array {
    if (this.b.length - this.at < n) throw new LockError('encoding');
    this.at += n;
    return this.b.subarray(this.at - n, this.at);
  }

  // Leaves the reader where it was when the tag is another.
  isTag(domain: Uint8Array): boolean {
    if (!same(this.b.subarray(this.at, this.at + domain.length), domain)) return false;
    this.at += domain.length;
    return true;
  }

  tag(domain: Uint8Array): void {
    if (this.isTag(domain)) return;
    const [want, got] = [versionOf(domain), versionOf(this.b.subarray(this.at))];
    throw new LockError(got.kind === want.kind && got.version > want.version ? 'newer' : 'kind');
  }

  u8 = (): number => this.take(1)[0] ?? 0;
  u32 = (): number => this.view(4).getUint32(0);
  // Above 2^53 the number is not exact, and no longer a safe integer, which every check wants.
  u64 = (): number => Number(this.view(8).getBigUint64(0));
  bytes = (): Uint8Array => this.take(this.view(2).getUint16(0));
  // One character for each byte, so that nothing outside ASCII passes for something inside.
  text = (): string => String.fromCharCode(...this.bytes());

  flag(): boolean {
    const v = this.u8();
    if (v > 1) throw new LockError('encoding');
    return v === 1;
  }

  done(): void {
    if (this.at !== this.b.length) throw new LockError('encoding');
  }

  private view(n: number): DataView {
    const b = this.take(n);
    return new DataView(b.buffer, b.byteOffset, n);
  }
}
