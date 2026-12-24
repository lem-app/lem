// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What a passkey signs for Lock: a pass for one browser's key, or a change to the set of passkeys
// itself. And what nothing signs: the state a machine holds, and the first it is given.

import { encodeDomain, validateOrigin } from '@lem/runtime/lem-protocol.js';
import { concat, isId, LockError, prefixed, Reader, same, sha256, text, u32, u64 } from './codec';

export const ES256 = -7;
export const RS256 = -257;

export interface Passkey {
  credentialId: Uint8Array;
  // A COSE algorithm identifier: ES256 or RS256.
  algorithm: number;
  // SubjectPublicKeyInfo, as getPublicKey() returns it.
  publicKey: Uint8Array;
  // Unix seconds, like every time here.
  addedAt: number;
  // Labels as the browser reported them, never decided on: which kind of authenticator (16 bytes, all
  // zeros when unknown), and whether the passkey can be synced to other devices.
  aaguid: Uint8Array;
  syncable: boolean;
  // Only where the statement has a names key: how a browser may reach it, as the bits of TRANSPORTS,
  // and its name as sealLabel leaves it, empty for none.
  transports?: number;
  sealedName?: Uint8Array;
}

// The longest a pass lasts in a browser the person does not trust.
export const SHORT_LIFE = 12 * 60 * 60;

export interface Pass {
  lockId: Uint8Array;
  accountId: string;
  // Uncompressed P-256, as WebCrypto exports it raw.
  browserKey: Uint8Array;
  issuedAt: number;
  notAfter: number;
  // The state's when it was signed.
  epoch: Uint8Array;
}

// Everything a machine holds about Lock at one moment: a change and a state each say a whole one.
export interface Trust {
  // The hash of a key made for this alone, each time Lock is turned on.
  lockId: Uint8Array;
  accountId: string;
  seq: number;
  // 32 random bytes, and other ones end every pass made for these. The first state's are the lock ID.
  epoch: Uint8Array;
  // The head of the state before; zeros for the first of all.
  prev: Uint8Array;
  locked: boolean;
  rpId: string;
  origins: readonly string[];
  passkeys: readonly Passkey[];
  // Of the key that seals the passkeys' names. The first version of a statement has none.
  namesKeyId?: Uint8Array;
}

const MAX_PASSKEYS = 8;
const MAX_ORIGINS = 8;

function account(s: string): Uint8Array {
  if (!isId(s)) throw new LockError('account-id');
  return prefixed(text(s));
}

const NONE = new Uint8Array(0);
const isZero = (b: Uint8Array) => b.every((v) => v === 0);

function lock(id: Uint8Array): Uint8Array {
  if (id.length !== 32 || isZero(id)) throw new LockError('lock-id');
  return id;
}

function era(epoch: Uint8Array): Uint8Array {
  if (epoch.length !== 32 || isZero(epoch)) throw new LockError('epoch');
  return epoch;
}

function time(n: number): Uint8Array {
  if (!Number.isSafeInteger(n) || n < 0) throw new LockError('number');
  return u64(n);
}

function count(n: number): Uint8Array {
  if (!Number.isInteger(n) || n < 1 || n > 0xffffffff) throw new LockError('number');
  return u32(n);
}

const startsWith = (b: Uint8Array, prefix: readonly number[], at = 0) =>
  prefix.every((v, i) => b[at + i] === v);

// SubjectPublicKeyInfo up to an uncompressed P-256 point.
const P256_SPKI = [
  0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a, 0x86, 0x48,
  0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00, 0x04,
];
// SubjectPublicKeyInfo's algorithm for RSA, after an outer length of two bytes.
const RSA_ALGORITHM = [
  0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
];

// The modulus's size, or 0 for any bytes that are not the one encoding of an RSA key with an odd
// modulus and the exponent 65537, or for one far below 2048 bits. From about 2048 bits every length
// before the modulus takes two bytes, so all but the modulus follows from how long the whole is.
function rsaBits(b: Uint8Array): number {
  const n = b.length;
  const to = (at: number) => [0x82, (n - at) >> 8, (n - at) & 0xff];
  const before = [0x30, ...to(4), ...RSA_ALGORITHM, 0x03, ...to(23), 0x00, 0x30, ...to(28), 0x02, ...to(37)];
  if (!startsWith(b, before) || !startsWith(b, [0x02, 0x03, 0x01, 0x00, 0x01], n - 5)) return 0;
  const [first = 0, second = 0] = b.subarray(32);
  // Negative, or with a zero in front that is not needed.
  if (first > 0x7f || (first === 0 && second < 0x80)) return 0;
  if (((b[n - 6] ?? 0) & 1) === 0) return 0;
  return (n - 37) * 8 - Math.clz32(first) + 24;
}

// The key's shape, so that a passkey the machines would refuse is refused where it is made. The
// machines alone check that it is a key.
function checkKey(p: Passkey) {
  if (p.algorithm === ES256) {
    if (p.publicKey.length !== 91 || !startsWith(p.publicKey, P256_SPKI)) throw new LockError('public-key');
  } else if (p.algorithm === RS256) {
    const bits = rsaBits(p.publicKey);
    if (bits < 2048 || bits > 4096) throw new LockError('public-key');
  } else {
    throw new LockError('algorithm');
  }
}

export const TRANSPORTS = ['usb', 'nfc', 'ble', 'smart-card', 'hybrid', 'internal'] as const;
export const SEALED_NAME = 92;

export function checkPasskey(p: Passkey) {
  if (p.credentialId.length < 16 || p.credentialId.length > 1023) throw new LockError('passkeys');
  if (p.aaguid.length !== 16) throw new LockError('passkeys');
  const { transports = 0, sealedName = NONE } = p;
  if (!Number.isInteger(transports) || transports < 0 || transports >= 1 << TRANSPORTS.length)
    throw new LockError('passkeys');
  if (sealedName.length !== 0 && sealedName.length !== SEALED_NAME) throw new LockError('passkeys');
  time(p.addedAt);
  checkKey(p);
}

// The longest whose own https origin is still within 255 characters.
const MAX_RP_ID = 247;
const RP_ID = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

function checkOrigin(origin: string, rpId: string) {
  try {
    validateOrigin(origin);
  } catch {
    throw new LockError('origins');
  }
  const host = origin.slice('https://'.length).replace(/:.*$/, '');
  if (host !== rpId && !host.endsWith(`.${rpId}`)) throw new LockError('origins');
}

type Set = Pick<Trust, 'rpId' | 'origins' | 'passkeys' | 'namesKeyId'>;

function encodeSet(f: Set): Uint8Array {
  if (f.rpId.length > MAX_RP_ID || !RP_ID.test(f.rpId)) throw new LockError('rp-id');
  if (f.origins.length < 1 || f.origins.length > MAX_ORIGINS) throw new LockError('origins');
  if (new Set(f.origins).size !== f.origins.length) throw new LockError('origins');
  for (const o of f.origins) checkOrigin(o, f.rpId);
  if (f.passkeys.length < 1 || f.passkeys.length > MAX_PASSKEYS) throw new LockError('passkeys');
  f.passkeys.forEach((p, i) => {
    checkPasskey(p);
    for (const q of f.passkeys.slice(0, i))
      if (same(p.credentialId, q.credentialId) || same(p.publicKey, q.publicKey))
        throw new LockError('passkeys');
  });
  const { namesKeyId } = f;
  if (namesKeyId) {
    if (namesKeyId.length !== 32 || isZero(namesKeyId)) throw new LockError('names-key');
  } else if (f.passkeys.some((p) => p.transports || p.sealedName?.length)) throw new LockError('names-key');
  return concat(
    prefixed(text(f.rpId)),
    Uint8Array.of(f.origins.length),
    ...f.origins.map((o) => prefixed(text(o))),
    Uint8Array.of(f.passkeys.length),
    ...f.passkeys.map((p) =>
      concat(
        prefixed(p.credentialId),
        u32(p.algorithm >>> 0),
        prefixed(p.publicKey),
        u64(p.addedAt),
        p.aaguid,
        Uint8Array.of(p.syncable ? 1 : 0),
        ...(namesKeyId ? [Uint8Array.of(p.transports ?? 0), prefixed(p.sealedName ?? NONE)] : []),
      ),
    ),
    namesKeyId ?? NONE,
  );
}

// The first state, 1,024 changes, and 256 that only take away.
const MAX_SEQ = 1 + 1024 + 256;

type Kind = 'lem-lock-first' | 'lem-lock-change' | 'lem-lock-state';

const domain = (kind: Kind, named: boolean) => encodeDomain(`${kind}-${named ? 'v2' : 'v1'}`);

function encode(kind: Kind, f: Trust): Uint8Array {
  const id = lock(f.lockId);
  const accountId = account(f.accountId);
  const seq = count(f.seq);
  if (f.seq > MAX_SEQ) throw new LockError('number');
  const epoch = era(f.epoch);
  if (f.seq === 1 && !same(epoch, id)) throw new LockError('epoch');
  if (f.prev.length !== 32 || (f.seq === 1) !== isZero(f.prev)) throw new LockError('previous');
  return concat(
    domain(kind, f.namesKeyId !== undefined),
    id,
    accountId,
    seq,
    epoch,
    f.prev,
    Uint8Array.of(f.locked ? 1 : 0),
    encodeSet(f),
  );
}

export function encodePass(p: Pass): Uint8Array {
  const lockId = lock(p.lockId);
  const id = account(p.accountId);
  if (p.browserKey.length !== 65 || p.browserKey[0] !== 4) throw new LockError('browser-key');
  return concat(
    encodeDomain('lem-lock-pass-v1'),
    lockId,
    id,
    prefixed(p.browserKey),
    time(p.issuedAt),
    time(p.notAfter),
    era(p.epoch),
  );
}

// What turning Lock on signs, with the new passkey: the state every machine starts from, and this
// browser's pass.
export interface First extends Set {
  lockId: Uint8Array;
  accountId: string;
  pass: Pass;
}

export const encodeFirst = (f: First): Uint8Array =>
  concat(
    domain('lem-lock-first', f.namesKeyId !== undefined),
    lock(f.lockId),
    account(f.accountId),
    encodeSet(f),
    prefixed(encodePass(f.pass)),
  );

// The state it makes.
export const firstState = ({
  lockId,
  accountId,
  rpId,
  origins,
  passkeys,
  namesKeyId,
}: Omit<First, 'pass'>): Trust => ({
  lockId,
  accountId,
  seq: 1,
  epoch: lockId,
  prev: new Uint8Array(32),
  locked: true,
  rpId,
  origins,
  passkeys,
  ...(namesKeyId ? { namesKeyId } : {}),
});

export const encodeState = (s: Trust): Uint8Array => encode('lem-lock-state', s);

// A change is the whole state that follows, its prev the head of the one the person was shown.
export const encodeChange = (c: Trust): Uint8Array => encode('lem-lock-change', c);

// One touch for a change and the pass of the browser that asks for it, valid once the change is made.
export const encodeChangeWithPass = (c: Trust, p: Pass): Uint8Array =>
  concat(encodeDomain('lem-lock-change-with-pass-v1'), prefixed(encodeChange(c)), prefixed(encodePass(p)));

const MAX_STATEMENT = 16 * 1024;

function reader(b: Uint8Array): Reader {
  if (b.length > MAX_STATEMENT) throw new LockError('size');
  return new Reader(b);
}

// Whether it is of the version with names.
function version(r: Reader, kind: Kind): boolean {
  if (r.isTag(domain(kind, true))) return true;
  r.tag(domain(kind, false));
  return false;
}

function readSet(r: Reader, named: boolean): Set {
  const rpId = r.text();
  const origins = Array.from({ length: r.u8() }, () => r.text());
  const passkeys = Array.from({ length: r.u8() }, () => ({
    credentialId: r.bytes(),
    algorithm: r.u32() | 0,
    publicKey: r.bytes(),
    addedAt: r.u64(),
    aaguid: r.take(16),
    syncable: r.flag(),
    ...(named ? { transports: r.u8(), sealedName: r.bytes() } : {}),
  }));
  return { rpId, origins, passkeys, ...(named ? { namesKeyId: r.take(32) } : {}) };
}

// Each decoder refuses what the encoder would, by encoding what it read.
export function decodePass(b: Uint8Array): Pass {
  const r = reader(b);
  r.tag(encodeDomain('lem-lock-pass-v1'));
  const p: Pass = {
    lockId: r.take(32),
    accountId: r.text(),
    browserKey: r.bytes(),
    issuedAt: r.u64(),
    notAfter: r.u64(),
    epoch: r.take(32),
  };
  r.done();
  encodePass(p);
  return p;
}

function decodeTrust(kind: Kind, b: Uint8Array): Trust {
  const r = reader(b);
  const named = version(r, kind);
  const t: Trust = {
    lockId: r.take(32),
    accountId: r.text(),
    seq: r.u32(),
    epoch: r.take(32),
    prev: r.take(32),
    locked: r.flag(),
    ...readSet(r, named),
  };
  r.done();
  encode(kind, t);
  return t;
}

export const decodeChange = (b: Uint8Array): Trust => decodeTrust('lem-lock-change', b);
export const decodeTrustState = (b: Uint8Array): Trust => decodeTrust('lem-lock-state', b);

export function decodeFirst(b: Uint8Array): First {
  const r = reader(b);
  const named = version(r, 'lem-lock-first');
  const state = { lockId: r.take(32), accountId: r.text(), ...readSet(r, named) };
  const pass = r.bytes();
  r.done();
  encode('lem-lock-state', firstState(state));
  return { ...state, pass: decodePass(pass) };
}

export function decodeChangeWithPass(b: Uint8Array): { change: Trust; pass: Pass } {
  const r = reader(b);
  r.tag(encodeDomain('lem-lock-change-with-pass-v1'));
  const change = r.bytes();
  const pass = r.bytes();
  r.done();
  return { change: decodeChange(change), pass: decodePass(pass) };
}

export const isChangeWithPass = (b: Uint8Array): boolean =>
  new Reader(b).isTag(encodeDomain('lem-lock-change-with-pass-v1'));

// The pass a statement is or carries.
export function passIn(b: Uint8Array): Pass {
  if (isChangeWithPass(b)) return decodeChangeWithPass(b).pass;
  if ([true, false].some((named) => new Reader(b).isTag(domain('lem-lock-first', named))))
    return decodeFirst(b).pass;
  return decodePass(b);
}

// Names a state and every one before it.
export async function head(s: Trust): Promise<Uint8Array> {
  return sha256(concat(encodeDomain('lem-lock-head-v1'), encodeState(s)));
}

// What the passkey signs for an encoded pass or change.
export const challenge = (statement: Uint8Array): Promise<Uint8Array> => sha256(statement);
