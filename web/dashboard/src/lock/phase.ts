// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What the lock that this browser knows is now. Another tab changes the flag, and each answer what the machines
// said, so it is made out anew at every read.

import type { OwnChain } from './chain';
import type { Machines } from './machines';
import { OVER, REPLACED } from './questions';
import { flagOf } from './store';

export type Phase =
  // This browser never had one.
  | 'none'
  // It had one that ended, and nothing of that is left here.
  | 'gone'
  // It had one in force, and what it kept of it is gone. A machine has to show it again.
  | 'mislaid'
  // In force, as far as this browser knows.
  | 'held'
  // Taken off at the machines themselves, which no Change tells.
  | 'freed'
  // Turned off by a Change.
  | 'ended'
  // The same, and a machine this browser knows has signed for another since.
  | 'replaced';

export function phaseOf(accountId: string, chain: OwnChain | null, machines: Machines): Phase {
  if (chain === null) {
    const flag = flagOf(accountId);
    if (flag === 'on') return 'mislaid';
    return flag === 'over' ? 'gone' : 'none';
  }
  if (chain.state.locked) {
    const isFreed =
      machines.some(OVER, ({ where }) => where === 'unlocked') &&
      machines.all(OVER, ({ where }) => where === 'unlocked' || where === 'never');
    return isFreed ? 'freed' : 'held';
  }
  return machines.some(REPLACED, ({ where }) => where === 'other') ? 'replaced' : 'ended';
}
