// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

import type { InventoryItem, MachineSummary } from '@/api/types';
import { machineUp } from '@/lib/resource-status';
import { navigate } from '@/lib/router';
import { WorkspaceFull, type Workspaces } from '@/runtime/workspace';

/**
 * A resource can be opened: a running terminal or a published app, on a
 * machine that is active and online. An offline machine's list is the last
 * it reported (lib/resource-status.ts): an open of it could only fail.
 */
export function canOpen(machine: Pick<MachineSummary, 'status' | 'online'>, item: InventoryItem): boolean {
  if (!machineUp(machine)) return false;
  return 'state' in item ? item.state === 'running' : item.published;
}

/**
 * Opens a resource in the workspace (a new tab, or its tab) and goes there.
 * An open given up because this sign-in ended meanwhile is no error. One
 * refused because the workspace is full goes there too: it says why
 * (Workspace notice), and which tab to close is there to choose.
 */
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
