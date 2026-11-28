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

/**
 * The dashboard (D in ADR-0003): it holds the session cookie (HttpOnly, never
 * seen by script), the signaling socket and, per connection, the permit and
 * host key. It never holds a PeerConnection and never renders host content:
 * every terminal and app is a frame on its own origin.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { HttpApi, signInUrl, type Api } from '@/api/client';
import { SignalingSocket } from '@/api/signaling';
import type { MeResponse } from '@/api/types';
import { LemContext, type Lem } from '@/app-context';
import { EnrollPage } from '@/components/EnrollPage';
import { MachineList } from '@/components/MachineList';
import { MachineView } from '@/components/MachineView';
import { WorkspaceView } from '@/components/WorkspaceView';
import { Button } from '@/components/ui/button';
import { Alert, Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import type { DashboardConfig } from '@/lib/config';
import { navigate, useRoute } from '@/lib/router';
import { Workspace } from '@/runtime/workspace';
import { assertOwnOrigin } from '@/session/me';
import { readOrigins } from '@/session/origins';
import {
  SESSION_CHANNEL,
  clearOriginInFrame,
  clearRecorded,
  hasPendingLogout,
  resumeSignOut,
  sendLogout,
  sendPendingLogout,
  signOut,
  waitForFrameLocks,
  type SignOutDeps,
} from '@/session/signout';

type Boot =
  | { state: 'loading' }
  | { state: 'signed-out' }
  | { state: 'error'; message: string }
  | { state: 'in'; session: MeResponse };

// Signing in again first finishes a logout that never reached the control
// plane, with the old cookie, so the old session ends revoked (review 1, B2).
function SignedOut({ retryLogout }: { retryLogout: () => Promise<boolean> }) {
  const [pending, setPending] = useState(hasPendingLogout(localStorage));
  const [busy, setBusy] = useState(false);
  const href = signInUrl(location.pathname);
  return (
    <Card className="mx-auto mt-16 max-w-md">
      <CardHeader>
        <CardTitle>Lem</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <p className="text-sm text-neutral-700">You are signed out.</p>
        {pending && (
          <Alert variant="destructive">
            Signing out has not reached Lem yet. It will be retried before you sign in again.
          </Alert>
        )}
        <Button asChild>
          <a
            href={href}
            aria-disabled={busy}
            onClick={(e) => {
              if (!hasPendingLogout(localStorage)) return;
              e.preventDefault();
              setBusy(true);
              void retryLogout().then((done) => {
                setBusy(false);
                setPending(!done);
                if (done) location.assign(href);
              });
            }}
          >
            Sign in
          </a>
        </Button>
      </CardContent>
    </Card>
  );
}

function SignedIn({ lem }: { lem: Lem }) {
  const route = useRoute();
  const link = (path: string, text: string) => (
    <a
      href={path}
      className="text-sm hover:underline"
      onClick={(e) => {
        e.preventDefault();
        navigate(path);
      }}
    >
      {text}
    </a>
  );
  return (
    <LemContext.Provider value={lem}>
      <header className="flex items-center gap-4 border-b border-neutral-200 px-4 py-2">
        <span className="font-semibold">Lem</span>
        <nav className="flex gap-4" aria-label="Main">
          {link('/', 'Machines')}
          {link('/workspace', 'Workspace')}
          {link('/enroll', 'Enroll')}
        </nav>
        <span className="ml-auto text-sm text-neutral-600">
          {lem.session.user.name}
          {lem.session.user.email !== undefined ? ` (${lem.session.user.email})` : ''}
        </span>
        <Button size="sm" variant="outline" onClick={lem.signOut}>
          Sign out
        </Button>
      </header>
      <main className="p-4">
        {route.name === 'machines' && <MachineList />}
        {route.name === 'machine' && <MachineView machineId={route.machineId} />}
        {route.name === 'enroll' && <EnrollPage />}
        {route.name === 'not-found' && <Alert>Nothing here.</Alert>}
        <WorkspaceView visible={route.name === 'workspace'} />
      </main>
    </LemContext.Provider>
  );
}

export function App({ cfg }: { cfg: DashboardConfig }) {
  const api: Api = useMemo(() => new HttpApi(), []);
  const signaling = useMemo(() => new SignalingSocket(cfg.cpOrigin), [cfg.cpOrigin]);
  const [boot, setBoot] = useState<Boot>({ state: 'loading' });
  const workspace = useRef<Workspace | null>(null);
  const signingOut = useRef(false);
  const signOutRef = useRef<() => void>(() => {});

  const deps = useCallback(
    (channel: BroadcastChannel): SignOutDeps => ({
      storage: localStorage,
      logout: sendLogout,
      broadcast: () => channel.postMessage('signout'),
      teardownLocal: () => workspace.current?.closeAll(),
      waitForTabs: waitForFrameLocks,
      clearOrigin: (e) => clearOriginInFrame(e, cfg.originSuffix, cfg.originPort),
    }),
    [cfg.originSuffix, cfg.originPort],
  );

  useEffect(() => {
    const channel = new BroadcastChannel(SESSION_CHANNEL);
    let live = true;
    // Another tab signed out: this tab's frames go first (ADR-0003 §9.4).
    channel.onmessage = (e: MessageEvent) => {
      if (e.data !== 'signout') return;
      workspace.current?.closeAll();
      workspace.current = null;
      if (live) setBoot({ state: 'signed-out' });
    };
    const start = async () => {
      // A sign-out that did not finish (tab closed, crashed, logout failed):
      // the logout is sent again, and pending clears are retried, which
      // never logs out a session that started after them.
      const r = await resumeSignOut(deps(channel));
      if (r.wasLoggingOut) {
        if (live) setBoot({ state: 'signed-out' });
        return;
      }
      const session = await api.me();
      if (session === null) {
        if (live) setBoot({ state: 'signed-out' });
        return;
      }
      // The labels and every signature use this origin; the CP must agree.
      assertOwnOrigin(session, cfg.cpOrigin);
      // Another user's app origins in this profile are cleared before this
      // user's inventory renders (O-16).
      if (readOrigins(localStorage).some((o) => o.user_id !== session.user.id)) {
        await clearRecorded(deps(channel), (o) => o.user_id !== session.user.id);
      }
      workspace.current = new Workspace(cfg, api, signaling, session.user.id);
      if (live) setBoot({ state: 'in', session });
    };
    start().catch(
      (e: unknown) =>
        live && setBoot({ state: 'error', message: e instanceof Error ? e.message : 'Failed.' }),
    );
    // A surviving tab that finds the marker finishes the sign-out too.
    const resume = () => {
      if (signingOut.current) return;
      void resumeSignOut(deps(channel)).then((r) => {
        if (r.wasLoggingOut && live) {
          workspace.current = null;
          setBoot({ state: 'signed-out' });
        }
      });
    };
    const onVisible = () => document.visibilityState === 'visible' && resume();
    window.addEventListener('pageshow', resume);
    document.addEventListener('resume', resume);
    document.addEventListener('visibilitychange', onVisible);
    const doSignOut = () => {
      if (signingOut.current) return;
      signingOut.current = true;
      void signOut(deps(channel)).finally(() => {
        signingOut.current = false;
        workspace.current = null;
        if (live) setBoot({ state: 'signed-out' });
        navigate('/');
      });
    };
    signOutRef.current = doSignOut;
    return () => {
      live = false;
      channel.close();
      window.removeEventListener('pageshow', resume);
      document.removeEventListener('resume', resume);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [api, cfg, deps, signaling]);

  if (boot.state === 'loading') return <p className="p-4 text-sm text-neutral-600">Loading…</p>;
  const retryLogout = () => sendPendingLogout({ storage: localStorage, logout: sendLogout });
  if (boot.state === 'signed-out') return <SignedOut retryLogout={retryLogout} />;
  if (boot.state === 'error')
    return (
      <Alert variant="destructive" className="m-4">
        {boot.message}
      </Alert>
    );
  const ws = workspace.current;
  if (ws === null) return <SignedOut retryLogout={retryLogout} />;
  return (
    <SignedIn
      lem={{ cfg, api, signaling, session: boot.session, workspace: ws, signOut: () => signOutRef.current() }}
    />
  );
}
