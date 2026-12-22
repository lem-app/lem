// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { concat, prefixed } from '@/lock/codec';
import { actionFor, type Handover } from '@/lock/tab';
import { encodeDomain } from '@lem/runtime/lem-protocol.js';

/** Tests only: what the dashboard hands a tab for one of the owner's machines that is not locked. */
export function pinOnly(h: Omit<Handover, 'delegation' | 'lockKey' | 'action'>): Handover {
  const action = actionFor(h.resource);
  if (action === null) throw new Error('not a resource');
  return { ...h, action, delegation: null, lockKey: null };
}

/** Tests only: the same with a delegation of the right shape, which no machine would take. */
export function delegated(h: Handover): Handover {
  const parts = [new Uint8Array(8), h.tabKey, new Uint8Array(64)].map(prefixed);
  const delegation = concat(encodeDomain('lem-lock-delegated-v1'), ...parts);
  return { ...h, lockKey: h.tabKey, delegation };
}
