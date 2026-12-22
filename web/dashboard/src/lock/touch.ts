// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Asking a passkey, in the one order that is safe: check the history, touch, and see from the
// passkey itself that the history is its own lock's. Until then nothing may be stored, sent or
// trusted: the control plane can show a lock of its own with the owner's real passkey in the set,
// and a touch signs for that one as readily.

import { openChain, type Chain, type History } from './chain';
import { LockError, same } from './codec';
import { decodeSigned, getOptions, lockOf, signedStatement, type Asserted } from './passkey';
import { MAX_LIFE, verifyPass } from './state';
import { challenge, decodeFirst, encodePass } from './statements';

// navigator.credentials.get({ publicKey }), and what it answers.
export type Touch = (
  options: PublicKeyCredentialRequestOptions,
) => Promise<Asserted & Parameters<typeof lockOf>[0]>;

// A statement signed by one of this lock's passkeys. Any may answer, for only a passkey that was not
// asked for by name is sure to say which lock it is of.
export async function sign(
  lockId: Uint8Array,
  rpId: string,
  statement: Uint8Array,
  touch: Touch,
): Promise<Uint8Array> {
  const a = await touch(getOptions(rpId, await challenge(statement)));
  if (!same(lockOf(a), lockId)) throw new LockError('other-lock');
  return signedStatement(statement, a);
}

export interface Holder {
  // Who is signed in here.
  accountId: string;
  // This browser's own key, uncompressed P-256.
  browserKey: Uint8Array;
}

// The first pass of a browser that holds this chain, or its next one. now is in seconds.
export async function newPass(c: Chain, who: Holder, now: number, touch: Touch): Promise<Uint8Array> {
  const { lockId, accountId, rpId, locked, epoch } = c.state;
  if (accountId !== who.accountId) throw new LockError('other-account');
  if (!locked) throw new LockError('not-locked');
  const { browserKey } = who;
  const p = { lockId, accountId, browserKey, issuedAt: now, notAfter: now + MAX_LIFE, epoch };
  const pass = await sign(lockId, rpId, encodePass(p), touch);
  await verifyPass(c.state, pass, now);
  return pass;
}

// For a browser that knows no lock. The history says whose it is, and only the touch shows that this
// is true, so the chain is handed out after it. A browser that holds a chain extends that one.
export async function join(
  h: History,
  who: Holder,
  now: number,
  touch: Touch,
): Promise<{ chain: Chain; pass: Uint8Array }> {
  const chain = await openChain(decodeFirst(decodeSigned(h.first).statement).lockId, h);
  return { chain, pass: await newPass(chain, who, now, touch) };
}
