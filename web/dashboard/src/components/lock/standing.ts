// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Which machines are locked, as rows and as a heading. The machines this browser knows count whether
// or not the control plane lists them: left off its list, one would otherwise drop out of the count.

import type { MachineSummary } from '@/api/types';
import { plain } from '@/lib/sharing';
import { since } from '@/lib/utils';
import { STANDING_TEXT, type LockView, type Standing } from '@/lock/keeper';

export interface LockRow {
  id: string;
  // The control plane's word, cleaned: a text node only.
  name: string;
  stands: Standing;
  // It answered when it was last asked, since this page opened. Without that, stands is what it signed
  // in an earlier session at best.
  reached: boolean;
  // When it signed that, in Unix seconds.
  at: number | null;
}

export const rowName = (m: Pick<MachineSummary, 'alias'>): string => plain(m.alias, 64) || 'Unnamed machine';

export function lockRows(view: Pick<LockView, 'machines'>, machines: readonly MachineSummary[]): LockRow[] {
  const listed = machines.filter((m) => m.status === 'active' || view.machines.has(m.machine_id));
  const ids = new Set(listed.map((m) => m.machine_id));
  return [
    ...listed.map((m) => ({
      id: m.machine_id,
      name: rowName(m),
      stands: view.machines.get(m.machine_id)?.stands ?? ('unknown' as const),
      reached: view.machines.get(m.machine_id)?.reached ?? false,
      at: view.machines.get(m.machine_id)?.at ?? null,
    })),
    ...[...view.machines]
      .filter(([id]) => !ids.has(id))
      .map(([id, m]) => ({
        id,
        name: `Not in your list (${id.slice(-6)})`,
        stands: m.stands,
        reached: m.reached,
        at: m.at,
      })),
  ];
}

// Nobody vouches for the key it answers under, so whatever it says settles nothing, now or later. Plain
// strings, for 'unmet' is no Standing of this keeper yet.
const UNPROVEN: ReadonlySet<string> = new Set(['key', 'unmet']);
export const unproven = (r: Pick<LockRow, 'stands'>): boolean => UNPROVEN.has(r.stands);

// Why a machine has said nothing that counts now, in the same words wherever it is named; null where it
// has. One that answered under a key this browser does not believe is not silent.
export function unheard(r: Pick<LockRow, 'stands' | 'reached'>): string | null {
  if (unproven(r)) return STANDING_TEXT[r.stands];
  return r.reached ? null : 'Did not answer';
}

// The words for a row. A silent machine is never plainly Locked: it may have been unlocked since.
export function standingText(r: LockRow): string {
  const why = unheard(r);
  if (why === null) return STANDING_TEXT[r.stands];
  if (unproven(r) || r.stands === 'unknown') return why;
  // An age is one word to the eye: broken over two lines of a phone it reads as two facts.
  const age = r.at === null ? '' : `, ${since(r.at * 1000).replaceAll(' ', '\u00a0')}`;
  return `${why}. Before: ${STANDING_TEXT[r.stands]}${age}`;
}

// This browser's own store has not told, so nothing may be stated of Lock, on or off.
export const untold = (v: Pick<LockView, 'kept'>): boolean => v.kept === 'loading' || v.kept === 'unreadable';
export const UNTOLD = 'Lock could not be checked';

export const isOn = (r: LockRow) => r.stands === 'locked' && r.reached;
// Not locked by its own signed word. Silence is not that, and another browser may have locked one that
// never was since it last answered.
export const isOff = (r: LockRow) => r.stands === 'unlocked' || (r.stands === 'never' && r.reached);

function counted(rows: readonly LockRow[], is: (r: LockRow) => boolean, all: string, some: string): string {
  const n = rows.filter(is).length;
  if (rows.length > 0 && n === rows.length) return all;
  return `${some} ${n} of ${rows.length} ${rows.length === 1 ? 'machine' : 'machines'}`;
}

export const lockTitle = (rows: readonly LockRow[]): string => counted(rows, isOn, 'Lock is on', 'Locked on');

export const offTitle = (rows: readonly LockRow[]): string =>
  counted(rows, isOff, 'Lock is off', 'Lock is off on');
