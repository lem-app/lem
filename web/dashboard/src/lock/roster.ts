// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The owner's signed list of the machines in their network. Each is whole, and the highest number of an epoch
// counts: a machine that was away takes the newest without those between.

import { encodeBase64Url, encodeDomain } from '@lem/runtime/lem-protocol.js';
import { concat, isId, LockError, prefixed, Reader, same, sha256, text, u32 } from './codec';
import { decodeSigned, MAX_STATEMENT } from './passkey';
import { checkMine, checkSigned, type State } from './state';

export const MAX_MACHINES = 128;
export const LAST_SEQ = 0xffffffff;

export interface RosterMachine {
  id: string;
  keyVersion: number;
  // One this page does not know is kept as it is: that machine alone cannot be verified by it then.
  alg: string;
  keyId: Uint8Array;
}

export interface Roster {
  lockId: Uint8Array;
  accountId: string;
  epoch: Uint8Array;
  seq: number;
  // In ascending order of ID.
  machines: readonly RosterMachine[];
}

const ED25519 = 'Ed25519';
const ALG = /^[A-Za-z0-9-]{1,32}$/;
const isHash = (b: Uint8Array) => b.length === 32 && b.some((v) => v !== 0);
const isCount = (n: number) => Number.isInteger(n) && n >= 1 && n <= LAST_SEQ;

const byId = (a: RosterMachine, b: RosterMachine) => (a.id < b.id ? -1 : 1);

// The thumbprint of RFC 7638.
export const keyIdOf = (machineKey: Uint8Array): Promise<Uint8Array> =>
  sha256(text(`{"crv":"${ED25519}","kty":"OKP","x":"${encodeBase64Url(machineKey)}"}`));

export const rosterMachine = async (m: {
  machineId: string;
  keyVersion: number;
  machineKey: Uint8Array;
}): Promise<RosterMachine> => ({
  id: m.machineId,
  keyVersion: m.keyVersion,
  alg: ED25519,
  keyId: await keyIdOf(m.machineKey),
});

export const rosterUnder = (
  s: Pick<State, 'lockId' | 'accountId' | 'epoch'>,
  seq: number,
  machines: readonly RosterMachine[],
): Roster => ({
  lockId: s.lockId,
  accountId: s.accountId,
  epoch: s.epoch,
  seq,
  machines: [...machines].sort(byId),
});

export function encodeRoster(r: Roster): Uint8Array {
  if (!isHash(r.lockId)) throw new LockError('lock-id');
  if (!isId(r.accountId)) throw new LockError('account-id');
  if (!isHash(r.epoch)) throw new LockError('epoch');
  if (!isCount(r.seq)) throw new LockError('number');
  if (r.machines.length > MAX_MACHINES) throw new LockError('machines');
  r.machines.forEach((m, i) => {
    const before = r.machines[i - 1];
    if (!isId(m.id) || (before !== undefined && m.id <= before.id)) throw new LockError('machines');
    if (!isCount(m.keyVersion)) throw new LockError('number');
    if (!ALG.test(m.alg)) throw new LockError('algorithm');
    if (m.keyId.length !== 32) throw new LockError('machines');
  });
  const b = concat(
    encodeDomain('lem-net-roster-v1'),
    r.lockId,
    prefixed(text(r.accountId)),
    r.epoch,
    u32(r.seq),
    Uint8Array.of(r.machines.length),
    ...r.machines.map((m) => concat(prefixed(text(m.id)), u32(m.keyVersion), prefixed(text(m.alg)), m.keyId)),
  );
  if (b.length > MAX_STATEMENT) throw new LockError('size');
  return b;
}

export function decodeRoster(b: Uint8Array): Roster {
  if (b.length > MAX_STATEMENT) throw new LockError('size');
  const r = new Reader(b);
  r.tag(encodeDomain('lem-net-roster-v1'));
  const roster = {
    lockId: r.take(32),
    accountId: r.text(),
    epoch: r.take(32),
    seq: r.u32(),
    machines: Array.from({ length: r.u8() }, () => ({
      id: r.text(),
      keyVersion: r.u32(),
      alg: r.text(),
      keyId: r.take(32),
    })),
  };
  r.done();
  encodeRoster(roster);
  return roster;
}

// For comparing two.
export const rosterHead = (r: Roster): Promise<Uint8Array> =>
  sha256(concat(encodeDomain('lem-net-roster-head-v1'), encodeRoster(r)));

// Whether next takes the place of the one held in the same epoch. False for the very same list, whoever signed
// it.
export function follows(next: Roster, held: Roster): boolean {
  if (next.seq < held.seq) throw new LockError('sequence');
  if (next.seq > held.seq) return true;
  if (!same(encodeRoster(next), encodeRoster(held))) throw new LockError('fork');
  return false;
}

// When it was signed nobody can tell, so it is good while its signer is in the set and the epoch is this one.
export async function verifyRoster(s: State, signed: Uint8Array): Promise<Roster> {
  const d = decodeSigned(signed);
  await checkSigned(s, d);
  const r = decodeRoster(d.statement);
  checkMine(s, r);
  if (!s.locked) throw new LockError('not-locked');
  if (!same(r.epoch, s.epoch)) throw new LockError('epoch');
  return r;
}
