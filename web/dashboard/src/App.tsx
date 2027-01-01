// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { ArrowClockwiseIcon, CircleNotchIcon } from '@phosphor-icons/react';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { LemLogo } from '@lem/design-system/react/brand';
import { Button } from '@lem/design-system/react/button';
import {
  Alert,
  Badge,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@lem/design-system/react/card';
import { HttpApi, signInUrl, type Api } from '@/api/client';
import type { SignalingSocket } from '@/api/signaling';
import type { MeResponse } from '@/api/types';
import { ProviderButtons } from '@/components/ProviderButtons';
import { AppShell } from '@/components/shell/AppShell';
import { TrustQuestion } from '@/components/TrustQuestion';
import { Viewport } from '@/components/Viewport';
import type { DashboardConfig, Provider } from '@/lib/config';
import { NoticesStore } from '@/lib/notices';
import { restartAnswered, signInReturn, signOutLine } from '@/lib/own-tab';
import { forgetOnSignOut, INVITATION_PATH, isInvitationPath, leavePage, tabStorage } from '@/lib/sharing';
import { navigate } from '@/lib/router';
import type { Lock } from '@/lock/keeper';
import { SHORT_LIFE } from '@/lock/statements';
import { knewAny } from '@/lock/store';
import { ADD_PATH } from '@/lib/add-link';
import { clock } from '@/lib/utils';
import { forgetPageKeys } from '@/runtime/app-pages';
import { forgetWorkspaces } from '@/runtime/persist';
import { AccountStore, forgetAccounts } from '@/machine/names-store';
import type { Names } from '@/machine/open-names';
import type { SealedAccount } from '@/machine/sealed-account';
import { notifierFor } from '@/runtime/notify';
import { dropPush, forgetPush, pusherFor } from '@/runtime/push';
import type { Workspaces } from '@/runtime/workspace';
import type { SyncHandle } from '@/runtime/workspace-sync';
import { SignInEnd } from '@/session/end';
import { assertOwnOrigin } from '@/session/me';
import { PageSignIn, pageTeardown } from '@/session/page';
import { CLEAR_KEY, pendingClears } from '@/session/origins';
import { owesUntrust, oweUntrust, trustNow } from '@/lock/trust';
import { ToldTrust } from '@/session/told';
import { clearUntrusted } from '@/session/lock-left';
import {
  MAX_LOGOUT_ATTEMPTS,
  SESSION_CHANNEL,
  clearOriginInFrame,
  clearOnLoad,
  clearOthers,
  forgetEnded,
  forgetHere,
  hasPendingLogout,
  keepClearing,
  keepClearingOthers,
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
import { askOnReturn, endOf, owesNo, sayNo, sendUntrust, toAsk } from '@/session/trust';
import type { AddTrip } from '@/session/add-press';
import { takeTrip, waitingTrip, type PressedFor, type Trip } from '@/session/step-up';
import { pressHolds, pressTrust } from '@/session/trust-press';
import { forgetBrowser, markTrusted, markUntrusted, pendOrigins, untrustedUser } from '@/session/untrusted';
import { forget } from '@/session/waiting';

// How a browser that is not trusted was signed out.
type Left = { by: 'limit'; at: number } | { by: 'person'; provider: Provider | null };

type Boot =
  | { state: 'loading' }
  | { state: 'asking'; failed: boolean; trust: () => boolean; sayNo: () => Promise<void> }
  | { state: 'signed-out'; notice?: string; left?: Left }
  | { state: 'error'; message: string }
  | {
      state: 'in';
      session: MeResponse;
      notices: NoticesStore;
      api: Api;
      signaling: SignalingSocket;
      lock: Lock;
      names: Names;
      sealed: SealedAccount;
    };

const ANOTHER_USER =
  'Someone signed in to Lem in another tab or window of this browser, so you were signed out here. Sign in again to go on.';

// The cookie changes as another tab trusts this browser.
const COOKIE_MS = 500;

function gaveUpNotice(o: LogoutOutcome): string | undefined {
  if (o.kind !== 'gave-up') return undefined;
  const why = o.status === null ? 'no answer' : `HTTP ${o.status}`;
  return (
    `Lem did not confirm the sign-out (${why}, after ${o.attempts} of at most ${MAX_LOGOUT_ATTEMPTS} attempts). ` +
    'You may still be signed in there: reload to continue, then sign out again.'
  );
}

// Signing in again first finishes a logout that never reached the control plane, with the old
// cookie, so the old session ends revoked. Each account is its provider's (iss, sub), never linked
// by email.
export function SignedOut({
  retryLogout,
  retryClears,
  notice,
  left: how,
  providers,
  site,
  staging = false,
}: {
  retryLogout: () => Promise<LogoutOutcome>;
  retryClears: (onPending: (n: number) => void) => ClearingLoop;
  notice?: string;
  left?: Left;
  providers: Provider[];
  site: string | null;
  staging?: boolean;
}) {
  const [pending, setPending] = useState(hasPendingLogout(localStorage));
  const [left, setLeft] = useState(() => pendingClears(localStorage).length);
  const [ownTabs] = useState(() => signOutLine(localStorageOrNull()));
  useEffect(() => {
    const loop = retryClears(setLeft);
    // Another tab may finish or add clears: added ones restart the loop if it had stopped.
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
  const enrolling = location.pathname === ADD_PATH;
  const invited = isInvitationPath(location.pathname);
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
          <CardHeader className="items-center gap-2 px-5 pb-2 pt-7 text-balance text-center sm:px-7">
            <CardTitle className="text-xl">
              {enrolling
                ? 'Sign in to add your machine'
                : invited
                  ? 'Sign in to see your invitation'
                  : 'Sign in to Lem'}
            </CardTitle>
            <CardDescription>
              {enrolling
                ? 'Your machine is waiting. Sign in, then add it to your account.'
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
                ? 'New to Lem? It gives you your terminals and apps from any browser. Signing in creates your account.'
                : 'New to Lem? Signing in creates your account.'}
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-3 px-5 pb-7 pt-4 sm:px-7">
            <SignedOutNotices notice={notice} pending={pending} left={left} />
            {how !== undefined && (
              <LeftLines
                how={how}
                cleared={notice === undefined && !pending && left === 0 && ownTabs === null && !knewAny()}
              />
            )}
            {ownTabs !== null && (
              <p className="text-sm text-muted-foreground" data-testid="own-tab-signout-line">
                {ownTabs}
              </p>
            )}
            <ProviderButtons
              providers={providers}
              hrefFor={(p) => signInUrl(signInReturn(location.pathname), p.slug)}
              beforeLeave={() => {
                askOnReturn(tabStorage());
                return hasPendingLogout(localStorage)
                  ? retryLogout().then((o) => {
                      setPending(o.kind === 'pending');
                      return o.kind !== 'pending';
                    })
                  : null;
              }}
            />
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

function LeftLines({ how, cleared }: { how: Left; cleared: boolean }) {
  if (how.by === 'limit')
    return (
      <p role="status" className="text-sm text-muted-foreground">
        You were signed out at {clock(how.at)}.
      </p>
    );
  const { provider } = how;
  return (
    <div className="flex flex-col gap-3 text-sm text-muted-foreground">
      {cleared && (
        <p role="status">You&apos;re signed out, and your account was removed from this browser.</p>
      )}
      {provider !== null && <p>You may still be signed in to {provider.name} here.</p>}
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
  addCaptured = false,
}: {
  cfg: DashboardConfig;
  invitationCaptured?: boolean;
  addCaptured?: boolean;
}) {
  const api = useMemo(() => new HttpApi(), []);
  const [boot, setBoot] = useState<Boot>({ state: 'loading' });
  const workspace = useRef<Workspaces | null>(null);
  const workspaceSync = useRef<SyncHandle | null>(null);
  const signingOut = useRef(false);
  const signOutRef = useRef<(then?: string) => void>(() => {});
  const sessionId = useRef<string | null>(null);
  const pressedFor = useRef<PressedFor | null>(null);
  const addTrip = useRef<AddTrip | null>(null);
  const page = useRef<PageSignIn | null>(null);
  const end = useRef<SignInEnd | null>(null);
  const provider = useRef<Provider | null>(null);
  const lookAgain = useRef<(tell?: boolean) => Promise<void>>(async () => {});
  const pressedStop = useRef(() => {});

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
    let answer: (() => void) | null = null;
    const forgetSharing = () => {
      forgetOnSignOut(tabStorage(), false);
      restartAnswered(tabStorage());
      forget(tabStorage(), 'no');
      forget(tabStorage(), 'trip');
      pressedFor.current = null;
    };
    const pastEnd = (): Left | undefined => {
      const at = end.current?.at ?? null;
      return at !== null && Date.now() >= at ? { by: 'limit', at } : undefined;
    };
    channel.onmessage = (e: MessageEvent) => {
      if (e.data === 'trust') {
        if (answer !== null) answer();
        else void end.current?.look();
        return;
      }
      // Another tab signed out: this tab's frames go first.
      if (e.data !== 'signout') return;
      const left = pastEnd();
      forgetSharing();
      page.current?.end();
      workspace.current?.closeAll();
      workspace.current = null;
      forgetHere(localStorage);
      if (live) setBoot({ state: 'signed-out', left });
    };
    // What the control plane last said of this browser, here and in what it keeps.
    const follow = (p: PageSignIn, me: MeResponse, asked: number, first: boolean) => {
      const was = p.told.now().is;
      p.told.tell(me, asked);
      const { is } = trustNow(p.userId, p.told.now());
      if (end.current !== null) end.current.at = endOf(me);
      sessionId.current = me.session_id ?? null;
      if (is === 'trusted') {
        markTrusted(localStorage);
        if (first || was === 'short') void pusherFor(p.userId).start();
        return;
      }
      markUntrusted(localStorage, p.userId);
      if (!first && was === 'short') return;
      notifierFor(p.userId).turnOff();
      forgetPush();
      void dropPush();
    };
    lookAgain.current = async (tell = false) => {
      if (tell) channel.postMessage('trust');
      await end.current?.look();
    };
    // The session this page goes by, once the question that follows a sign-in is out of the way.
    const signedIn = async (trip: Trip | null): Promise<{ session: MeResponse; asked: number } | null> => {
      let pressed = false;
      for (let loaded = true; ; loaded = false) {
        let at = Date.now();
        let me = await api.me();
        if (me === null && untrustedUser(localStorage) !== null) {
          await new Promise((r) => setTimeout(r, COOKIE_MS));
          at = Date.now();
          me = await api.me();
        }
        if (me === null) return null;
        // The labels and every signature use this origin; the CP must agree.
        assertOwnOrigin(me, cfg.cpOrigin);
        const session = me;
        const asked = api.forUser(
          session.user.id,
          () => {
            if (live) setBoot({ state: 'signed-out', notice: ANOTHER_USER });
          },
          () => true,
        );
        const no = () => {
          forget(tabStorage(), 'trip');
          return sayNo(tabStorage(), session, asked, () => void lookAgain.current(true));
        };
        if (loaded) {
          // Before a Not now still to be heard: the press is the later word.
          if (trip !== null && pressHolds(trip, session)) {
            forget(tabStorage(), 'no');
            pressed = true;
            // Refused, or its answer lost: the next look says which.
            await asked.trustBrowser().catch(() => {});
            continue;
          }
          if (owesNo(tabStorage(), session)) {
            forget(tabStorage(), 'ask');
            await no();
            channel.postMessage('trust');
            continue;
          }
          forget(tabStorage(), 'no');
        }
        if (endOf(session) === null || !(pressed || toAsk(tabStorage(), session))) {
          forget(tabStorage(), 'ask');
          if (pressed) channel.postMessage('trust');
          if (endOf(session) === null && trip?.trust === session.session_id)
            pressedFor.current = trip?.what ?? null;
          return { session, asked: at };
        }
        const failed = pressed;
        await new Promise<void>((resolve) => {
          answer = resolve;
          const trust = () => pressTrust(tabStorage(), session, location.pathname);
          const notNow = async () => {
            await no();
            channel.postMessage('trust');
            resolve();
          };
          if (live) setBoot({ state: 'asking', failed, trust, sayNo: notNow });
        });
        answer = null;
        pressed = false;
        forget(tabStorage(), 'ask');
      }
    };
    // Pending clears run once D is interactive, never ahead of it: an origin that cannot clear
    // costs seconds.
    const clearInBackground = (userId: string | null = null) => {
      setTimeout(() => void clearOnLoad(deps(channel), userId).catch(() => {}), 0);
    };
    const signedOut = () => {
      forget(tabStorage(), 'ask');
      forget(tabStorage(), 'no');
      forgetEnded(localStorage);
      // An invitation's token or a machine's link stays only if this load brought it, on its
      // page: one kept from before may be someone else's.
      forgetOnSignOut(
        tabStorage(),
        invitationCaptured && location.pathname === INVITATION_PATH,
        addCaptured && location.pathname === ADD_PATH,
      );
      if (live) setBoot({ state: 'signed-out' });
      clearInBackground();
    };
    const start = async () => {
      const waiting = waitingTrip(tabStorage());
      const trip = takeTrip(tabStorage());
      addTrip.current = waiting === null ? null : { trip: waiting, back: trip !== null };
      // The logout is sent again only for the session it was meant to end; a newer sign-in drops
      // it.
      const r = await resumeSignOut(deps(channel));
      if (r.signedOut) {
        forgetSharing();
        if (live) setBoot({ state: 'signed-out', notice: gaveUpNotice(r.outcome) });
        clearInBackground();
        return;
      }
      const signIn = await signedIn(trip);
      await clearUntrusted(signIn?.session.session_id ?? null);
      if (signIn === null) {
        signedOut();
        return;
      }
      const { session, asked } = signIn;
      // What this browser kept of another user's names goes before anything here waits.
      void new AccountStore({ cpOrigin: cfg.cpOrigin, id: session.user.id }).load();
      // Another user's app origins in this profile are cleared before this user's inventory
      // renders.
      await clearOthers(deps(channel), session.user.id);
      const before = untrustedUser(localStorage);
      if (before !== null && before !== session.user.id) {
        pendOrigins(localStorage);
        forgetBrowser(localStorage);
      }
      forgetWorkspaces(localStorage, session.user.id);
      forgetPageKeys(tabStorage(), session.user.id);
      // Unmounted meanwhile: no workspace (nor its sync) outlives this run.
      if (!live) return;
      // The browser's session became another user's: this page's sign-in ends, and the other user's
      // workspace and resources are never shown, written or framed here.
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
        session.lock === true,
        session.user,
        new ToldTrust(session, asked),
        session.screen_half,
        session.sealed_names === true,
      );
      page.current = p;
      end.current = new SignInEnd(p, () => signingOut.current, {
        there: (me, at) => {
          follow(p, me, at, false);
          setBoot((b) => (b.state === 'in' ? { ...b, session: me } : b));
        },
        over: () => {
          if (p.told.now().is === 'short') return doSignOut({ ended: true });
          p.end();
          workspace.current = null;
          signedOut();
        },
      });
      follow(p, session, asked, true);
      workspace.current = p.workspace;
      workspaceSync.current = p.sync;
      p.sync.start();
      const tellStop = () =>
        void sendUntrust(p.told.now().session, p.api, () => p.ended).then(() => lookAgain.current(true));
      // This answer may be from before a press in this browser that has been heard since.
      if (owesUntrust(p.told.now().session)) tellStop();
      else if (p.told.now().is !== trustNow(p.userId, p.told.now()).is) void lookAgain.current();
      pressedStop.current = () => {
        const at = Date.now();
        oweUntrust(p.told.now().session);
        p.lock.endPass();
        const short_session = { ends_at: at + SHORT_LIFE * 1000 };
        const now = sessionId.current === null ? {} : { session_id: sessionId.current };
        follow(p, { ...session, ...now, short_session }, at, false);
        tellStop();
      };
      const notices = new NoticesStore(p.api, {
        notices: session.notices ?? [],
        more: session.notices_more === true,
      });
      if (live)
        setBoot({
          state: 'in',
          session,
          notices,
          api: p.api,
          signaling: p.signaling,
          lock: p.lock,
          names: p.names,
          sealed: p.sealed,
        });
      clearInBackground(session.user.id);
      keepClearingOthers(deps(channel), session.user.id, p.workspace.signal);
    };
    start().catch(
      (e: unknown) =>
        live && setBoot({ state: 'error', message: e instanceof Error ? e.message : 'Failed.' }),
    );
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
    // ended: the server ended it, and the page stays where it is for whoever signs in again.
    const doSignOut = ({ then, ended = false }: { then?: string; ended?: boolean } = {}) => {
      if (signingOut.current) return;
      signingOut.current = true;
      const left: Left | undefined = !ended
        ? page.current?.told.now().is === 'short'
          ? { by: 'person', provider: provider.current }
          : undefined
        : pastEnd();
      forgetOnSignOut(tabStorage(), then === INVITATION_PATH);
      restartAnswered(tabStorage());
      forget(tabStorage(), 'no');
      forget(tabStorage(), 'trip');
      void signOut(deps(channel), sessionId.current)
        .catch((): LogoutOutcome => ({ kind: 'pending', status: null }))
        .then((o) => {
          signingOut.current = false;
          workspace.current = null;
          if (live) setBoot({ state: 'signed-out', notice: gaveUpNotice(o), left });
          if (!ended) navigate(then ?? '/');
        });
    };
    signOutRef.current = (then) => doSignOut({ then });
    return () => {
      live = false;
      page.current?.end();
      page.current = null;
      end.current = null;
      workspaceSync.current?.stop();
      workspaceSync.current = null;
      workspace.current?.closeAll();
      workspace.current = null;
      channel.close();
      window.removeEventListener('pageshow', resume);
      document.removeEventListener('resume', resume);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [api, cfg, deps, invitationCaptured, addCaptured]);

  const current = boot.state === 'in' ? boot : null;
  const pageApi = current?.api ?? null;
  const endsAt = current === null ? null : endOf(current.session);
  useEffect(() => {
    if (endsAt === null) return;
    return end.current?.start();
  }, [endsAt]);
  // The provider to name as the person signs out: by then it is too late to ask.
  const untrusted = endsAt !== null;
  useEffect(() => {
    const [only, other] = cfg.providers;
    provider.current = other === undefined ? (only ?? null) : null;
    if (!untrusted || pageApi === null || other === undefined) return;
    let live = true;
    pageApi.sessions().then(
      (l) => {
        if (live) provider.current = cfg.providers.find((p) => p.name === l.provider) ?? null;
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [cfg.providers, untrusted, pageApi]);

  // Signed out, however it came about: this browser keeps no push subscription for Lem, and no
  // account keys. The browser being another user's, what it keeps may be theirs: this page's sign-in
  // has removed its own.
  const out = boot.state === 'signed-out';
  const theirs = boot.state === 'signed-out' && boot.notice === ANOTHER_USER;
  useEffect(() => {
    if (!out) return;
    void dropPush();
    if (!theirs) void forgetAccounts();
  }, [out, theirs]);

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
  if (boot.state === 'asking')
    return <TrustQuestion failed={boot.failed} trust={boot.trust} sayNo={boot.sayNo} />;
  if (boot.state === 'signed-out')
    return (
      <SignedOut
        retryLogout={retryLogout}
        retryClears={retryClears}
        notice={boot.notice}
        left={boot.left}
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
        lock: boot.lock,
        names: boot.names,
        sealed: boot.sealed,
        signOut: () => signOutRef.current(),
        signOutTo: (path) => signOutRef.current(path),
        // The CP revokes every session first; this tab's own teardown then finds its logout
        // revoked.
        signOutEverywhere: async () => {
          await boot.api.logoutAll();
          signOutRef.current();
        },
        stopTrusting: () => pressedStop.current(),
        takePressedFor: () => {
          const what = pressedFor.current;
          pressedFor.current = null;
          return what;
        },
        takeAddTrip: () => {
          const ended = addTrip.current;
          addTrip.current = null;
          return ended;
        },
        // A new sign-in, for confirming this one makes it no longer. Where the provider is not known the
        // person picks it.
        signInAgain: () => {
          const by = provider.current;
          if (by === null) return signOutRef.current(location.pathname);
          askOnReturn(tabStorage(), boot.session.session_id);
          leavePage.to(signInUrl(signInReturn(location.pathname), by.slug));
        },
      }}
    />
  );
}
