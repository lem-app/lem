// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Checks a passkey's assertion as a machine does, for a browser that is shown a lock's history and
// believes none of it unsigned.

import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { concat, LockError, same, sha256, text } from './codec';
import type { Signed } from './passkey';
import { challenge, ES256, type Passkey } from './statements';

export async function verifyAssertion(
  set: readonly Passkey[],
  rpId: string,
  origins: readonly string[],
  s: Signed,
): Promise<void> {
  checkClientData(s.clientData, encodeBase64Url(await challenge(s.statement)), origins);
  checkAuthData(s.authenticatorData, await sha256(text(rpId)));
  const message = concat(s.authenticatorData, await sha256(s.clientData));
  for (const p of set)
    if (same(p.credentialId, s.credentialId) && (await signed(p, message, s.signature))) return;
  throw new LockError('not-signed');
}

function checkClientData(b: Uint8Array, want: string, origins: readonly string[]) {
  const m = strictObject(b);
  if (m.type !== 'webauthn.get') throw new LockError('type');
  if (m.challenge !== want) throw new LockError('challenge');
  if (!origins.includes(m.origin as string)) throw new LockError('origin');
  if (Object.hasOwn(m, 'crossOrigin') && m.crossOrigin !== false) throw new LockError('cross-origin');
  if (Object.hasOwn(m, 'topOrigin')) throw new LockError('cross-origin');
}

const TOKEN = /"(?:[^"\\]|\\.)*"|[{}[\],:]/g;
const MAX_DEPTH = 4;
const fold = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

// One object, no member of any object in it twice in any case, and nothing around it.
function strictObject(b: Uint8Array): Record<string, unknown> {
  let source: string;
  let value: unknown;
  try {
    source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(b);
    value = JSON.parse(source);
  } catch {
    throw new LockError('client-data');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new LockError('client-data');
  // JSON.parse keeps the last of two members and says nothing. The text is JSON by now, so a string
  // right before a colon is a member's name.
  const open: Set<string>[] = [];
  let last = '';
  for (const [token] of source.matchAll(TOKEN)) {
    if (token === '{' || token === '[') {
      if (open.length === MAX_DEPTH) throw new LockError('client-data');
      open.push(new Set());
    } else if (token === '}' || token === ']') {
      open.pop();
    } else if (token === ':') {
      const name = fold(JSON.parse(last) as string);
      const names = open.at(-1);
      if (names?.has(name)) throw new LockError('client-data');
      names?.add(name);
    }
    last = token;
  }
  return value as Record<string, unknown>;
}

const PRESENT = 0x01;
const VERIFIED = 0x04;
const BACKUP_ELIGIBLE = 0x08;
const BACKED_UP = 0x10;
const ATTESTED = 0x40;
const EXTENSIONS = 0x80;
// rpIdHash ‖ flags ‖ signCount.
const LENGTH = 37;

function checkAuthData(b: Uint8Array, rpIdHash: Uint8Array) {
  if (b.length < LENGTH) throw new LockError('authenticator-data');
  const flags = b[32] ?? 0;
  if ((flags & ATTESTED) !== 0) throw new LockError('authenticator-data');
  if (((flags & EXTENSIONS) !== 0) !== b.length > LENGTH) throw new LockError('authenticator-data');
  if (!same(b.subarray(0, 32), rpIdHash)) throw new LockError('rp-id-hash');
  if ((flags & PRESENT) === 0) throw new LockError('user-present');
  if ((flags & VERIFIED) === 0) throw new LockError('user-verified');
  if ((flags & BACKED_UP) !== 0 && (flags & BACKUP_ELIGIBLE) === 0) throw new LockError('backup-state');
}

const EC = { name: 'ECDSA', namedCurve: 'P-256' };
const RSA = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };

// Throws for what is no key, which its shape alone does not show.
export async function importPasskey(p: Passkey): Promise<CryptoKey> {
  try {
    return await crypto.subtle.importKey(
      'spki',
      new Uint8Array(p.publicKey),
      p.algorithm === ES256 ? EC : RSA,
      false,
      ['verify'],
    );
  } catch {
    throw new LockError('public-key');
  }
}

async function signed(p: Passkey, message: Uint8Array, signature: Uint8Array): Promise<boolean> {
  const key = await importPasskey(p);
  const m = new Uint8Array(message);
  if (p.algorithm !== ES256) return crypto.subtle.verify(RSA.name, key, new Uint8Array(signature), m);
  const raw = fromDer(signature);
  return raw !== null && crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, raw, m);
}

// An authenticator writes r and s as a DER sequence of two integers; WebCrypto takes 32 bytes of
// each. null for any other bytes, a second way to write the same numbers included. What runs past
// the end does not end there, and a length above 127 cannot hold two such short numbers.
function fromDer(b: Uint8Array): Uint8Array<ArrayBuffer> | null {
  if (b[0] !== 0x30 || b[1] !== b.length - 2) return null;
  const out = new Uint8Array(64);
  let at = 2;
  for (const end of [32, 64]) {
    const n = b[at + 1] ?? 0;
    let v = b.subarray(at + 2, at + 2 + n);
    if (b[at] !== 0x02) return null;
    at += 2 + n;
    const [first = 0, second = 0] = v;
    if (first > 0x7f) return null;
    if (first === 0 && n > 1) {
      if (second < 0x80) return null;
      v = v.subarray(1);
    }
    if (v.length > 32) return null;
    out.set(v, end - v.length);
  }
  return at === b.length ? out : null;
}
