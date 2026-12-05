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

import { createContext, useContext, useEffect, useState } from 'react';
import type { Api } from '@/api/client';
import type { Signaling } from '@/api/signaling';
import type { MeResponse } from '@/api/types';
import type { DashboardConfig } from '@/lib/config';
import type { NoticesStore } from '@/lib/notices';
import type { Workspace } from '@/runtime/workspace';
import type { WorkspaceSync } from '@/runtime/workspace-sync';

export interface Lem {
  cfg: DashboardConfig;
  api: Api;
  signaling: Signaling;
  session: MeResponse;
  workspace: Workspace;
  /** Reads and writes the workspace on the control plane; absent in tests
   * that need none (then the workspace counts as saved). */
  workspaceSync?: WorkspaceSync;
  /** The undismissed machine notices, shared by the banner and the top bar. */
  machineNotices: NoticesStore;
  signOut: () => void;
  /** Signs this tab out, then goes to `path` (the invitation page, for
   * signing in with another account). */
  signOutTo: (path: string) => void;
  /** Revokes every session of the user, then signs this tab out (ADR-0007 §3.4). */
  signOutEverywhere: () => Promise<void>;
}

export const LemContext = createContext<Lem | null>(null);

export function useLem(): Lem {
  const v = useContext(LemContext);
  if (v === null) throw new Error('useLem outside the signed-in app');
  return v;
}

export type Loaded<T> =
  | { state: 'loading' }
  | { state: 'ok'; value: T }
  | { state: 'error'; message: string };

/** Loads once per `key`, and again when reload() is called. */
export function useLoad<T>(load: () => Promise<T>, key: string): [Loaded<T>, () => void] {
  const [v, setV] = useState<Loaded<T>>({ state: 'loading' });
  const [n, setN] = useState(0);
  useEffect(() => {
    let live = true;
    load().then(
      (value) => live && setV({ state: 'ok', value }),
      (e: unknown) =>
        live && setV({ state: 'error', message: e instanceof Error ? e.message : 'Failed to load.' }),
    );
    return () => {
      live = false;
    };
    // load is keyed by `key`, not by identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, n]);
  return [v, () => setN((x) => x + 1)];
}
