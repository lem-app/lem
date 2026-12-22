// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A lock's whole signed history. Every machine keeps one, and any of them, or the control plane on
// their behalf, may show it.

import { LockError, same } from './codec';
import { decodeSigned } from './passkey';
import { signProof } from './proof';
import { apply, genesisMessage, lockIdOf, start, verifyPass, type State } from './state';
import { head, isPass, type Pass } from './statements';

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

// All of the changes, or none.
export async function extend(c: Chain, changes: readonly Uint8Array[]): Promise<Chain> {
  let state = c.state;
  const heads = [...c.heads];
  const own = changes.map((change) => new Uint8Array(change));
  for (const change of own) {
    state = await apply(state, change);
    heads.push(await head(state));
  }
  return { ...c, changes: [...c.changes, ...own], state, heads };
}

// verifyPass, and a pass signed together with a Change counts only where that Change was taken. One
// that was dropped names the epoch it would have made, and another Change may reach that epoch.
export async function checkPass(c: Chain, pass: Uint8Array, now: number): Promise<Pass> {
  const own = new Uint8Array(pass);
  const p = await verifyPass(c.state, own, now);
  const { statement } = decodeSigned(own);
  const taken = (b: Uint8Array) => same(decodeSigned(b).statement, statement);
  if (!isPass(statement) && ![c.first, ...c.changes].some(taken)) throw new LockError('head');
  return p;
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
