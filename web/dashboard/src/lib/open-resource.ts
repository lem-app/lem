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
  return workspace.open(machine.machine_id, machine.alias, item).then(
    () => navigate('/workspace'),
    (e: unknown) => {
      if (e instanceof WorkspaceFull) {
        navigate('/workspace');
        return;
      }
      if (!(e instanceof DOMException && e.name === 'AbortError')) throw e;
    },
  );
}
