// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useSyncExternalStore } from 'react';
import { useLem } from '@/app-context';
import type { SyncStatus } from '@/runtime/workspace-sync';

const noSubscribe = () => () => {};

export function useSyncStatus(): SyncStatus {
  const sync = useLem().workspaceSync;
  return useSyncExternalStore(sync?.subscribe ?? noSubscribe, () => sync?.status ?? 'saved');
}

export type Without = 'loading' | 'failed' | 'none';

/** Why no workspace is shown, or null with one. There are none only by a read that succeeded. */
export function useWithoutWorkspace(): Without | null {
  const { workspace } = useLem();
  const without = useSyncExternalStore(
    workspace.subscribe,
    () => workspace.snapshot.tiles?.workspaces.length === 0,
  );
  const loaded = useSyncExternalStore(workspace.subscribe, () => workspace.loaded);
  const status = useSyncStatus();
  if (!without) return null;
  if (loaded) return 'none';
  return status === 'unsaved' ? 'failed' : 'loading';
}
