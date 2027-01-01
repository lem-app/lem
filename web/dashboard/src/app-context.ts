// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { createContext, useContext, useEffect, useState, useSyncExternalStore } from 'react';
import type { Api } from '@/api/client';
import type { Signaling } from '@/api/signaling';
import type { MeResponse } from '@/api/types';
import type { DashboardConfig } from '@/lib/config';
import type { NoticesStore } from '@/lib/notices';
import type { Lock, LockView } from '@/lock/keeper';
import type { Names } from '@/machine/open-names';
import type { SealedAccount } from '@/machine/sealed-account';
import type { Workspaces } from '@/runtime/workspace';
import type { SyncHandle } from '@/runtime/workspace-sync';
import type { AddTrip } from '@/session/add-press';
import type { PressedFor } from '@/session/step-up';
import { endOf } from '@/session/trust';

export interface Lem {
  cfg: DashboardConfig;
  api: Api;
  signaling: Signaling;
  session: MeResponse;
  workspace: Workspaces;
  workspaceSync?: SyncHandle;
  machineNotices: NoticesStore;
  lock: Lock;
  names?: Pick<Names, 'subscribe' | 'watchHidden' | 'link'>;
  sealed?: Pick<SealedAccount, 'subscribe'>;
  signOut: () => void;
  signOutTo: (path: string) => void;
  signOutEverywhere: () => Promise<void>;
  // This browser goes by the press at once, whatever becomes of the request, and so do its other tabs.
  stopTrusting: () => void;
  signInAgain: () => void;
  // What the person goes on with, now that they came back from trusting this browser for it. Once.
  takePressedFor: () => PressedFor | null;
  // The step-up this load ended, for the page of the link to add. Once.
  takeAddTrip: () => AddTrip | null;
}

export const LemContext = createContext<Lem | null>(null);

export function useLem(): Lem {
  const v = useContext(LemContext);
  if (v === null) throw new Error('useLem outside the signed-in app');
  return v;
}

export function useLock(): LockView {
  const { lock } = useLem();
  return useSyncExternalStore(lock.subscribe, () => lock.view);
}

// Null in a browser that is trusted.
export function useSignInEnd(): number | null {
  return endOf(useLem().session);
}

// The one place the dashboard asks. It only decides what to show: the engine is told on its own.
export function useAgentViewOn(): boolean {
  return agentViewOn(useLem().session);
}

export function agentViewOn(session: MeResponse): boolean {
  return session.agent_view === true;
}

export type Loaded<T> =
  { state: 'loading' } | { state: 'ok'; value: T } | { state: 'error'; message: string };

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
