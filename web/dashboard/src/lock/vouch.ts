// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What this browser signs for a tab, with the key its pass names: that it may open one resource. It ends
// with the pass.

import { encodeDomain, isStrictPoint } from '@lem/runtime/lem-protocol.js';
import { concat, LockError, prefixed } from './codec';
import { decodeSigned } from './passkey';
import { hash, id, machineMessage, signProof, type Machine } from './proof';
import { challenge } from './statements';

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
