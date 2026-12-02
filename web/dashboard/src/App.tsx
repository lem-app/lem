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

import {
  ArrowLeft,
  KeyRound,
  LoaderCircle,
  LogIn,
  LogOut,
  PanelsTopLeft,
  Plus,
  RotateCw,
  Server,
  type LucideIcon,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { HttpApi, signInUrl, type Api } from '@/api/client';
import { SignalingSocket } from '@/api/signaling';
import type { MeResponse } from '@/api/types';
import { LemContext, type Lem } from '@/app-context';
import { Eyebrow, LemLogo } from '@/components/brand';
import { EnrollPage } from '@/components/EnrollPage';
import { MachineList } from '@/components/MachineList';
import { MachineView } from '@/components/MachineView';
import { MachineNotices } from '@/components/MachineNotices';
import { SessionsPage } from '@/components/SessionsPage';
import { WorkspaceView } from '@/components/WorkspaceView';
import { Button } from '@/components/ui/button';
import { Alert, Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import type { DashboardConfig, Provider } from '@/lib/config';
import { navigate, useRoute } from '@/lib/router';
import { useKeyboardViewport } from '@/lib/viewport';
import { cn } from '@/lib/utils';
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
// linked to another by email. On the hosted service (site, spliced by the
// control plane) the logo links to the landing site and the page names its
// Terms and Privacy Policy; a self-hosted control plane shows neither.
export function SignedOut({
  retryLogout,
  retryClears,
  notice,
  providers,
  site,
}: {
  retryLogout: () => Promise<LogoutOutcome>;
  retryClears: (onPending: (n: number) => void) => ClearingLoop;
  notice?: string;
  providers: Provider[];
  site: string | null;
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
  // Arriving from the installer's link: say what signing in is for.
  const enrolling = location.pathname === '/enroll';
  return (
    <div className="flex min-h-dvh flex-col items-center justify-center px-4 py-10">
      <div className="flex w-full max-w-[400px] flex-col gap-6">
        {site !== null ? (
          <a href={site} aria-label="Lem home" className="self-center rounded-sm">
            <LemLogo className="h-7" aria-hidden="true" />
          </a>
        ) : (
          <LemLogo className="h-7 self-center" />
        )}
        <Card>
          <CardHeader className="items-center gap-2 p-7 pb-2 text-center">
            <CardTitle className="text-xl">
              {enrolling ? 'Sign in to add your machine' : 'Sign in to Lem'}
            </CardTitle>
            <CardDescription>
              {enrolling
                ? 'Then type the code your machine is showing, to approve it.'
                : 'Your terminals and apps, from any browser.'}
            </CardDescription>
            <CardDescription data-testid="new-account">
              New to Lem? Signing in for the first time creates your account.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-3 p-7 pt-4">
            <SignedOutNotices notice={notice} pending={pending} left={left} />
            {providers.map((p) => {
              const href = signInUrl(location.pathname, p.slug);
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
                      <LoaderCircle className="animate-spin" aria-hidden="true" />
                    ) : (
                      <LogIn aria-hidden="true" />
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
    </div>
  );
}

const legalLink = 'underline underline-offset-4 hover:text-foreground';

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

function NavLink({
  path,
  current,
  icon: Icon,
  children,
}: {
  path: string;
  current: boolean;
  icon: LucideIcon;
  children: ReactNode;
}) {
  return (
    <a
      href={path}
      aria-current={current ? 'page' : undefined}
      className={cn(
        'relative inline-flex h-9 shrink-0 items-center gap-2 rounded-lg px-3 text-sm font-medium text-secondary-foreground transition-colors hover:bg-muted hover:text-foreground',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
        current &&
          'bg-muted text-foreground after:absolute after:inset-x-3 after:-bottom-[7px] after:h-0.5 after:rounded-full after:bg-brand md:after:-bottom-[11px]',
      )}
      onClick={(e) => {
        e.preventDefault();
        navigate(path);
      }}
    >
      <Icon className="size-4 shrink-0 max-sm:hidden" aria-hidden="true" />
      {children}
    </a>
  );
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const first = parts[0]?.[0] ?? '?';
  const last = parts.length > 1 ? (parts[parts.length - 1]?.[0] ?? '') : '';
  return (first + last).toUpperCase();
}

function SignedIn({ lem }: { lem: Lem }) {
  const route = useRoute();
  const open = useSyncExternalStore(lem.workspace.subscribe, () => lem.workspace.snapshot.tabs.length);
  const { user } = lem.session;
  const onWorkspace = route.name === 'workspace';
  // A tab full screen: the header and the notices leave the page (and the
  // tab order), and the workspace covers the viewport (WorkspaceView).
  const full =
    useSyncExternalStore(lem.workspace.subscribe, () => lem.workspace.snapshot.full !== null) && onWorkspace;
  const kb = useKeyboardViewport();
  const nav = (
    <>
      <NavLink path="/" current={route.name === 'machines' || route.name === 'machine'} icon={Server}>
        Machines
      </NavLink>
      <NavLink path="/workspace" current={onWorkspace} icon={PanelsTopLeft}>
        Workspace
        {open > 0 && (
          <span className="rounded-full bg-foreground px-1.5 text-[11px] leading-4 font-semibold text-background tabular-nums">
            <span className="sr-only">(</span>
            {open}
            <span className="sr-only"> open)</span>
          </span>
        )}
      </NavLink>
      <NavLink path="/enroll" current={route.name === 'enroll'} icon={Plus}>
        Add machine
      </NavLink>
      <NavLink path="/sessions" current={route.name === 'sessions'} icon={KeyRound}>
        Sign-ins
      </NavLink>
    </>
  );
  return (
    <LemContext.Provider value={lem}>
      {/* On the workspace the page is exactly the viewport: the header, the
          notices and the workspace stack in it, and the workspace takes what
          is left (min-h-0 down to the frame), so the terminal never runs
          past the bottom and the page never scrolls. Safari on iOS: the
          keyboard covers the page, so the workspace ends above it
          (lib/viewport.ts). The safe-area insets keep it off the notch and
          the home indicator (index.html: viewport-fit=cover). */}
      <div
        className={cn(
          'flex flex-col pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)]',
          onWorkspace ? 'h-dvh' : 'min-h-dvh',
        )}
        style={onWorkspace && kb !== null ? { height: kb.top + kb.height } : undefined}
      >
        <header
          className={cn(
            'sticky top-0 z-30 border-b border-border bg-background/90 pt-[env(safe-area-inset-top)] backdrop-blur supports-[backdrop-filter]:bg-background/75',
            full && 'hidden',
          )}
        >
          <div className="flex h-14 items-center gap-3 px-3 md:gap-6 md:px-5">
            <a
              href="/"
              className="flex shrink-0 items-center rounded-md p-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={(e) => {
                e.preventDefault();
                navigate('/');
              }}
            >
              <LemLogo className="h-[18px]" />
            </a>
            <nav className="hidden items-center gap-1 md:flex" aria-label="Main">
              {nav}
            </nav>
            <div className="ml-auto flex min-w-0 items-center gap-2">
              <div className="flex min-w-0 items-center gap-2.5" title={user.email ?? user.name}>
                <span
                  aria-hidden="true"
                  className="grid size-8 shrink-0 place-items-center rounded-full bg-highlight text-[12px] font-semibold text-foreground"
                >
                  {initials(user.name)}
                </span>
                {/* One text, "Name (email)", shown on two lines; read out on every width. */}
                <span className="flex min-w-0 flex-col leading-tight max-lg:sr-only">
                  <span className="truncate text-sm font-medium">
                    {user.name}
                    {user.email !== undefined && <span className="sr-only"> (</span>}
                  </span>
                  {user.email !== undefined && (
                    <span className="truncate text-xs text-muted-foreground">
                      {user.email}
                      <span className="sr-only">)</span>
                    </span>
                  )}
                </span>
              </div>
              <Button size="sm" variant="ghost" onClick={lem.signOut}>
                <LogOut aria-hidden="true" />
                <span className="max-sm:sr-only">Sign out</span>
              </Button>
            </div>
          </div>
          <nav
            className="-mt-1 flex h-11 items-center gap-1 overflow-x-auto px-2 pb-1 md:hidden"
            aria-label="Main"
          >
            {nav}
          </nav>
        </header>
        <main
          className={cn(
            'flex flex-1 flex-col',
            onWorkspace ? 'min-h-0 p-2 md:p-3' : 'px-4 py-6 md:px-8 md:py-10',
          )}
        >
          <div className={cn('w-full', onWorkspace ? '' : 'mx-auto max-w-6xl', full && 'hidden')}>
            <MachineNotices notices={lem.session.notices ?? []} more={lem.session.notices_more === true} />
          </div>
          <div className={cn('mx-auto w-full max-w-6xl', onWorkspace && 'hidden')}>
            {route.name === 'machines' && <MachineList />}
            {route.name === 'machine' && <MachineView machineId={route.machineId} />}
            {route.name === 'enroll' && <EnrollPage />}
            {route.name === 'sessions' && <SessionsPage />}
            {route.name === 'not-found' && <NotFound />}
          </div>
          <WorkspaceView visible={onWorkspace} />
        </main>
      </div>
    </LemContext.Provider>
  );
}

function NotFound() {
  return (
    <Card className="mx-auto max-w-md">
      <CardHeader className="items-center p-8 pb-2 text-center">
        <Eyebrow>404</Eyebrow>
        <CardTitle className="text-xl">Nothing here</CardTitle>
        <CardDescription>This address is not a page of Lem.</CardDescription>
      </CardHeader>
      <CardContent className="flex justify-center p-8 pt-4">
        <Button variant="outline" onClick={() => navigate('/')}>
          <ArrowLeft aria-hidden="true" />
          Back to machines
        </Button>
      </CardContent>
    </Card>
  );
}

/** The whole page while Lem starts, or when it could not. */
function Splash({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-dvh flex-col items-center justify-center gap-6 px-4">
      <LemLogo className="h-7" />
      {children}
    </div>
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

  if (boot.state === 'loading')
    return (
      <Splash>
        <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
          <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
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
            <RotateCw aria-hidden="true" />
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
      />
    );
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
