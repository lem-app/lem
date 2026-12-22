// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Which machines are locked, as rows and as a heading. The machines this browser knows count whether
// or not the control plane lists them: left off its list, one would otherwise drop out of the count.

import type { MachineSummary } from '@/api/types';
import { plain } from '@/lib/sharing';
import type { LockView, MachineView, Standing } from '@/lock/keeper';

export type Word = 'Locked' | 'Not locked' | 'Offline';

export interface LockRow {
  id: string;
  // The control plane's word, cleaned: a text node only.
  name: string;
  word: Word;
  // It signed that Lock is off, now or before it went offline.
  off: boolean;
}

const OFF: readonly Standing[] = ['never', 'unlocked'];

// Locked and Not locked are a machine's own signed word, given when it was asked. Which passkeys it is
// locked with, and whether it has the latest, is for the unlock card and the keeper to settle.
export function wordOf(m: Pick<MachineView, 'stands' | 'reached'> | undefined): Word {
  if (m === undefined || !m.reached || m.stands === 'unknown' || m.stands === 'key') return 'Offline';
  return OFF.includes(m.stands) ? 'Not locked' : 'Locked';
}

export const rowName = (m: Pick<MachineSummary, 'alias'>): string => plain(m.alias, 64) || 'Unnamed machine';

export function lockRows(view: Pick<LockView, 'machines'>, machines: readonly MachineSummary[]): LockRow[] {
  const row = (id: string, name: string): LockRow => {
    const m = view.machines.get(id);
    return { id, name, word: wordOf(m), off: m?.stands === 'unlocked' || wordOf(m) === 'Not locked' };
  };
  const listed = machines.filter((m) => m.status === 'active' || view.machines.has(m.machine_id));
  const ids = new Set(listed.map((m) => m.machine_id));
  return [
    ...listed.map((m) => row(m.machine_id, rowName(m))),
    ...[...view.machines.keys()]
      .filter((id) => !ids.has(id))
      .map((id) => row(id, `Not in your list (${id.slice(-6)})`)),
  ];
}

// This browser's own store has not told, so nothing may be stated of Lock, on or off.
export const untold = (v: Pick<LockView, 'kept'>): boolean => v.kept === 'loading' || v.kept === 'unreadable';
export const UNTOLD = 'Lock could not be checked';

export const isOn = (r: LockRow) => r.word === 'Locked';
export const isOff = (r: LockRow) => r.off;

function counted(rows: readonly LockRow[], is: (r: LockRow) => boolean, all: string, some: string): string {
  const n = rows.filter(is).length;
  if (rows.length > 0 && n === rows.length) return all;
  return `${some} ${n} of ${rows.length} ${rows.length === 1 ? 'machine' : 'machines'}`;
}

export const lockTitle = (rows: readonly LockRow[]): string => counted(rows, isOn, 'Lock is on', 'Locked on');

export const offTitle = (rows: readonly LockRow[]): string =>
  counted(rows, isOff, 'Lock is off', 'Lock is off on');
