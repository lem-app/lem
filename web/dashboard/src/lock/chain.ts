// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A lock's whole signed history. Every machine keeps one, and any of them, or the control plane on
// their behalf, may show it.

import { LockError, same } from './codec';
import { signProof } from './proof';
import { apply, genesisMessage, lockIdOf, keepsAll, start, type State } from './state';
import { head, type Trust } from './statements';

export interface History {
  // Signed statements, as machines keep them.
  first: Uint8Array;
  genesis: Uint8Array;
  changes: readonly Uint8Array[];
}

export interface Chain extends History {
  state: State;
  // Of every state from the first to this one.
  heads: readonly Uint8Array[];
}

export const headOf = (c: Chain): Uint8Array => c.heads.at(-1) ?? new Uint8Array();
export const indexOf = (c: Chain, head: Uint8Array | null): number =>
  head === null ? -1 : c.heads.findIndex((h) => same(h, head));

declare const own: unique symbol;
// The owner's, as far as this browser can know: a touch showed it (join), or it comes from this
// browser's own store (loadChain). A Chain alone is only sound: the control plane can make one, with
// the owner's passkey in it. So whatever asks for a touch under a chain takes this type.
export type OwnChain = Chain & { readonly [own]: true };

// A new lock. The key signs the one first state its ID stands for and is kept nowhere: once this
// object is gone nobody can make another. Sign only the statement the passkey is then asked for.
export async function newLock(): Promise<{
  lockId: Uint8Array;
  genesis: (first: Uint8Array) => Promise<Uint8Array>;
}> {
  const key = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  let used = false;
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', key.publicKey));
  return {
    lockId: await lockIdOf(pub),
    // Once: a second first state for the ID is what the genesis rules out.
    genesis: async (first) => {
      if (used) throw new LockError('genesis');
      used = true;
      const sig = await signProof(key.privateKey, await genesisMessage(first));
      return Uint8Array.of(...pub, ...sig);
    },
  };
}

// This shows that the history is the one lock's with that ID, not that the lock is the owner's. That
// the browser knows only from a chain it held before, or from its passkey after a touch: join does
// both in order, for a browser that holds none.
export async function openChain(lockId: Uint8Array, h: History): Promise<Chain> {
  const [first, genesis] = [new Uint8Array(h.first), new Uint8Array(h.genesis)];
  const state = await start(lockId, first, genesis);
  return extend({ first, genesis, changes: [], state, heads: [await head(state)] }, h.changes);
}

// Only for what this browser stored itself, or for a lock it has just made.
export const loadChain = async (lockId: Uint8Array, h: History): Promise<OwnChain> =>
  (await openChain(lockId, h)) as OwnChain;

// All of the changes, or none. The owner's chain stays the owner's.
export async function extend<C extends Chain>(c: C, changes: readonly Uint8Array[]): Promise<C> {
  let state = c.state;
  const heads = [...c.heads];
  const own = changes.map((change) => new Uint8Array(change));
  for (const change of own) {
    state = await apply(state, change);
    heads.push(await head(state));
  }
  return { ...c, changes: [...c.changes, ...own], state, heads };
}

export interface Edit {
  passkeys?: Trust['passkeys'];
  // For a lock whose passkeys have no names yet.
  namesKeyId?: Uint8Array;
  origins?: Trust['origins'];
  // Turns Lock off.
  off?: boolean;
  // Ends every pass there is, as an edit that removes a passkey does anyway. The epoch is made here
  // and is nobody's to choose: two browsers that sign out the others from one state must not make the
  // same one, for the control plane can drop one of the two and keep the pass that came with it.
  signOut?: boolean;
}

// The Change that makes this edit, to be shown and signed.
export async function edited(s: State, e: Edit): Promise<Trust> {
  const passkeys = e.passkeys ?? s.passkeys;
  const namesKeyId = s.namesKeyId ?? e.namesKeyId;
  const signOut = e.signOut || !keepsAll(s, passkeys);
  return {
    lockId: s.lockId,
    accountId: s.accountId,
    seq: s.seq + 1,
    epoch: signOut ? crypto.getRandomValues(new Uint8Array(32)) : s.epoch,
    prev: await head(s),
    locked: !e.off,
    rpId: s.rpId,
    origins: e.origins ?? s.origins,
    passkeys,
    ...(namesKeyId === undefined ? {} : { namesKeyId }),
  };
}

// Where theirs stands beside ours. Behind: they lack our changes from their heads.length - 1 on.
// Fork: two changes were made for one state, and neither side can take the other's.
export function compare(ours: Chain, theirs: Chain): 'same' | 'behind' | 'ahead' | 'fork' {
  if (!same(ours.state.lockId, theirs.state.lockId)) throw new LockError('other-lock');
  const [a, b] = [ours.heads.length, theirs.heads.length];
  const [x, y] = [ours.heads[Math.min(a, b) - 1], theirs.heads[Math.min(a, b) - 1]];
  // A head names every state before it, so the last they both have speaks for the rest.
  if (x === undefined || y === undefined || !same(x, y)) return 'fork';
  if (a === b) return 'same';
  return b < a ? 'behind' : 'ahead';
}

// What a browser keeps while its own signed Change may not have arrived. The chain is without it, and
// the pass from before stays in use: were the Change lost, a browser that had put it in its chain
// would stand alone on a branch.
export interface Held {
  chain: OwnChain;
  pending: Uint8Array | null;
}

export interface Settled extends Held {
  // taken: machines have the Change, and the pass signed with it is this browser's now. send: this
  // machine has not; give it the same signed Change again, for a new one would be a second branch.
  // lost: another Change was made in its place. fork: this machine stands on a branch of its own.
  what: 'taken' | 'send' | 'lost' | 'fork';
}

// theirs is a machine's chain, opened with our lock ID, and its head is one the machine itself signed
// for: the control plane's word that a Change was taken is no reason to drop the old pass.
export async function settle(ours: OwnChain, pending: Uint8Array, theirs: Chain): Promise<Settled> {
  const stands = compare(ours, theirs);
  if (stands === 'fork') return { what: 'fork', chain: ours, pending };
  if (stands !== 'ahead') return { what: 'send', chain: ours, pending };
  const made = (await extend(ours, [pending])).heads.at(-1);
  const there = theirs.heads[ours.heads.length];
  const taken = made !== undefined && there !== undefined && same(made, there);
  const chain = await extend(ours, theirs.changes.slice(ours.changes.length));
  return { what: taken ? 'taken' : 'lost', chain, pending: null };
}
