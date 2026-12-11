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

import { ArrowClockwiseIcon, CircleNotchIcon, SignInIcon } from '@phosphor-icons/react';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { HttpApi, signInUrl, type Api } from '@/api/client';
import type { SignalingSocket } from '@/api/signaling';
import type { MeResponse } from '@/api/types';
import { LemLogo } from '@/components/brand';
import { AppShell } from '@/components/shell/AppShell';
import { Button } from '@/components/ui/button';
import {
  Alert,
  Badge,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import type { DashboardConfig, Provider } from '@/lib/config';
import { NoticesStore } from '@/lib/notices';
import { hasOpened, signInReturn, SIGN_OUT_LINE } from '@/lib/own-tab';
import { forgetOnSignOut, INVITATION_PATH, tabStorage } from '@/lib/sharing';
import { navigate } from '@/lib/router';
import { cn } from '@/lib/utils';
import { forgetWorkspaces } from '@/runtime/persist';
import type { Workspaces } from '@/runtime/workspace';
import type { SyncHandle } from '@/runtime/workspace-sync';
import { assertOwnOrigin } from '@/session/me';
import { PageSignIn, pageTeardown } from '@/session/page';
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
  | { state: 'in'; session: MeResponse; notices: NoticesStore; api: Api; signaling: SignalingSocket };

/** What to tell the user when Lem never confirmed a sign-out. */
/** Said when this page's sign-in ended because the browser's session is
 * now another user's (workspace-sync: an answer for another user; a
 * connection refused as user_mismatch). */
const ANOTHER_USER =
  'Someone signed in to Lem in another tab or window of this browser, so you were signed out here. Sign in again to go on.';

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
// linked to another by email. On the hosted service (site, spliced by the
// control plane) the logo links to the landing site and the page names its
// Terms and Privacy Policy; a self-hosted control plane shows neither. A
// staging deployment says "Staging" under the logo.
export function SignedOut({
  retryLogout,
  retryClears,
  notice,
  providers,
  site,
  staging = false,
}: {
  retryLogout: () => Promise<LogoutOutcome>;
  retryClears: (onPending: (n: number) => void) => ClearingLoop;
  notice?: string;
  providers: Provider[];
  site: string | null;
  staging?: boolean;
}) {
  const [pending, setPending] = useState(hasPendingLogout(localStorage));
  const [left, setLeft] = useState(() => pendingClears(localStorage).length);
  const [busy, setBusy] = useState(false);
  // This browser opened resources in their own tab: their data stays here
  // after sign-out until each is opened again (ADR-0014 §8, §20 D4).
  const [opened] = useState(() => hasOpened(localStorageOrNull()));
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
  // Arriving from the installer's link: say what signing in is for.
  const enrolling = location.pathname === '/enroll';
  // Arriving from an invitation's link (its token waits in this tab).
  const invited = location.pathname === INVITATION_PATH;
  return (
    <Viewport className="px-4 py-10">
      <div className="flex w-full max-w-[400px] flex-col gap-6">
        {site !== null ? (
          <a href={site} aria-label="Lem home" className="self-center rounded-sm">
            <LemLogo className="h-7" aria-hidden="true" />
          </a>
        ) : (
          <LemLogo className="h-7 self-center" />
        )}
        {staging && (
          <Badge variant="warning" className="-mt-3 self-center">
            Staging
          </Badge>
        )}
        <Card>
          <CardHeader className="items-center gap-2 p-7 pb-2 text-center">
            <CardTitle className="text-xl">
              {enrolling
                ? 'Sign in to add your machine'
                : invited
                  ? 'Sign in to see your invitation'
                  : 'Sign in to Lem'}
            </CardTitle>
            <CardDescription>
              {enrolling
                ? 'Then type the code your machine is showing, to approve it.'
                : invited
                  ? "Someone invited you to a terminal on Lem. Sign in to see who it's from and choose whether to accept."
                  : 'Your terminals and apps, from any browser.'}
            </CardDescription>
            {invited && (
              <CardDescription data-testid="invited-hint">
                If the invitation was sent to your email, sign in with the account for that address.
              </CardDescription>
            )}
            <CardDescription data-testid="new-account">
              {invited
                ? 'New to Lem? It gives you your terminals and apps from any browser. Signing in for the first time creates your account.'
                : 'New to Lem? Signing in for the first time creates your account.'}
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-3 p-7 pt-4">
            <SignedOutNotices notice={notice} pending={pending} left={left} />
            {opened && (
              <p className="text-sm text-muted-foreground" data-testid="own-tab-signout-line">
                {SIGN_OUT_LINE}
              </p>
            )}
            {providers.map((p) => {
              // A /tab/ page comes back to itself, and only when it is one.
              const href = signInUrl(signInReturn(location.pathname), p.slug);
              return (
                <Button asChild key={p.slug} size="lg" className="w-full">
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
                    {busy ? (
                      <CircleNotchIcon className="animate-spin" aria-hidden="true" />
                    ) : (
                      <SignInIcon aria-hidden="true" />
                    )}
                    Sign in with {p.name}
                  </a>
                </Button>
              );
            })}
          </CardContent>
        </Card>
        {site !== null && (
          <p className="text-center text-xs leading-relaxed text-muted-foreground">
            By signing in, you agree to the{' '}
            <a href={`${site}/terms/`} className={legalLink}>
              Terms
            </a>{' '}
            and{' '}
            <a href={`${site}/privacy/`} className={legalLink}>
              Privacy Policy
            </a>
            .
          </p>
        )}
      </div>
    </Viewport>
  );
}

/**
 * A page on its own (signing in, starting), fixed to the viewport and
 * centred in it, scrolling inside when it does not fit: the document never
 * scrolls, as under the signed-in shell (AppShell), so no viewport unit
 * Safari sizes past what it shows can make it.
 */
function Viewport({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <div className="fixed inset-0 overflow-y-auto overscroll-contain" data-page-scroll="">
      <div className={cn('flex min-h-full flex-col items-center justify-center', className)}>{children}</div>
    </div>
  );
}

const legalLink = 'underline underline-offset-4 hover:text-foreground';

function localStorageOrNull(): Storage | null {
  try {
    return localStorage;
  } catch {
    return null;
  }
}

/** What is still pending from an earlier sign-out, as callouts. */
function SignedOutNotices({ notice, pending, left }: { notice?: string; pending: boolean; left: number }) {
  return (
    <>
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
    </>
  );
}

/** The whole page while Lem starts, or when it could not. */
function Splash({ children }: { children: ReactNode }) {
  return (
    <Viewport className="gap-6 px-4">
      <LemLogo className="h-7" />
      {children}
    </Viewport>
  );
}

export function App({
  cfg,
  invitationCaptured = false,
}: {
  cfg: DashboardConfig;
  /** This page load brought an invitation's token (captureInvitation). */
  invitationCaptured?: boolean;
}) {
  // Unbound: it reads GET /v1/me only. A sign-in's own API is bound to its
  // user (PageSignIn).
  const api = useMemo(() => new HttpApi(), []);
  const [boot, setBoot] = useState<Boot>({ state: 'loading' });
  const workspace = useRef<Workspaces | null>(null);
  const workspaceSync = useRef<SyncHandle | null>(null);
  const signingOut = useRef(false);
  const signOutRef = useRef<(then?: string) => void>(() => {});
  const sessionId = useRef<string | null>(null);
  const page = useRef<PageSignIn | null>(null);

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
      // This tab's own sign-out, and a resumed one: the page's sign-in ends
      // as every other way it ends (PageSignIn.end).
      teardownLocal: pageTeardown(
        () => page.current,
        () => workspace.current?.closeAll(),
      ),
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
    // Signed out, however: what this tab kept for sharing goes (the share
    // being made, open markers, an invitation's link).
    const forgetSharing = () => forgetOnSignOut(tabStorage(), false);
    // Another tab signed out: this tab's frames go first (ADR-0003 §9.4).
    channel.onmessage = (e: MessageEvent) => {
      if (e.data !== 'signout') return;
      forgetSharing();
      page.current?.end();
      workspace.current?.closeAll();
      workspace.current = null;
      // Whatever this tab wrote before it heard (the rail's state) goes.
      forgetWorkspaces(localStorage);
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
        forgetSharing();
        if (live) setBoot({ state: 'signed-out', notice: gaveUpNotice(r.outcome) });
        clearInBackground();
        return;
      }
      const session = await api.me();
      if (session === null) {
        // Signed out on load. An invitation's token stays only if this
        // load brought it, on its page: the invitee is about to sign in
        // for it. One kept from before may be someone else's, and goes
        // (a sign-in abandoned and reloaded here means opening the link
        // again).
        forgetOnSignOut(tabStorage(), invitationCaptured && location.pathname === INVITATION_PATH);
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
      // Another user's rail state is removed. The workspace itself is the
      // control plane's, read now (first paint does not wait for it).
      forgetWorkspaces(localStorage, session.user.id);
      // Unmounted meanwhile: no workspace (nor its sync) outlives this run.
      if (!live) return;
      // The browser's session became another user's (signed in in another
      // tab or window): this page's sign-in has ended. Its frames, its
      // workspace sync and its signaling socket stop, and it says so; the
      // other user's workspace is never shown or written here, nor any of
      // their resources framed. Whichever request finds it out first
      // (user_mismatch, or the socket's 4003) ends it (PageSignIn).
      const p = new PageSignIn(
        cfg,
        api,
        session.user.id,
        () => {
          forgetSharing();
          if (workspace.current === p.workspace) workspace.current = null;
          if (live) setBoot({ state: 'signed-out', notice: ANOTHER_USER });
        },
        undefined,
        { panes: session.panes === true },
      );
      page.current = p;
      workspace.current = p.workspace;
      workspaceSync.current = p.sync;
      p.sync.start();
      sessionId.current = session.session_id ?? null;
      const notices = new NoticesStore(p.api, {
        notices: session.notices ?? [],
        more: session.notices_more === true,
      });
      if (live) setBoot({ state: 'in', session, notices, api: p.api, signaling: p.signaling });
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
        if (r.signedOut) forgetSharing();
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
    const doSignOut = (then?: string) => {
      if (signingOut.current) return;
      signingOut.current = true;
      // What this tab kept for sharing goes; the invitation's link only
      // stays for the switch of account made for it.
      forgetOnSignOut(tabStorage(), then === INVITATION_PATH);
      void signOut(deps(channel), sessionId.current)
        .catch((): LogoutOutcome => ({ kind: 'pending', status: null }))
        .then((o) => {
          signingOut.current = false;
          workspace.current = null;
          if (live) setBoot({ state: 'signed-out', notice: gaveUpNotice(o) });
          navigate(then ?? '/');
        });
    };
    signOutRef.current = doSignOut;
    return () => {
      live = false;
      // Unmounted (or run again): this run's sign-in ends here.
      page.current?.end();
      page.current = null;
      workspaceSync.current?.stop();
      workspaceSync.current = null;
      workspace.current?.closeAll();
      workspace.current = null;
      channel.close();
      window.removeEventListener('pageshow', resume);
      document.removeEventListener('resume', resume);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [api, cfg, deps, invitationCaptured]);

  if (boot.state === 'loading')
    return (
      <Splash>
        <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
          <CircleNotchIcon className="size-4 animate-spin" aria-hidden="true" />
          Loading…
        </p>
      </Splash>
    );
  const retryLogout = () => sendPendingLogout({ storage: localStorage, logout: sendLogout, session: probe });
  if (boot.state === 'signed-out')
    return (
      <SignedOut
        retryLogout={retryLogout}
        retryClears={retryClears}
        notice={boot.notice}
        providers={cfg.providers}
        site={cfg.site}
        staging={cfg.staging}
      />
    );
  if (boot.state === 'error')
    return (
      <Splash>
        <div className="flex w-full max-w-md flex-col gap-3">
          <Alert variant="destructive">
            <p className="font-medium">Lem could not start.</p>
            <p>{boot.message}</p>
          </Alert>
          <Button variant="outline" className="self-center" onClick={() => location.reload()}>
            <ArrowClockwiseIcon aria-hidden="true" />
            Reload
          </Button>
        </div>
      </Splash>
    );
  const ws = workspace.current;
  if (ws === null)
    return (
      <SignedOut
        retryLogout={retryLogout}
        retryClears={retryClears}
        providers={cfg.providers}
        site={cfg.site}
        staging={cfg.staging}
      />
    );
  return (
    <AppShell
      lem={{
        cfg,
        api: boot.api,
        signaling: boot.signaling,
        session: boot.session,
        workspace: ws,
        workspaceSync: workspaceSync.current ?? undefined,
        machineNotices: boot.notices,
        signOut: () => signOutRef.current(),
        signOutTo: (path) => signOutRef.current(path),
        // The CP revokes every session first; this tab then runs its own
        // sign-out teardown (ADR-0003 §9.4), whose logout finds it revoked.
        signOutEverywhere: async () => {
          await boot.api.logoutAll();
          signOutRef.current();
        },
      }}
    />
  );
}
