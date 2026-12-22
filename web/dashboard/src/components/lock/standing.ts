// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Which machines are locked, as rows and as a heading. The machines this browser knows count whether
// or not the control plane lists them: left off its list, one would otherwise drop out of the count.

import type { MachineSummary } from '@/api/types';
import { plain } from '@/lib/sharing';
import type { LockView, Standing } from '@/lock/keeper';

export interface LockRow {
  id: string;
  // The control plane's word, cleaned: a text node only.
  name: string;
  stands: Standing;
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
    })),
    ...[...view.machines]
      .filter(([id]) => !ids.has(id))
      .map(([id, m]) => ({ id, name: `Not in your list (${id.slice(-6)})`, stands: m.stands })),
  ];
}

const isOn = (r: LockRow) => r.stands === 'locked';
// Not locked by its own signed word. Silence is not that.
export const isOff = (r: LockRow) => r.stands === 'never' || r.stands === 'unlocked';

function counted(rows: readonly LockRow[], is: (r: LockRow) => boolean, all: string, some: string): string {
  const n = rows.filter(is).length;
  if (rows.length > 0 && n === rows.length) return all;
  return `${some} ${n} of ${rows.length} ${rows.length === 1 ? 'machine' : 'machines'}`;
}

export const lockTitle = (rows: readonly LockRow[]): string => counted(rows, isOn, 'Lock is on', 'Locked on');

export const offTitle = (rows: readonly LockRow[]): string =>
  counted(rows, isOff, 'Lock is off', 'Lock is off on');
