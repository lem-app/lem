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
import { MachineNotices } from '@/components/MachineNotices';
import { SessionsPage } from '@/components/SessionsPage';
import { WorkspaceView } from '@/components/WorkspaceView';
import { Button } from '@/components/ui/button';
import { Alert, Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import type { DashboardConfig, Provider } from '@/lib/config';
import { navigate, useRoute } from '@/lib/router';
import { Workspace } from '@/runtime/workspace';
import { assertOwnOrigin } from '@/session/me';
import { readOrigins } from '@/session/origins';
import {
  CLEAR_KEY,
  MAX_LOGOUT_ATTEMPTS,
  SESSION_CHANNEL,
  clearOriginInFrame,
  clearOnLoad,
  clearRecorded,
  hasPendingLogout,
  keepClearing,
  pendingClears,
  resumeSignOut,
  sendLogout,
  sendPendingLogout,
  signOut,
  waitForFrameLocks,
  type ClearingLoop,
  type LogoutOutcome,
  type SessionProbe,
  type SignOutDeps,
} from '@/session/signout';

type Boot =
  | { state: 'loading' }
  | { state: 'signed-out'; notice?: string }
  | { state: 'error'; message: string }
  | { state: 'in'; session: MeResponse };

/** What to tell the user when Lem never confirmed a sign-out. */
function gaveUpNotice(o: LogoutOutcome): string | undefined {
  if (o.kind !== 'gave-up') return undefined;
  const why = o.status === null ? 'no answer' : `HTTP ${o.status}`;
  return (
    `Lem did not confirm the sign-out (${why}, after ${o.attempts} of at most ${MAX_LOGOUT_ATTEMPTS} attempts). ` +
    'You may still be signed in there: reload to continue, then sign out again.'
  );
}

// Signing in again first finishes a logout that never reached the control
// plane, with the old cookie, so the old session ends revoked (review 1, B2);
// the retry is bound to that session (review 2).
// App data that is still pending clearing is retried while this page is open,
// and the user is told it is there (ADR-0003 §9.4). One button per configured
// provider (ADR-0007 §3.1); each account is that provider's (iss, sub), never
// linked to another by email.
function SignedOut({
  retryLogout,
  retryClears,
  notice,
  providers,
}: {
  retryLogout: () => Promise<LogoutOutcome>;
  retryClears: (onPending: (n: number) => void) => ClearingLoop;
  notice?: string;
  providers: Provider[];
}) {
  const [pending, setPending] = useState(hasPendingLogout(localStorage));
  const [left, setLeft] = useState(() => pendingClears(localStorage).length);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const loop = retryClears(setLeft);
    // Another tab may finish or add clears: its writes arrive as storage
    // events. Added ones restart the loop if it had stopped (review S4).
    const onStorage = (e: StorageEvent) => {
      if (e.key !== CLEAR_KEY && e.key !== null) return;
      const n = pendingClears(localStorage).length;
      setLeft(n);
      if (n > 0) loop.kick();
    };
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener('storage', onStorage);
      loop.stop();
    };
  }, [retryClears]);
  return (
    <Card className="mx-auto mt-16 max-w-md">
      <CardHeader>
        <CardTitle>Lem</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <p className="text-sm text-neutral-700">You are signed out.</p>
        {notice !== undefined && <Alert variant="destructive">{notice}</Alert>}
        {pending && (
          <Alert variant="destructive">
            Signing out has not reached Lem yet. It will be retried before you sign in again.
          </Alert>
        )}
        {left > 0 && (
          <Alert variant="destructive">
            App data from {left === 1 ? 'an app' : `${left} apps`} opened here is still in this browser. Lem
            keeps removing it while this page is open. If this message stays, close every Lem tab and window,
            then open Lem here once more to finish.
          </Alert>
        )}
        {providers.map((p) => {
          const href = signInUrl(location.pathname, p.slug);
          return (
            <Button asChild key={p.slug}>
              <a
                href={href}
                aria-disabled={busy}
                onClick={(e) => {
                  if (!hasPendingLogout(localStorage)) return;
                  e.preventDefault();
                  setBusy(true);
                  void retryLogout().then((o) => {
                    setBusy(false);
                    setPending(o.kind === 'pending');
                    if (o.kind !== 'pending') location.assign(href);
                  });
                }}
              >
                Sign in with {p.name}
              </a>
            </Button>
          );
        })}
        <p className="text-xs text-neutral-600">
          Your account&apos;s security is your provider&apos;s: turn on two-step verification there.
        </p>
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
          {link('/sessions', 'Sign-ins')}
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
        <MachineNotices notices={lem.session.notices ?? []} />
        {route.name === 'machines' && <MachineList />}
        {route.name === 'machine' && <MachineView machineId={route.machineId} />}
        {route.name === 'enroll' && <EnrollPage />}
        {route.name === 'sessions' && <SessionsPage />}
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
  const sessionId = useRef<string | null>(null);

  const probe = useCallback(async (): Promise<SessionProbe> => {
    try {
      const me = await api.me();
      return me === null ? { kind: 'none' } : { kind: 'session', id: me.session_id ?? null };
    } catch {
      return { kind: 'unknown' };
    }
  }, [api]);

  const deps = useCallback(
    (channel: BroadcastChannel): SignOutDeps => ({
      storage: localStorage,
      logout: sendLogout,
      session: probe,
      broadcast: () => channel.postMessage('signout'),
      teardownLocal: () => workspace.current?.closeAll(),
      waitForTabs: waitForFrameLocks,
      clearOrigin: (e) => clearOriginInFrame(e, cfg.originSuffix, cfg.originPort),
    }),
    [cfg.originSuffix, cfg.originPort, probe],
  );
  const retryClears = useCallback(
    (onPending: (n: number) => void) =>
      keepClearing(
        {
          storage: localStorage,
          clearOrigin: (e) => clearOriginInFrame(e, cfg.originSuffix, cfg.originPort),
        },
        onPending,
      ),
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
    // Pending clears run once D is interactive, never ahead of it: an
    // origin that cannot clear costs seconds (review 2).
    // This user's (or, signed out, everyone's) only while no tab holds
    // frames, a batch at a time under lem-frames (clearOnLoad).
    const clearInBackground = (userId: string | null = null) => {
      setTimeout(() => void clearOnLoad(deps(channel), userId).catch(() => {}), 0);
    };
    const start = async () => {
      // A sign-out that did not finish (tab closed, crashed, logout failed):
      // the logout is sent again, but only for the session it was meant to
      // end; a newer sign-in drops it.
      const r = await resumeSignOut(deps(channel));
      if (r.signedOut) {
        if (live) setBoot({ state: 'signed-out', notice: gaveUpNotice(r.outcome) });
        clearInBackground();
        return;
      }
      const session = await api.me();
      if (session === null) {
        if (live) setBoot({ state: 'signed-out' });
        clearInBackground();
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
      sessionId.current = session.session_id ?? null;
      if (live) setBoot({ state: 'in', session });
      clearInBackground(session.user.id);
    };
    start().catch(
      (e: unknown) =>
        live && setBoot({ state: 'error', message: e instanceof Error ? e.message : 'Failed.' }),
    );
    // A surviving tab that finds the marker finishes the sign-out too.
    const resume = () => {
      if (signingOut.current) return;
      void resumeSignOut(deps(channel)).then((r) => {
        if (r.signedOut && live) {
          workspace.current = null;
          setBoot({ state: 'signed-out', notice: gaveUpNotice(r.outcome) });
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
      void signOut(deps(channel), sessionId.current)
        .catch((): LogoutOutcome => ({ kind: 'pending', status: null }))
        .then((o) => {
          signingOut.current = false;
          workspace.current = null;
          if (live) setBoot({ state: 'signed-out', notice: gaveUpNotice(o) });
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
  const retryLogout = () => sendPendingLogout({ storage: localStorage, logout: sendLogout, session: probe });
  if (boot.state === 'signed-out')
    return (
      <SignedOut
        retryLogout={retryLogout}
        retryClears={retryClears}
        notice={boot.notice}
        providers={cfg.providers}
      />
    );
  if (boot.state === 'error')
    return (
      <Alert variant="destructive" className="m-4">
        {boot.message}
      </Alert>
    );
  const ws = workspace.current;
  if (ws === null)
    return <SignedOut retryLogout={retryLogout} retryClears={retryClears} providers={cfg.providers} />;
  return (
    <SignedIn
      lem={{
        cfg,
        api,
        signaling,
        session: boot.session,
        workspace: ws,
        signOut: () => signOutRef.current(),
        // The CP revokes every session first; this tab then runs its own
        // sign-out teardown (ADR-0003 §9.4), whose logout finds it revoked.
        signOutEverywhere: async () => {
          await api.logoutAll();
          signOutRef.current();
        },
      }}
    />
  );
}
