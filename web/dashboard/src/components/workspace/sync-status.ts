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

/** There is no workspace, and the first read is not still to bring one. */
export function useNoWorkspaces(): boolean {
  const { workspace } = useLem();
  const none = useSyncExternalStore(
    workspace.subscribe,
    () => workspace.snapshot.tiles?.workspaces.length === 0,
  );
  return useSyncStatus() !== 'loading' && none;
}
