// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A machine's lock, as the person at that machine sees and changes it: lem's own commands, run
// there by scripts/e2e.sh (e2e/config/lock-cli.sh). The lock lane only.

import { ask, log, type MachineName } from './lem.ts';

export interface Said {
  code: number;
  text: string;
}

async function at(m: MachineName, action: string): Promise<Said> {
  await ask(`${action} ${m}`);
  const all = log(`${m}-lock.txt`);
  const end = /\nexit (\d+)\n$/.exec(all);
  if (end?.[1] === undefined) throw new Error(`${action} ${m}: no exit status in ${all}`);
  return { code: Number(end[1]), text: all.slice(0, end.index) };
}

export const lockStatus = (m: MachineName): Promise<Said> => at(m, 'lock-status');

/** lem unlock on a terminal at the machine, its question answered yes. */
export const unlockAt = (m: MachineName): Promise<Said> => at(m, 'unlock');

export const damageLock = (m: MachineName): Promise<Said> => at(m, 'damage-lock');

/** 'joining': on, but it holds no chain yet and lets nobody in. */
export async function lockOf(m: MachineName): Promise<'on' | 'off' | 'joining' | 'unreadable'> {
  const { text } = await lockStatus(m);
  const word = /^lock: (.*)$/m.exec(text)?.[1] ?? '';
  if (word === 'on') return 'on';
  if (word.startsWith('off')) return 'off';
  if (word.startsWith('on,')) return 'joining';
  if (word.startsWith('cannot be read')) return 'unreadable';
  throw new Error(`lem lock status on ${m} says: ${text}`);
}
