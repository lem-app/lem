// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { concat, prefixed } from '@/lock/codec';
import { encodePass, type Pass } from '@/lock/statements';
import { actionFor, type Handover } from '@/lock/tab';
import { encodeDomain } from '@lem/runtime/lem-protocol.js';

/** Tests only: what the dashboard hands a tab for one of the owner's machines that is not locked. */
export function pinOnly(h: Omit<Handover, 'delegation' | 'lockKey' | 'action'>): Handover {
  const action = actionFor(h.resource);
  if (action === null) throw new Error('not a resource');
  return { ...h, action, delegation: null, lockKey: null };
}

const PASS: Pass = {
  lockId: new Uint8Array(32).fill(1),
  accountId: 'u_1',
  browserKey: new Uint8Array(65),
  issuedAt: 1_800_000_000,
  notAfter: 1_800_000_000 + 30 * 24 * 60 * 60,
  epoch: new Uint8Array(32).fill(1),
};

/** Tests only: the same with a delegation of the right shape, which no machine would take. life: how long
 * the pass under it lasts, in seconds. */
export function delegated(h: Handover, life = PASS.notAfter - PASS.issuedAt): Handover {
  const statement = encodePass({ ...PASS, browserKey: h.tabKey, notAfter: PASS.issuedAt + life });
  const pass = concat(...[statement, ...Array.from({ length: 4 }, () => new Uint8Array(1))].map(prefixed));
  const parts = [pass, h.tabKey, new Uint8Array(64)].map(prefixed);
  const delegation = concat(encodeDomain('lem-lock-delegated-v1'), ...parts);
  return { ...h, lockKey: h.tabKey, delegation };
}
