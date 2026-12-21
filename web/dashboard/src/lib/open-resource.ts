// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import type { InventoryItem, MachineSummary } from '@/api/types';
import { machineUp } from '@/lib/resource-status';
import { navigate } from '@/lib/router';
import { WorkspaceFull, type Workspaces } from '@/runtime/workspace';

export function canOpen(machine: Pick<MachineSummary, 'status' | 'online'>, item: InventoryItem): boolean {
  if (!machineUp(machine)) return false;
  return 'state' in item ? item.state === 'running' : item.published;
}

export function openInWorkspace(
  workspace: Pick<Workspaces, 'open'>,
  machine: Pick<MachineSummary, 'machine_id' | 'alias'>,
  item: InventoryItem,
): Promise<void> {
  // An open can land after the user went to another page; taking them back from there would give
  // the keys to a pane they left.
  const from = location.pathname;
  const show = () => {
    if (location.pathname === from) navigate('/workspace');
  };
  return workspace.open(machine.machine_id, machine.alias, item).then(show, (e: unknown) => {
    if (e instanceof WorkspaceFull) {
      show();
      return;
    }
    if (!(e instanceof DOMException && e.name === 'AbortError')) throw e;
  });
}
