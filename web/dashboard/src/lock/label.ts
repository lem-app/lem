// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What the owner calls a passkey. It is sealed in the lock's history under one key a lock has for its
// life, which its machines give only to a browser that unlocked: whoever relays the history reads none.

import { encodeDomain, encodeStr16 } from '@lem/runtime/lem-protocol.js';
import { validateType } from '@lem/runtime/lem-wire.js';
import { SCHEMA } from '@/api/wire';
import type { OpBinding } from '@/machine/operate';
import { concat, LockError, prefixed, sha256, u32 } from './codec';
import { SEALED_NAME, type Passkey } from './statements';

const NONCE = 12;
const PADDED = 64;

export const newNamesKey = (): Uint8Array => crypto.getRandomValues(new Uint8Array(32));

export const namesKeyId = (lockId: Uint8Array, key: Uint8Array): Promise<Uint8Array> =>
  sha256(concat(encodeDomain('lem-lock-names-key-id-v1'), lockId, key));

type Key = Pick<Passkey, 'credentialId' | 'algorithm' | 'publicKey'>;

// So that a sealed name opens beside its own passkey and no other.
const labelData = (lockId: Uint8Array, p: Key): Uint8Array =>
  concat(
    encodeDomain('lem-lock-passkey-label-v1'),
    lockId,
    prefixed(p.credentialId),
    u32(p.algorithm >>> 0),
    prefixed(p.publicKey),
  );

const aes = (key: Uint8Array, use: 'encrypt' | 'decrypt') =>
  crypto.subtle.importKey('raw', new Uint8Array(key), 'AES-GCM', false, [use]);

// The names key as a machine that has Lock on gives it: under its operation secret, which it hands only to
// a browser that shows a pass. Null for one that does not open.
export async function openNamesKey(
  secret: CryptoKey,
  m: OpBinding,
  lockId: Uint8Array,
  wrapped: Uint8Array,
): Promise<Uint8Array | null> {
  const info = concat(
    encodeDomain('lem-lock-names-wrap-v1'),
    encodeStr16(m.cpOrigin),
    encodeStr16(m.machineId),
    u32(m.keyVersion),
    u32(m.epoch),
  );
  const hkdf = { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: new Uint8Array(info) };
  try {
    const key = await crypto.subtle.deriveKey(hkdf, secret, { name: 'AES-GCM', length: 256 }, false, [
      'decrypt',
    ]);
    const params = {
      name: 'AES-GCM',
      iv: new Uint8Array(wrapped.slice(0, NONCE)),
      additionalData: new Uint8Array(lockId),
    };
    return new Uint8Array(await crypto.subtle.decrypt(params, key, new Uint8Array(wrapped.slice(NONCE))));
  } catch {
    return null;
  }
}

export async function sealLabel(
  lockId: Uint8Array,
  key: Uint8Array,
  p: Key,
  name: string,
  nonce = crypto.getRandomValues(new Uint8Array(NONCE)),
): Promise<Uint8Array> {
  if (!isLabel(name)) throw new LockError('labels');
  const padded = new Uint8Array(PADDED);
  padded.set(new TextEncoder().encode(name));
  const params = { name: 'AES-GCM', iv: nonce, additionalData: labelData(lockId, p) };
  return concat(
    nonce,
    new Uint8Array(await crypto.subtle.encrypt(params, await aes(key, 'encrypt'), padded)),
  );
}

// Empty when it has no name, or one that must not be shown: no machine read it before taking it.
export async function openLabel(
  lockId: Uint8Array,
  key: Uint8Array,
  p: Pick<Passkey, 'credentialId' | 'algorithm' | 'publicKey' | 'sealedName'>,
): Promise<string> {
  const sealed = p.sealedName;
  if (sealed?.length !== SEALED_NAME) return '';
  try {
    const params = {
      name: 'AES-GCM',
      iv: sealed.slice(0, NONCE),
      additionalData: labelData(lockId, p),
    };
    const b = new Uint8Array(
      await crypto.subtle.decrypt(params, await aes(key, 'decrypt'), sealed.slice(NONCE)),
    );
    const end = b.findLastIndex((v) => v !== 0) + 1;
    const name = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(b.subarray(0, end));
    return isLabel(name) ? name : '';
  } catch {
    return '';
  }
}

// As Go's SpaceText and UnseenText.
const SPACE = /[ \u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]/u;
const UNSEEN: readonly (readonly [number, number])[] = [
  [0x034f, 0x034f],
  [0x115f, 0x1160],
  [0x17b4, 0x17b5],
  [0x180b, 0x180f],
  [0x2065, 0x2065],
  [0x206a, 0x206f],
  [0x2800, 0x2800],
  [0x3164, 0x3164],
  [0xfe00, 0xfe0f],
  [0xffa0, 0xffa0],
  [0xfff0, 0xfff8],
  [0x1bca0, 0x1bca3],
  [0x1d173, 0x1d17a],
  [0xe0080, 0xe0fff],
];

const seen = (s: string): string =>
  Array.from(s)
    .filter((c) => {
      const cp = c.codePointAt(0) ?? 0;
      return !UNSEEN.some(([from, to]) => cp >= from && cp <= to);
    })
    .join('');

export function isLabel(name: string): boolean {
  try {
    validateType(SCHEMA, 'label', name);
  } catch {
    return false;
  }
  const words = name.split(SPACE);
  return words.every((w) => w !== '') && words.some((w) => seen(w) !== '');
}

// What a person typed, as it is kept.
export const tidyLabel = (typed: string): string =>
  typed
    .normalize('NFC')
    .split(SPACE)
    .filter((w) => w !== '')
    .join(' ');

// Two names that a person would take for one.
export const sameLabel = (a: string, b: string): boolean => compared(a) === compared(b);

const compared = (name: string) => seen(tidyLabel(name)).toLowerCase();
