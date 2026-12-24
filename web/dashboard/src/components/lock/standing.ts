// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Which machines are locked, as rows and as a heading. The machines this browser knows count whether
// or not the control plane lists them: left off its list, one would otherwise drop out of the count.

import type { MachineSummary } from '@/api/types';
import { plain } from '@/lib/sharing';
import { STANDING_TEXT, type LockView, type MachineView, type Standing } from '@/lock/keeper';

export interface LockRow {
  id: string;
  // The control plane's word, cleaned: a text node only.
  name: string;
  stands: Standing;
  // What it signed last, also while it is offline: that it has a lock, and what keeps it from this one.
  on: boolean;
  behind: boolean;
  stuck: boolean;
  split: boolean;
  unread: boolean;
  unwritable: boolean;
  branch: MachineView['branch'];
}

export const rowName = (m: Pick<MachineSummary, 'alias'>): string => plain(m.alias, 64) || 'Unnamed machine';

export function lockRows(view: Pick<LockView, 'machines'>, machines: readonly MachineSummary[]): LockRow[] {
  const row = (id: string, name: string): LockRow => {
    const m = view.machines.get(id);
    const { stands = 'offline', on = false, behind = false, stuck = false } = m ?? {};
    const { split = false, unread = false, unwritable = false, branch = null } = m ?? {};
    return { id, name, stands, on, behind, stuck, split, unread, unwritable, branch };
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

export const isOn = (r: LockRow) => r.stands === 'locked';
// Silence does not unlock a machine.
export const isLocked = (r: LockRow) => !r.stuck && (isOn(r) || (r.stands === 'offline' && r.on));
// An "off" from before a machine went offline does not count: another browser may have locked it since,
// and the passkeys that open it would then be called ones to delete.
export const isOff = (r: LockRow) => r.stands === 'unlocked';

function counted(rows: readonly LockRow[], is: (r: LockRow) => boolean, all: string, some: string): string {
  const n = rows.filter(is).length;
  if (rows.length > 0 && n === rows.length) return all;
  return `${some}${n} of ${rows.length} ${rows.length === 1 ? 'machine' : 'machines'}`;
}

const lockedOn =
  (all: string, some: string) =>
  (rows: readonly LockRow[]): string =>
    counted(rows, isLocked, all, some);

export const lockTitle = lockedOn('Lock is on', 'Locked on ');
export const lockBrief = lockedOn('On', '');

export const offTitle = (rows: readonly LockRow[]): string =>
  counted(rows, isOff, 'Lock is off', 'Lock is off on ');

export function standingText(r: LockRow): string {
  if (!isOn(r)) return STANDING_TEXT[r.stands];
  if (r.split) return 'Has different passkeys';
  if (r.unread) return 'Could not be checked';
  if (r.unwritable) return 'Cannot save changes';
  if (r.stuck) return 'Cannot use your lock';
  return r.behind ? 'Waiting for a change' : STANDING_TEXT.locked;
}

// The same, with what to do about it where this browser can tell.
export function rowText(r: LockRow, lockOff: boolean): string {
  if (r.stands === 'changed') return standingText(r);
  if (lockOff && r.on) {
    if (r.unread) return 'Still locked';
    if (r.stuck && !r.unwritable) return 'Still locked. Remove it, then add it again.';
    if (!isOn(r)) return 'Locked until it is back online';
  }
  if (!isOn(r) || r.split || r.unread || !r.stuck) return standingText(r);
  return `${standingText(r)}. ${r.unwritable ? 'Check its disk.' : 'Remove it, then add it again.'}`;
}
