// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Asking a passkey, in the one order that is safe: check the history, touch, and see from the
// passkey itself that the history is its own lock's. Until then nothing may be stored, sent or
// trusted: the control plane can show a lock of its own with the owner's real passkey in the set,
// and a touch signs for that one as readily.

import { edited, extend, openChain, type Chain, type Edit, type History } from './chain';
import { LockError, same } from './codec';
import { decodeSigned, getOptions, lockOf, signedStatement, type Asserted } from './passkey';
import { MAX_LIFE, verifyPass, type State } from './state';
import {
  challenge,
  decodeFirst,
  encodeChange,
  encodeChangeWithPass,
  encodePass,
  type Pass,
} from './statements';

// navigator.credentials.get({ publicKey }), and what it answers.
export type Touch = (
  options: PublicKeyCredentialRequestOptions,
) => Promise<Asserted & Parameters<typeof lockOf>[0]>;

// A statement signed by one of this lock's passkeys. Any may answer, for only a passkey that was not
// asked for by name is sure to say which lock it is of. other-passkey: the person chose one of another lock, such as one
// they turned off, and may try again with another.
export async function sign(
  lockId: Uint8Array,
  rpId: string,
  statement: Uint8Array,
  touch: Touch,
): Promise<Uint8Array> {
  const a = await touch(getOptions(rpId, await challenge(statement)));
  if (!same(lockOf(a), lockId)) throw new LockError('other-passkey');
  return signedStatement(statement, a);
}

export interface Holder {
  // Who is signed in here.
  accountId: string;
  // This browser's own key, uncompressed P-256.
  browserKey: Uint8Array;
}

const passFor = (s: Pick<State, 'lockId' | 'accountId' | 'epoch'>, who: Holder, from: number): Pass => ({
  lockId: s.lockId,
  accountId: s.accountId,
  browserKey: who.browserKey,
  issuedAt: from,
  notAfter: from + MAX_LIFE,
  epoch: s.epoch,
});

function checkHolder(s: State, who: Holder) {
  if (s.accountId !== who.accountId) throw new LockError('other-account');
  if (!s.locked) throw new LockError('not-locked');
}

// The first pass of a browser that holds this chain, or its next one. from is in whole Unix seconds.
// A machine refuses a pass from more than two minutes ahead of its own clock, so give a time a few
// minutes ago: a browser whose clock is that much fast is then not refused everywhere.
export async function newPass(c: Chain, who: Holder, from: number, touch: Touch): Promise<Uint8Array> {
  checkHolder(c.state, who);
  const { lockId, rpId } = c.state;
  const pass = await sign(lockId, rpId, encodePass(passFor(c.state, who, from)), touch);
  await verifyPass(c.state, pass, from);
  return pass;
}

// One touch for a Change and, unless it turns Lock off, for this browser's pass under it. What it
// returns is pending: settle says when it counts.
export async function newChange(
  c: Chain,
  e: Edit,
  who: Holder,
  from: number,
  touch: Touch,
): Promise<Uint8Array> {
  checkHolder(c.state, who);
  const next = await edited(c.state, e);
  const statement = next.locked ? encodeChangeWithPass(next, passFor(next, who, from)) : encodeChange(next);
  const signed = await sign(next.lockId, next.rpId, statement, touch);
  await extend(c, [signed]);
  return signed;
}

// For a browser that knows no lock. The history says whose it is, and only the touch shows that this
// is true, so the chain is handed out after it. A browser that holds a chain extends that one.
export async function join(
  h: History,
  who: Holder,
  from: number,
  touch: Touch,
): Promise<{ chain: Chain; pass: Uint8Array }> {
  const chain = await openChain(decodeFirst(decodeSigned(h.first).statement).lockId, h);
  return { chain, pass: await newPass(chain, who, from, touch) };
}
