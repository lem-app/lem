// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Asking a passkey, in the one order that is safe: check the history, touch, and see from the
// passkey itself, or from what it signed before, that the history is its own lock's. Until then
// nothing may be stored, sent or trusted: the control plane can show a lock of its own with the
// owner's real passkey in the set, and a touch signs for that one as readily.

import { verifyAssertion } from './assertion';
import { edited, extend, openChain, type Chain, type Edit, type History, type OwnChain } from './chain';
import { LockError, same } from './codec';
import { decodeSigned, getOptions, lockOf, MAX_STATEMENT, signedStatement, type Asserted } from './passkey';
import { encodeRoster, rosterUnder, verifyRoster, type RosterMachine } from './roster';
import { keepsAll, verifyPass, type State } from './state';
import {
  challenge,
  decodeFirst,
  encodeChange,
  encodeChangeWithPass,
  encodeFirst,
  encodePass,
  type First,
  type Pass,
  type Passkey,
} from './statements';
import type { Term } from './trust';

// navigator.credentials.get({ publicKey }), and what it answers.
export type Touch = (
  options: PublicKeyCredentialRequestOptions,
) => Promise<Asserted & Parameters<typeof lockOf>[0]>;

interface Answer {
  signed: Uint8Array;
  // Whether the passkey said that it is of this lock. WebAuthn lets an authenticator keep that to itself
  // when it is asked for passkeys by name. Under a lock that may not be the owner's, silence proves nothing.
  said: boolean;
}

// only: the passkeys asked for by name, so that a device offers no other. None: any of this account's.
// other-passkey: one of another lock answered, such as one that was turned off.
async function ask(
  { lockId, rpId }: Pick<State, 'lockId' | 'rpId'>,
  statement: Uint8Array,
  touch: Touch,
  only: readonly Passkey[],
): Promise<Answer> {
  if (statement.length > MAX_STATEMENT) throw new LockError('size');
  const a = await touch(getOptions(rpId, await challenge(statement), only));
  // Silence may also come as a handle of no bytes.
  const said = only.length === 0 || Boolean(a.response.userHandle?.byteLength);
  if (said && !same(lockOf(a), lockId)) throw new LockError('other-passkey');
  return { signed: signedStatement(statement, a), said };
}

// The first state of a lock this page has just made, signed by the passkey it was made with.
export const begin = async (f: First, touch: Touch): Promise<Uint8Array> =>
  (await ask(f, encodeFirst(f), touch, f.passkeys)).signed;

export interface Holder {
  // Who is signed in here.
  accountId: string;
  // This browser's own key, uncompressed P-256.
  browserKey: Uint8Array;
}

export const passUnder = (
  s: Pick<State, 'lockId' | 'accountId' | 'epoch'>,
  who: Holder,
  { from, until }: Term,
): Pass => ({
  lockId: s.lockId,
  accountId: s.accountId,
  browserKey: who.browserKey,
  issuedAt: from,
  notAfter: until,
  epoch: s.epoch,
});

function checkHolder(s: State, who: Holder) {
  if (s.accountId !== who.accountId) throw new LockError('other-account');
  if (!s.locked) throw new LockError('not-locked');
}

// The first pass of a browser that holds this chain, or its next one.
export const newPass = async (c: OwnChain, who: Holder, term: Term, touch: Touch): Promise<Uint8Array> =>
  (await passOn(c, who, term, touch, c.state.passkeys)).signed;

async function passOn(
  c: Chain,
  who: Holder,
  term: Term,
  touch: Touch,
  only: readonly Passkey[],
): Promise<Answer> {
  checkHolder(c.state, who);
  const pass = await ask(c.state, encodePass(passUnder(c.state, who, term)), touch, only);
  await verifyPass(c.state, pass.signed, term.from);
  return pass;
}

// One touch for a Change and, unless it turns Lock off, for this browser's pass under it. What it
// returns is pending: settle says when it counts.
export async function newChange(
  c: OwnChain,
  e: Edit,
  who: Holder,
  term: Term,
  touch: Touch,
): Promise<Uint8Array> {
  checkHolder(c.state, who);
  const next = await edited(c.state, e);
  // A passkey that the Change removes cannot sign the pass that goes with it, and the person would
  // learn that only after the touch.
  const { passkeys } = c.state;
  const stay = passkeys.filter((p) => !next.locked || keepsAll({ passkeys: [p] }, next.passkeys));
  if (stay.length === 0) throw new LockError('no-passkey-stays');
  // Always by name: any other of this lock would be offered too, such as one that was removed or that
  // this Change adds, and no machine takes it.
  const statement = next.locked ? encodeChangeWithPass(next, passUnder(next, who, term)) : encodeChange(next);
  const { signed } = await ask(next, statement, touch, stay);
  await extend(c, [signed]);
  return signed;
}

// One touch for the machines in the owner's network, as a list with this number.
export async function newRoster(
  c: OwnChain,
  seq: number,
  machines: readonly RosterMachine[],
  touch: Touch,
): Promise<Uint8Array> {
  const { state } = c;
  if (!state.locked) throw new LockError('not-locked');
  const { signed } = await ask(state, encodeRoster(rosterUnder(state, seq, machines)), touch, state.passkeys);
  await verifyRoster(state, signed);
  return signed;
}

// A browser signs a First or a Change only for a lock it has just made or knows for the owner's, and each
// names its lock. So a lock whose history the passkey that signed this pass has signed too is the owner's.
// By its key: a made-up lock can list the owner's passkey under another key, and put the right one in later.
// By this page's origin: a page on another host of the same domain can have the passkey sign anything.
async function hasSigned(c: Chain, pass: Uint8Array, origin: string): Promise<boolean> {
  const { credentialId } = decodeSigned(pass);
  const signer = c.state.passkeys.filter((p) => same(p.credentialId, credentialId));
  for (const statement of [c.first, ...c.changes]) {
    const signed = decodeSigned(statement);
    if (!same(signed.credentialId, credentialId)) continue;
    const proof = verifyAssertion(signer, c.state.rpId, [origin], signed);
    if (
      await proof.then(
        () => true,
        () => false,
      )
    )
      return true;
  }
  return false;
}

export interface Newcomer extends Holder {
  // This page's own.
  origin: string;
}

// For a browser that knows no lock. The history says whose it is, and only the touch shows that this
// is true, so the chain is handed out after it. A browser that holds a chain extends that one.
// unsaid: the passkey neither said which lock it is of nor signed for this one before. Asked for any, it
// has to say.
export async function join(
  h: History,
  who: Newcomer,
  term: Term,
  touch: Touch,
  any = false,
): Promise<{ chain: OwnChain; pass: Uint8Array }> {
  const chain = await openChain(decodeFirst(decodeSigned(h.first).statement).lockId, h);
  const { signed, said } = await passOn(chain, who, term, touch, any ? [] : chain.state.passkeys);
  if (!said && !(await hasSigned(chain, signed, who.origin))) throw new LockError('unsaid');
  return { chain: chain as OwnChain, pass: signed };
}
