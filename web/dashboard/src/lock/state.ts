// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What a lock is now, worked out from what its passkeys signed. The rules are the machines' own, so a
// browser that is shown a lock's history believes what a machine would, and no more.

import { encodeDomain } from '@lem/runtime/lem-protocol.js';
import { importPasskey, verifyAssertion } from './assertion';
import { concat, LockError, same, sha256 } from './codec';
import { decodeSigned, type Signed } from './passkey';
import { importBrowserKey, verifyBrowser } from './proof';
import {
  challenge,
  decodeChange,
  decodeChangeWithPass,
  decodeFirst,
  decodeTrustState,
  firstState,
  head,
  isChangeWithPass,
  passIn,
  type Pass,
  type Passkey,
  type Trust,
} from './statements';

declare const verified: unique symbol;
// Only the functions here make one: a Trust somebody wrote down is not a State.
export type State = Trust & { readonly [verified]: true };

async function state(t: Trust): Promise<State> {
  for (const p of t.passkeys) await importPasskey(p);
  return t as State;
}

// Only for what this browser stored itself: the encoding carries no signature.
export const decodeState = (b: Uint8Array): Promise<State> => state(decodeTrustState(new Uint8Array(b)));

const checkSigned = (s: State, signed: Signed) => verifyAssertion(s.passkeys, s.rpId, s.origins, signed);

function checkMine(s: State, t: Pick<Trust, 'accountId' | 'lockId'>) {
  if (t.accountId !== s.accountId) throw new LockError('other-account');
  if (!same(t.lockId, s.lockId)) throw new LockError('other-lock');
}

// The state a lock began with. The lock ID comes from this browser's passkey or from what it already
// held: together with the genesis it leaves room for one first state only, and whoever shows the
// history cannot write another.
export async function start(lockId: Uint8Array, first: Uint8Array, genesis: Uint8Array): Promise<State> {
  const signed = decodeSigned(first);
  const f = decodeFirst(signed.statement);
  if (!same(f.lockId, lockId)) throw new LockError('other-lock');
  await checkGenesis(f.lockId, signed.statement, genesis);
  const s = await state(firstState(f));
  await passOf(s, signed);
  return s;
}

async function checkGenesis(lockId: Uint8Array, first: Uint8Array, genesis: Uint8Array) {
  const key = genesis.subarray(0, 65);
  if (!same(await lockIdOf(key), lockId)) throw new LockError('genesis');
  if (!(await verifyBrowser(key, await genesisMessage(first), genesis.subarray(65))))
    throw new LockError('genesis');
}

export const lockIdOf = (key: Uint8Array): Promise<Uint8Array> =>
  sha256(concat(encodeDomain('lem-lock-id-v1'), key));

export const genesisMessage = async (first: Uint8Array): Promise<Uint8Array> =>
  concat(encodeDomain('lem-lock-genesis-v1'), await challenge(first));

export async function apply(s: State, change: Uint8Array): Promise<State> {
  const signed = decodeSigned(change);
  await checkSigned(s, signed);
  const both = isChangeWithPass(signed.statement);
  const c = both ? decodeChangeWithPass(signed.statement).change : decodeChange(signed.statement);
  checkMine(s, c);
  if (!s.locked) throw new LockError('not-locked');
  if (!same(c.prev, await head(s))) throw new LockError('head');
  if (c.seq !== s.seq + 1) throw new LockError('sequence');
  // What was given out under a passkey must not outlast it, nor come back with it.
  if (same(c.epoch, s.epoch) && !keepsAll(s, c.passkeys)) throw new LockError('epoch');
  if (c.rpId !== s.rpId) throw new LockError('rp-id-changed');
  checkNames(s, c);
  if (!roomFor(s, c)) throw new LockError('chain-full');
  const next = await state(c);
  // Its times are left out: a change is still wanted once the pass signed with it is over.
  if (both) await passOf(next, signed);
  return next;
}

// A lock never goes back to statements without names, under another names key no passkey keeps the
// sealed name it had, and what a person tells a passkey by besides its name does not change with it.
function checkNames(s: Trust, next: Trust) {
  if (!next.namesKeyId) {
    if (s.namesKeyId) throw new LockError('kind');
    return;
  }
  const another = !same(next.namesKeyId, s.namesKeyId ?? NONE);
  for (const p of s.passkeys) {
    const q = next.passkeys.find((x) => sameKey(p, x));
    if (q === undefined) continue;
    if (!sameFacts(p, q)) throw new LockError('labels');
    if (another && q.sealedName?.length && same(q.sealedName, p.sealedName ?? NONE))
      throw new LockError('names-key');
  }
}

const FULL = 1 + 1024;
const LAST = FULL + 256;

// At the end of a chain there is room only for what takes away.
function roomFor(s: Trust, next: Trust): boolean {
  if (next.seq <= FULL) return true;
  if (next.seq === LAST) return !next.locked;
  if (next.locked && same(next.epoch, s.epoch)) return false;
  if (!same(next.namesKeyId ?? NONE, s.namesKeyId ?? NONE)) return false;
  if (next.origins.length !== s.origins.length || next.origins.some((o, i) => o !== s.origins[i]))
    return false;
  return next.passkeys.every((p) => s.passkeys.some((q) => samePasskey(p, q)));
}

// Whether each passkey is still in the next set, with the key it had. Labels may differ.
export const keepsAll = (s: Pick<Trust, 'passkeys'>, next: readonly Passkey[]): boolean =>
  s.passkeys.every((p) => next.some((q) => sameKey(p, q)));

export const sameKey = (p: Passkey, q: Passkey) =>
  same(p.credentialId, q.credentialId) && p.algorithm === q.algorithm && same(p.publicKey, q.publicKey);

const sameFacts = (p: Passkey, q: Passkey) =>
  p.addedAt === q.addedAt && same(p.aaguid, q.aaguid) && p.syncable === q.syncable;

const NONE = new Uint8Array(0);

const samePasskey = (p: Passkey, q: Passkey) =>
  sameKey(p, q) &&
  sameFacts(p, q) &&
  (p.transports ?? 0) === (q.transports ?? 0) &&
  same(p.sealedName ?? NONE, q.sealedName ?? NONE);

export const MAX_LIFE = 30 * 24 * 60 * 60;
const MAX_AHEAD = 2 * 60;

// Everything about a pass but the clock.
async function passOf(s: State, signed: Signed): Promise<Pass> {
  await checkSigned(s, signed);
  if (!s.locked) throw new LockError('not-locked');
  const p = passIn(signed.statement);
  await importBrowserKey(p.browserKey);
  checkMine(s, p);
  if (!same(p.epoch, s.epoch)) throw new LockError('epoch');
  const life = p.notAfter - p.issuedAt;
  if (life <= 0 || life > MAX_LIFE) throw new LockError('lifetime');
  return p;
}

// now is in seconds. What it returns holds for now and this state alone. A pass signed with
// a Change that was dropped counts here only if that Change left the epoch as it was.
export async function verifyPass(s: State, pass: Uint8Array, now: number): Promise<Pass> {
  const p = await passOf(s, decodeSigned(pass));
  // Written so that a clock that is no number refuses.
  if (!(p.issuedAt <= now + MAX_AHEAD)) throw new LockError('issued-ahead');
  if (!(now < p.notAfter)) throw new LockError('expired');
  return p;
}
