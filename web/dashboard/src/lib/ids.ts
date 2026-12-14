// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** A ULID (envelope ids): 48-bit time, 80 random bits, Crockford base32. */
export function ulid(now: number = Date.now()): string {
  let t = now;
  let time = '';
  for (let i = 0; i < 10; i++) {
    time = (CROCKFORD[t % 32] ?? '0') + time;
    t = Math.floor(t / 32);
  }
  const rnd = crypto.getRandomValues(new Uint8Array(16));
  let r = '';
  for (let i = 0; i < 16; i++) r += CROCKFORD[(rnd[i] ?? 0) % 32];
  return time + r;
}

/** An operation idempotency key: 16 random bytes, base64url (str16). */
export function opKey(): string {
  return encodeBase64Url(crypto.getRandomValues(new Uint8Array(16)));
}
