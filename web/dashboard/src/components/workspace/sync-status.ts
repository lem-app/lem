// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useSyncExternalStore } from 'react';
import { useLem } from '@/app-context';
import { useHeld } from '@/lib/use-held';
import type { SyncStatus } from '@/runtime/workspace-sync';

const noSubscribe = () => () => {};

export function useSyncStatus(): SyncStatus {
  const sync = useLem().workspaceSync;
  return useSyncExternalStore(sync?.subscribe ?? noSubscribe, () => sync?.status ?? 'saved');
}

export const FIRST_READ_MS = 1000;

export type Without = 'loading' | 'failed' | 'none';

/** What the page shows for want of a workspace. Null with one, and until the first read has taken
 * FIRST_READ_MS or failed. */
export function useWithoutWorkspace(): Without | null {
  const { workspace } = useLem();
  const without = useSyncExternalStore(
    workspace.subscribe,
    () => workspace.snapshot.tiles?.workspaces.length === 0,
  );
  const loaded = useSyncExternalStore(workspace.subscribe, () => workspace.loaded);
  const failed = useSyncStatus() === 'unsaved';
  const late = useHeld(!loaded, failed ? 0 : FIRST_READ_MS);
  if (!without) return null;
  if (loaded) return 'none';
  if (failed) return 'failed';
  return late ? 'loading' : null;
}
