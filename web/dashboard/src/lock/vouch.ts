// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What this browser signs for others, with the key its pass names: that a machine is the owner's, and
// that a tab may open one resource. Both end with the pass.

import { encodeDomain, isStrictPoint } from '@lem/runtime/lem-protocol.js';
import { concat, LockError, prefixed, Reader, same } from './codec';
import { decodeSigned } from './passkey';
import { hash, id, machineMessage, signProof, verifyBrowser, type Machine } from './proof';
import { verifyPass, type State } from './state';
import { challenge, type Pass } from './statements';

// A machine and the Ed25519 key it proves itself with.
export interface MachineIdentity extends Machine {
  machineKey: Uint8Array;
}

// signedPass is the whole of it, assertion included: whoever is shown a vouch has nothing else.
async function vouch(tag: string, m: MachineIdentity, signedPass: Uint8Array, ...rest: Uint8Array[]) {
  if (!isStrictPoint(m.machineKey)) throw new LockError('binding');
  const pass = await challenge(decodeSigned(signedPass).statement);
  return concat(machineMessage(tag, m), m.machineKey, pass, ...rest);
}

export const endorsementMessage = (m: MachineIdentity, signedPass: Uint8Array): Promise<Uint8Array> =>
  vouch('lem-lock-endorsement-v1', m, signedPass);

// Only for a key this browser knows itself: from adding the machine, from its own pin, or from an
// endorsement it checked. Signing one the control plane named would pass its word on as the owner's.
export async function endorse(
  key: CryptoKey,
  m: MachineIdentity,
  signedPass: Uint8Array,
): Promise<Uint8Array> {
  const sig = await signProof(key, await endorsementMessage(m, signedPass));
  return concat(encodeDomain('lem-lock-endorsed-v1'), prefixed(signedPass), prefixed(sig));
}

// signed pass 23,049 bytes at most, and its signature, each with a length.
const MAX_ENDORSEMENT = 'lem-lock-endorsed-v1'.length + 1 + 2 + 23049 + 2 + 64;

// The pass it stands on, with which it ends.
export async function verifyEndorsement(
  s: State,
  endorsement: Uint8Array,
  m: MachineIdentity,
  now: number,
): Promise<Pass> {
  if (endorsement.length > MAX_ENDORSEMENT) throw new LockError('size');
  const r = new Reader(endorsement);
  r.tag(encodeDomain('lem-lock-endorsed-v1'));
  const signedPass = r.bytes();
  const sig = r.bytes();
  r.done();
  decodeSigned(signedPass);
  let pass: Pass;
  try {
    pass = await verifyPass(s, signedPass, now);
  } catch (e) {
    if (e instanceof LockError) throw new LockError('not-endorsed');
    throw e;
  }
  // The machine is of the lock's own account: a browser may well sign for a machine of another one.
  if (m.accountId !== s.accountId) throw new LockError('not-endorsed');
  if (!(await verifyBrowser(pass.browserKey, await endorsementMessage(m, signedPass), sig)))
    throw new LockError('not-endorsed');
  return pass;
}

// Whether this is the owner's machine, before anything is sent to it. Neither its own word nor the
// control plane's counts. pin is the key this browser knew it by. The handshake must hold the machine
// to the same key.
export async function checkMachine(
  s: State,
  m: MachineIdentity,
  pin: Pick<MachineIdentity, 'machineKey' | 'keyVersion'> | null,
  endorsement: Uint8Array | null,
  now: number,
): Promise<void> {
  if (pin !== null && pin.keyVersion === m.keyVersion && same(pin.machineKey, m.machineKey)) return;
  // Another key is a new one only under a higher number; otherwise it is an old one, or a stranger's.
  if (pin !== null && m.keyVersion <= pin.keyVersion) throw new LockError('machine-key');
  if (endorsement === null) throw new LockError('not-endorsed');
  await verifyEndorsement(s, endorsement, m, now);
}

// What a tab on its resource's own origin may do: open this resource, in this way, on this machine.
export interface Delegation extends MachineIdentity {
  resource: string;
  action: string;
  // Uncompressed P-256: the tab made it, and holds its other half.
  tabKey: Uint8Array;
}

export async function delegationMessage(d: Delegation, signedPass: Uint8Array): Promise<Uint8Array> {
  if (d.tabKey.length !== 65 || d.tabKey[0] !== 4) throw new LockError('browser-key');
  const rest = [id(d.resource), id(d.action), prefixed(d.tabKey)];
  return vouch('lem-lock-delegation-v1', d, signedPass, ...rest);
}

// The tab gets this and the Delegation itself, whose machine key it must hold the machine to: it
// cannot reach this browser's pins, and would otherwise have only the control plane's word.
export async function delegate(key: CryptoKey, d: Delegation, signedPass: Uint8Array): Promise<Uint8Array> {
  const sig = await signProof(key, await delegationMessage(d, signedPass));
  const parts = [signedPass, d.tabKey, sig].map(prefixed);
  return concat(encodeDomain('lem-lock-delegated-v1'), ...parts);
}

export interface TabConnection {
  connectionId: string;
  permitHash: Uint8Array;
  hostFingerprint: Uint8Array;
  browserFingerprint: Uint8Array;
}

// What the tab signs, with its own key, for one connection.
export async function tabMessage(
  d: Delegation,
  signedPass: Uint8Array,
  c: TabConnection,
): Promise<Uint8Array> {
  return concat(
    encodeDomain('lem-lock-tab-v1'),
    await challenge(await delegationMessage(d, signedPass)),
    id(c.connectionId),
    hash(c.permitHash),
    hash(c.hostFingerprint),
    hash(c.browserFingerprint),
  );
}
