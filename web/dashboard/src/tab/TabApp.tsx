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
 * The tab shell's page (ADR-0014 §6, §7, §8, §13): the Lem bar over the one
 * frame, the interstitial, the end screens and the refusals. Every name is
 * the control plane's (tab.me), set as text, never markup and never a
 * frame's.
 */

import { ArrowSquareOutIcon, DotsThreeIcon, UsersIcon, UsersThreeIcon } from '@phosphor-icons/react';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react';
import type { PresenceEntry, ShareRole, TabMeResponse, TabShare } from '@/api/types';
import { Dot, LemLogo } from '@/components/brand';
import { ConnectionDetails } from '@/components/dialogs/ConnectionDetails';
import { ROLE_ICON, Text } from '@/components/sharing/bits';
import { GuestMarker, personName, roleWord } from '@/components/sharing/Presence';
import { Button } from '@/components/ui/button';
import { Popover } from '@/components/ui/popover';
import { Switch } from '@/components/ui/switch';
import { Tooltip } from '@/components/ui/tooltip';
import { CopyQuestion, type CopyWords } from '@/components/workspace/CopyAsk';
import { chipTone, connecting, pathWord, reconnecting, statusLabel, tone } from '@/components/workspace/conn';
import { StillLoading } from '@/components/workspace/StillLoading';
import { useArming } from '@/lib/arming';
import { PresenceContext, usePresenceOf } from '@/lib/presence-store';
import { plain, toastName } from '@/lib/sharing';
import { cn } from '@/lib/utils';
import { useKeyboardViewport } from '@/lib/viewport';
import { guestText, type ConnSnapshot, type ResourceConnection } from '@/runtime/connection';
import { keysBack } from '@/runtime/focus-guard';
import type { ProgramCopy } from '@/runtime/program-copy';
import type { End } from './session';
import { accountName, machineAlias, resourceName, type Screen, type TabShell } from './shell';

/** The bar's role words (§7.1). */
export const ROLE_WORD: Record<ShareRole, string> = {
  'terminal.viewer': 'View only',
  'terminal.typist': 'Can type',
  'app.user': 'Can use',
};

export const TAB_COPY_WORDS: CopyWords = {
  question: 'A program in this terminal wants to copy to your clipboard.',
  note: 'Allow holds for this tab only.',
  allow: 'Allow in this tab',
};

export const REFUSED_TEXT = {
  browser:
    "This browser can't open Lem in its own tab. Use Workspaces, or a current Chrome, Edge, Firefox or Safari.",
  config: "This address isn't set up for Lem.",
} as const;

/** What each end says (§8; ADR-0013 §11's words where it has them). */
export function endWords(
  e: End,
  kind: 'terminal' | 'app' | null,
): { title: string; body: string; action: 'sign_in' | 'open' | 'workspace' } {
  const noun = kind ?? 'resource';
  switch (e.state) {
    case 'signed_out':
      return { title: 'Signed out of Lem', body: `Sign in to open this ${noun} again.`, action: 'sign_in' };
    case 'expired':
      return {
        title: 'Your Lem session ended',
        body: `Sign in again to go on with this ${noun}.`,
        action: 'sign_in',
      };
    case 'share_ended':
      return {
        title: `This ${noun} is no longer shared with you`,
        body: 'Its owner stopped sharing it, or the access ended.',
        action: 'workspace',
      };
    case 'gone':
      return {
        title: `This ${noun} is gone`,
        body: 'It was removed, or its machine was.',
        action: 'workspace',
      };
    case 'replaced':
      return {
        title: 'This tab was closed by Lem',
        body: 'Too many tabs were open for this sign-in. Open it again to go on.',
        action: 'open',
      };
    case 'rekeyed':
      return {
        title: 'This tab was opened again elsewhere',
        body: 'Open it again here to go on.',
        action: 'open',
      };
    case 'unknown':
    case 'none':
      return { title: 'This tab is not signed in', body: 'Open it again to go on.', action: 'open' };
  }
}

function Centered({ children }: { children: ReactNode }) {
  return (
    <main className="flex h-dvh flex-col items-center justify-center gap-4 overflow-auto p-6 text-center">
      <LemLogo className="h-6" />
      <div className="flex max-w-md flex-col items-center gap-3">{children}</div>
    </main>
  );
}

/** The page where the shell cannot run at all (§1: Web Locks, WebCrypto,
 * IndexedDB), or is not on a tab host. */
export function Refusal({ text, workspace }: { text: string; workspace: string | null }) {
  return (
    <Centered>
      <p data-testid="tab-refused">{text}</p>
      {workspace !== null && <WorkspaceLink href={workspace} />}
    </Centered>
  );
}

/** The bar's way back (ADR-0015 §9): Workspaces, showing this resource's
 * pane. Only shows: the dashboard opens nothing from it. */
export function workspacesHref(base: string, me: Pick<TabMeResponse, 'machine_id' | 'resource'>): string {
  const q = new URLSearchParams({ m: me.machine_id, r: me.resource });
  return `${base}?${q.toString()}`;
}

function WorkspaceLink({ href, className }: { href: string; className?: string }) {
  return (
    <Button asChild size="xs" variant="ghost" className={className}>
      <a href={href} target="_blank" rel="noopener noreferrer" data-testid="tab-workspace">
        Workspaces
        <ArrowSquareOutIcon aria-hidden="true" />
      </a>
    </Button>
  );
}

export function TabApp({ shell, workspace }: { shell: TabShell; workspace: string }) {
  const screen: Screen = useSyncExternalStore(shell.subscribe, shell.getScreen);
  // A page the bfcache gave back, asking whether its session lives: what
  // it shows stays mounted in its place (its frame, its connection),
  // covered and taking nothing until the answer (§8, S3-3).
  const checking = (screen.s === 'live' || screen.s === 'interstitial') && screen.checking === true;
  // The page under the cover takes nothing: no focus, keys or clicks (a
  // focused Open the cover hides, or keys typed into the terminal, N3).
  // Always this one wrapper, so the cover's coming and going never
  // remounts the page; `contents` gives it no box of its own.
  return (
    <>
      <div className="contents" inert={checking} data-testid="tab-page">
        <Page shell={shell} workspace={workspace} screen={screen} />
      </div>
      {checking && <Cover />}
    </>
  );
}

/**
 * The cover over a page the bfcache gave back. It takes the focus as it
 * shows: inert alone left a focused frame (the terminal) taking keys in
 * Chromium (e2e OT-E01, N3), the frame keeping the focus its inert owner
 * no longer could. Taken in a layout effect, in the commit that shows it.
 * As it goes, the focus goes back where it was, if that is still there and
 * no longer inert (after the commit, which drops the page's inert).
 */
function Cover() {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const before = document.activeElement;
    ref.current?.focus();
    return () => {
      queueMicrotask(() => {
        if (!(before instanceof HTMLElement) || before === document.body || !before.isConnected) return;
        if (before.closest('[inert]') !== null) return;
        if (document.activeElement !== null && document.activeElement !== document.body) return;
        before.focus();
      });
    };
  }, []);
  return (
    <div
      ref={ref}
      tabIndex={-1}
      className="fixed inset-0 z-50 flex items-center justify-center bg-background outline-none"
      data-testid="tab-checking"
    >
      <p className="text-muted-foreground" role="status">
        Opening…
      </p>
    </div>
  );
}

function Page({ shell, workspace, screen }: { shell: TabShell; workspace: string; screen: Screen }) {
  switch (screen.s) {
    case 'busy':
      return (
        <Centered>
          <p className="text-muted-foreground" role="status" data-testid="tab-busy">
            Opening…
          </p>
        </Centered>
      );
    case 'used':
      return (
        <Centered>
          <p data-testid="tab-used">This link was already used or has expired.</p>
          <Button onClick={() => void shell.open()}>Open again</Button>
        </Centered>
      );
    case 'failed':
      return (
        <Centered>
          <p data-testid="tab-failed">{screen.text}</p>
          {screen.retryAt !== undefined && <TryAgain at={screen.retryAt} run={() => shell.retry()} />}
          {screen.openAgain === true && (
            <Button onClick={() => void shell.open()} data-testid="tab-open-again">
              Open again
            </Button>
          )}
          <WorkspaceLink href={workspace} />
        </Centered>
      );
    case 'ended': {
      const w = endWords(screen.end, shell.resourceKind);
      return (
        <Centered>
          <h1 className="text-lg font-semibold" data-testid="tab-ended" data-end={screen.end.state}>
            {w.title}
          </h1>
          <p className="text-muted-foreground">{w.body}</p>
          {w.action === 'workspace' ? (
            <WorkspaceLink href={workspace} />
          ) : (
            <Button onClick={() => void shell.open()}>
              {w.action === 'sign_in' ? 'Sign in' : 'Open again'}
            </Button>
          )}
        </Centered>
      );
    }
    case 'interstitial':
      return shell.me === null ? null : (
        <Interstitial me={shell.me} path={screen.path} choose={(o) => shell.choose(o)} />
      );
    case 'live':
      return shell.me === null || shell.conn === null ? null : (
        <Live shell={shell} me={shell.me} conn={shell.conn} workspace={workspace} />
      );
  }
}

/** After a limit: Try again, taking nothing before the Retry-After's time. */
function TryAgain({ at, run }: { at: number; run: () => void }) {
  const [ready, setReady] = useState(() => Date.now() >= at);
  useEffect(() => {
    if (ready) return;
    const t = window.setTimeout(() => setReady(true), Math.max(0, at - Date.now()));
    return () => window.clearTimeout(t);
  }, [at, ready]);
  return (
    <Button disabled={!ready} onClick={run} data-testid="tab-try-again">
      Try again
    </Button>
  );
}

/** §6: an app path from a link, before anything connects. */
export function Interstitial({
  me,
  path,
  choose,
}: {
  me: TabMeResponse;
  path: string;
  choose: (open: boolean) => void;
}) {
  // What it shows is part of the wait: a change disarms it (lib/arming.ts).
  const { armed, guard, say } = useArming(`${resourceName(me)}\n${path}`);
  const [done, setDone] = useState(false);
  const once = (open: boolean) => () => {
    if (done) return;
    setDone(true);
    choose(open);
  };
  return (
    <div className="flex h-dvh flex-col">
      {/* The bar's own marks (§7.1, S3-4): Lem's, whose it is, and the
          account, before anything of the resource shows. */}
      <header
        className="flex h-8 shrink-0 items-center gap-1 border-b border-border bg-background px-2 pt-[env(safe-area-inset-top)] text-xs sm:gap-2"
        data-testid="tab-interstitial-bar"
      >
        <Marks me={me} />
        <span className="ml-auto flex shrink-0 items-center gap-2">
          <Account me={me} className={ACCOUNT_CAP} />
        </span>
      </header>
      <main className="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 overflow-auto p-6 text-center">
        <div
          role="group"
          aria-label="Open a page"
          className="flex max-w-md flex-col items-center gap-3"
          data-testid="tab-interstitial"
        >
          <p className="flex max-w-full flex-wrap justify-center gap-x-1">
            <span>A link wants to open this page of</span>
            <span className="min-w-0 max-w-full truncate font-semibold" data-testid="tab-interstitial-name">
              {resourceName(me)}
            </span>
          </p>
          <code
            className="block max-w-full break-all rounded-md bg-subtle px-3 py-2 text-left font-mono text-sm"
            data-testid="tab-path"
          >
            {path}
          </code>
          <span className="flex flex-wrap justify-center gap-2">
            <Button
              variant="outline"
              aria-disabled={!armed}
              data-arm="tab-front"
              onClick={guard('tab-front', once(false))}
            >
              {say('tab-front', 'Go to the front page')}
            </Button>
            <Button aria-disabled={!armed} data-arm="tab-open" onClick={guard('tab-open', once(true))}>
              {say('tab-open', 'Open this page')}
            </Button>
          </span>
        </div>
      </main>
    </div>
  );
}

/**
 * The bar's left-hand marks (§7.1): Lem's logo, and for a share the whose
 * mark (shrink-0), then each name another person chose in its own box
 * that truncates, so none can push a mark of Lem's aside (S2-1). live: the
 * live bar's, where the whose mark is the icon mark (SharedMark), its words
 * a hover or a tap away; else (the interstitial, where the user decides)
 * Lem's fixed words "Shared with you", and the owner's name from sm up.
 */
function Marks({ me, live }: { me: TabMeResponse; live?: Pick<TabShell, 'frame' | 'giveKeys'> }) {
  const guest = me.share_id !== undefined;
  const owner = plain(me.owner_name ?? '');
  // A guest's role, as an icon in the whose mark (§7.1).
  const role = guest ? knownRole(me.role) : undefined;
  return (
    <>
      <LemLogo className="h-3.5 shrink-0" />
      {/* The user's own: no mark, as in the Workspace. A share: Lem's own
          mark, then the owner's name outside it. */}
      {guest && live !== undefined && <SharedMark me={me} owner={owner} role={role} keys={live} />}
      {guest && live === undefined && (
        <GuestMarker>{role !== undefined && <RoleMark role={role} />}</GuestMarker>
      )}
      {guest && live === undefined && owner !== '' && (
        <span
          className="min-w-0 max-w-40 shrink truncate text-muted-foreground max-sm:hidden"
          data-testid="tab-owner"
        >
          by {owner}
        </span>
      )}
      {/* Never cut to nothing: it says which resource. */}
      <span className="min-w-12 max-w-64 truncate font-medium" data-testid="tab-resource">
        {resourceName(me)}
      </span>
      {/* The role's words are in the mark's name, tooltip and panel. */}
      {live !== undefined && (
        <span
          className="hidden min-w-0 max-w-40 truncate text-muted-foreground sm:inline"
          data-testid="tab-machine"
        >
          {machineAlias(me)}
        </span>
      )}
    </>
  );
}

/** A role Lem has words and an icon for; any other (a newer control
 * plane's) is no role here, never "undefined". */
function knownRole(role: string | undefined): ShareRole | undefined {
  return role !== undefined && isRole(role) ? role : undefined;
}
function isRole(role: string): role is ShareRole {
  return Object.hasOwn(ROLE_WORD, role);
}

/** " · <the role's words>", or nothing for no role Lem knows. */
function roleSuffix(role: string | undefined): string {
  const r = knownRole(role);
  return r === undefined ? '' : ` · ${ROLE_WORD[r]}`;
}

/** The shared mark's name: Lem's words and the role first, the owner's
 * name, another person's words, last, so it can never push them out. */
function sharedWords(owner: string, role: ShareRole | undefined): string {
  return `Shared with you${roleSuffix(role)}${owner === '' ? '' : ` · by ${owner}`}`;
}

/** The shared mark's look: the Workspace's guest mark, its words gone; the
 * button the pill, its press area the bar's height. */
const SHARED_MARK =
  'relative inline-flex h-5 shrink-0 items-center gap-1 rounded-full border border-sky-300 bg-sky-50 px-1.5 text-sky-950 transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring before:absolute before:inset-x-0 before:-inset-y-[7px] before:content-[""]';

/**
 * A guest's whose mark in the live bar (§7.1), at every width: a tinted
 * pill of icons, the people and the role's, a button named by the words
 * in full ("Shared with you by Ann · View only"). Hover or keyboard focus
 * shows the words; a press (a phone has no hover) opens a panel with them
 * in full, closed as More's is, the keys back to the frame after.
 */
function SharedMark({
  me,
  owner,
  role,
  keys,
}: {
  me: TabMeResponse;
  owner: string;
  role: ShareRole | undefined;
  keys: Pick<TabShell, 'frame' | 'giveKeys'>;
}) {
  const { open, close, press } = useBarPanel(keys);
  const words = sharedWords(owner, role);
  const RoleIcon = role === undefined ? undefined : ROLE_ICON[role];
  // The tooltip, one line: Lem's words and the role never cut; the
  // owner's name in its own box, cut to what is left (S2-1).
  const lemPart = (
    <span key="lem" className="shrink-0">
      Shared with you
    </span>
  );
  const rolePart =
    role === undefined ? null : (
      <span key="role" className="shrink-0 whitespace-pre" data-testid="tab-shared-tip-role">
        {roleSuffix(role)}
      </span>
    );
  const ownerPart =
    owner === '' ? null : (
      <span key="owner" className="flex min-w-0 whitespace-pre">
        {' · by '}
        <Text value={owner} className="min-w-0" />
      </span>
    );
  return (
    <span className="relative flex h-8 shrink-0 items-center">
      <Tooltip
        content={<span className="flex min-w-0">{[lemPart, rolePart, ownerPart]}</span>}
        hidden={open}
        testId="tab-shared-tip"
      >
        <button
          type="button"
          className={SHARED_MARK}
          aria-label={words}
          data-testid="tab-shared-mark"
          {...press}
        >
          <UsersThreeIcon className="size-3.5 shrink-0" aria-hidden="true" />
          {RoleIcon !== undefined && (
            <span className="inline-flex shrink-0" data-testid="tab-role-mark">
              <RoleIcon className="size-3.5" aria-hidden="true" />
            </span>
          )}
        </button>
      </Tooltip>
      <Popover
        open={open}
        onClose={close}
        align="start"
        label="Shared with you"
        testId="tab-shared-panel"
        backdropTestId="tab-shared-backdrop"
      >
        <p className="flex items-center gap-1.5 px-2 py-1 font-medium">
          <UsersThreeIcon className="size-3.5 shrink-0" aria-hidden="true" />
          Shared with you
        </p>
        {owner !== '' && (
          <p
            className="flex min-w-0 whitespace-pre px-2 text-muted-foreground"
            data-testid="tab-shared-owner"
          >
            {'by '}
            <Text value={owner} className="min-w-0" />
          </p>
        )}
        <p className="flex min-w-0 px-2 text-muted-foreground" data-testid="tab-shared-machine">
          <Text value={machineAlias(me)} className="min-w-0" />
        </p>
        {role !== undefined && RoleIcon !== undefined && (
          <p className="flex items-center gap-1.5 px-2 py-1" data-testid="tab-shared-role">
            <RoleIcon className="size-3.5 shrink-0" aria-hidden="true" />
            {ROLE_WORD[role]}
          </p>
        )}
      </Popover>
    </span>
  );
}

/** A guest's role as an icon in the interstitial's "Shared with you"
 * (the Workspace's: an eye, a keyboard, a pointer), named by its words;
 * below sm only. */
function RoleMark({ role }: { role: ShareRole }) {
  const Icon = ROLE_ICON[role];
  return (
    <span
      role="img"
      aria-label={ROLE_WORD[role]}
      className="inline-flex shrink-0 sm:hidden"
      data-testid="tab-role-mark"
    >
      <Icon className="size-3.5" aria-hidden="true" />
    </span>
  );
}

/** The account's width on a phone, the same in the live bar and the
 * interstitial, a guest's or not (§7.1): 64 px. */
const ACCOUNT_CAP = 'max-sm:max-w-16';

/** The signed-in account, in its own box. */
function Account({ me, className }: { me: TabMeResponse; className?: string }) {
  return (
    <span className={cn('max-w-32 shrink-0 truncate', className)} data-testid="tab-account">
      {accountName(me)}
    </span>
  );
}

const started = new WeakSet<ResourceConnection>();

function Live({
  shell,
  me,
  conn,
  workspace,
}: {
  shell: TabShell;
  me: TabMeResponse;
  conn: ResourceConnection;
  workspace: string;
}) {
  const area = useRef<HTMLDivElement>(null);
  const kb = useKeyboardViewport();
  useEffect(() => {
    // Once per connection, whatever mounts this again: a second start
    // would post init (an app's path with it) and connect again (S3-3).
    if (area.current === null || started.has(conn)) return;
    started.add(conn);
    void conn.start(area.current);
  }, [conn]);
  return (
    <PresenceContext.Provider value={shell.presence}>
      <div
        className={cn(
          'fixed inset-x-0 top-0 flex h-dvh flex-col',
          kb === null && 'pb-[env(safe-area-inset-bottom)]',
        )}
        style={kb !== null ? { top: kb.top, height: kb.height } : undefined}
      >
        <Bar shell={shell} me={me} conn={conn} workspace={workspace} />
        <Detail conn={conn} />
        <div ref={area} className="relative min-h-0 flex-1" data-testid="tab-frame">
          <Down conn={conn} me={me} />
          {me.kind === 'app' && (
            <StillLoading conn={conn} label={resourceName(me)} className="absolute inset-x-0 top-0 z-10" />
          )}
          {shell.copy !== null && (
            <CopyQuestion
              copy={shell.copy}
              conn={conn}
              machineId={me.machine_id}
              label={resourceName(me)}
              words={TAB_COPY_WORDS}
            />
          )}
        </div>
      </div>
    </PresenceContext.Provider>
  );
}

function Bar({
  shell,
  me,
  conn,
  workspace,
}: {
  shell: TabShell;
  me: TabMeResponse;
  conn: ResourceConnection;
  workspace: string;
}) {
  const snap = useSyncExternalStore(
    (fn) => conn.subscribe(fn),
    () => conn.snapshot,
  );
  const down = snap.status !== 'open' && !connecting(snap);
  const [dialog, setDialog] = useState(false);
  // Whether the frame had the keys at the press that opened the dialog
  // (read at pointerdown, before the press moves them to the button): they
  // go back to it as the dialog closes, so typing goes on without a click
  // (ADR-0015 §6; focus-guard.ts keysBack). Never while it is open.
  const had = useRef(false);
  const keys = useRef(false);
  // A page the bfcache gave back asks first whether its session lives
  // (§8): the dialog goes as the cover comes, so the cover is what shows,
  // and it does not come back after.
  const checking = useSyncExternalStore(shell.subscribe, () => {
    const s = shell.getScreen();
    return (s.s === 'live' || s.s === 'interstitial') && s.checking === true;
  });
  useEffect(() => {
    if (checking) setDialog(false);
  }, [checking]);
  const copy = shell.copy;
  const copyRow = useSyncExternalStore(copy?.subscribe ?? noSubscription, () =>
    copy !== null && me.kind === 'terminal' ? !copy.off(me.machine_id) : false,
  );
  const source = presenceSource(me);
  // The connection's words in the status's title too (Detail shows them
  // while it is not open), as the Workspace's chip has them.
  const title = snap.detail !== '' ? `${statusLabel(snap)}. ${snap.detail}` : statusLabel(snap);
  const path = snap.status === 'open' && !reconnecting(snap) ? pathWord(snap) : null;
  const shared = me.share_id !== undefined;
  const ownerName = plain(me.owner_name ?? '');
  // The people besides the user: on a phone in More, a count on its button.
  const people = usePresenceOf(source, me.resource, true)?.people ?? [];
  return (
    <header
      className="flex h-[calc(2rem+env(safe-area-inset-top))] shrink-0 items-center gap-1 border-b border-border bg-background px-2 pt-[env(safe-area-inset-top)] text-xs sm:gap-2"
      data-testid="tab-bar"
    >
      <Marks me={me} live={shell} />
      {/* Another person's words (their name), quoted and cut, in their own
          box outside Lem's right-hand group (S2-1). */}
      <PresenceNote source={source} resource={me.resource} />
      {/* One row at every width (§7.1). Below sm: the chip says the path
          alone (a guest's, its dot), the account is cut shorter (never
          hidden), and Workspaces and the people here move into More. The
          group shrinks no further than its parts (the chip to its dot), so
          nothing in it leaves the screen; the resource's name gives way
          first, to its minimum. */}
      <span className="ml-auto flex items-center gap-1 sm:shrink-0 sm:gap-2" data-testid="tab-bar-right">
        <PresenceIndicator me={me} shell={shell} />
        {/* The connection's state, as the Workspace's chip: a button that
            opens the same Connection dialog (ADR-0014 §7). */}
        <button
          type="button"
          aria-haspopup="dialog"
          className={cn(
            'inline-flex min-w-0 shrink items-center gap-1.5 whitespace-nowrap rounded-full border px-2 py-0.5 font-medium max-sm:max-w-32 transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
            chipTone[tone(snap)],
            // A guest's phone row: the dot alone, no pill; the button the
            // bar's height, its press area 34 px wide (the 18 px padding
            // box and 8 px each side) reaching into the gaps beside it.
            shared &&
              'max-sm:relative max-sm:h-8 max-sm:w-5 max-sm:shrink-0 max-sm:justify-center max-sm:rounded-md max-sm:border-transparent max-sm:bg-transparent max-sm:p-0 max-sm:before:absolute max-sm:before:inset-y-0 max-sm:before:-inset-x-2 max-sm:before:content-[""]',
          )}
          // Its words for a reader wherever it shows its dot alone.
          aria-label={shared ? statusLabel(snap) : undefined}
          data-testid="tab-status"
          data-status={snap.status}
          title={title}
          onPointerDown={() => {
            const f = shell.frame;
            had.current = f !== null && document.activeElement === f;
          }}
          onClick={(e) => {
            keys.current = e.detail !== 0 && had.current;
            had.current = false;
            setDialog(true);
          }}
        >
          <Dot tone={tone(snap)} pulse={connecting(snap)} />
          {/* On a phone the path alone ("Direct"): the words are the same
              text at every width, the prefix hidden below sm. */}
          {path === null ? (
            <span className={cn('truncate', shared && 'max-sm:sr-only')}>{statusLabel(snap)}</span>
          ) : (
            <>
              <span className="hidden sm:inline">Connected · </span>
              <span
                className={cn(
                  'inline-block truncate max-sm:first-letter:uppercase',
                  shared && 'max-sm:sr-only',
                )}
              >
                {path}
              </span>
            </>
          )}
        </button>
        {dialog && !checking && (
          <ConnectionDetails
            tab={{ conn, idle: null, label: resourceName(me), machineAlias: machineAlias(me) }}
            close={() => {
              setDialog(false);
              if (!keys.current) return;
              keys.current = false;
              keysBack(
                () => shell.frame,
                () => shell.giveKeys(),
              );
            }}
          />
        )}
        {/* Below sm the tab's body says it is down, with its own Reconnect. */}
        {down && (
          <Button
            size="xs"
            variant="outline"
            className="hidden sm:inline-flex"
            onClick={() => void conn.reconnect()}
          >
            Reconnect
          </Button>
        )}
        <Account me={me} className={ACCOUNT_CAP} />
        <WorkspaceLink href={workspacesHref(workspace, me)} className="hidden sm:inline-flex" />
        <More hideWide={!copyRow} people={people.length} keys={shell}>
          <p className="truncate px-2 py-1 font-medium sm:hidden" data-testid="tab-more-account">
            {accountName(me)}
          </p>
          {shared && ownerName !== '' && (
            <p className="truncate px-2 text-muted-foreground sm:hidden" data-testid="tab-more-owner">
              by {ownerName}
            </p>
          )}
          {shared && (
            <p className="truncate px-2 pb-1 text-muted-foreground sm:hidden" data-testid="tab-more-machine">
              {machineAlias(me)}
              {roleSuffix(me.role)}
            </p>
          )}
          {people.length > 0 && (
            <div className="border-t border-border px-2 py-1 sm:hidden" data-testid="tab-more-presence">
              <p
                className="flex items-center gap-1.5 py-0.5"
                aria-label={`${people.length} other ${people.length === 1 ? 'person' : 'people'} here`}
              >
                <Dot tone="green" />
                <UsersIcon aria-hidden="true" className="size-3.5" />
                {people.length}
              </p>
              <ul>
                <PresenceLines me={me} shell={shell} people={people} />
              </ul>
            </div>
          )}
          {shell.copy !== null && copyRow && (
            <ProgramCopySwitch
              copy={shell.copy}
              machineId={me.machine_id}
              set={(on) => shell.programCopy(on)}
            />
          )}
          {/* The bar's link, in More on a phone. */}
          <Button asChild size="xs" variant="ghost" className="justify-start sm:hidden">
            <a
              href={workspacesHref(workspace, me)}
              target="_blank"
              rel={MORE_REL}
              data-testid="tab-more-workspace"
            >
              Workspaces
              <ArrowSquareOutIcon aria-hidden="true" />
            </a>
          </Button>
        </More>
      </span>
    </header>
  );
}

const noSubscription = () => () => {};

/** More's Workspaces link opens the dashboard with no opener (§7.1). */
const MORE_REL = 'noopener noreferrer';

/**
 * The bar's More: an icon button and the panel it opens under it, at the
 * right, attached to the bar (a Popover: the press that closes it never
 * lands in the frame), the keys back as it closes (useBarPanel).
 * hideWide: nothing in it from sm up (no Program copy row there), so
 * no button either. people: how many others are here (a count on the
 * button, and in its name, on a phone, where the presence button is in
 * More).
 */
function More({
  children,
  hideWide,
  people,
  keys,
}: {
  children: ReactNode;
  hideWide: boolean;
  people: number;
  keys: Pick<TabShell, 'frame' | 'giveKeys'>;
}) {
  const { open, close, press } = useBarPanel(keys);
  return (
    <span className={cn('relative flex', hideWide && 'sm:hidden')}>
      <Button
        size="icon-sm"
        variant="ghost"
        className="relative size-7"
        aria-label={people > 0 ? `More, ${people} other ${people === 1 ? 'person' : 'people'} here` : 'More'}
        data-testid="tab-more"
        {...press}
      >
        <DotsThreeIcon aria-hidden="true" />
        {/* How many others are here, on a phone: a count, not a dot, so it
            never reads as the connection's dot beside it. */}
        {people > 0 && (
          <span
            aria-hidden="true"
            className="absolute -right-0.5 -top-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-foreground px-0.5 text-[10px] font-medium leading-none text-background sm:hidden"
            data-testid="tab-more-people"
          >
            {people}
          </span>
        )}
      </Button>
      <Popover open={open} onClose={close} testId="tab-more-panel" backdropTestId="tab-more-backdrop">
        {children}
      </Popover>
    </span>
  );
}

/**
 * A bar button that opens a panel under it (More, the shared mark): its
 * open state, and its press. If the frame had the keys at the pointer
 * press that opened it, they go back to it as the panel closes, as after
 * the Connection dialog (ADR-0015 §6), unless the user went to a field;
 * never after a press from the keyboard.
 */
function useBarPanel(keys: Pick<TabShell, 'frame' | 'giveKeys'>) {
  const [open, setOpen] = useState(false);
  const had = useRef(false);
  const back = useRef(false);
  const close = useCallback(() => {
    setOpen(false);
    if (!back.current) return;
    back.current = false;
    keysBack(
      () => keys.frame,
      () => keys.giveKeys(),
    );
  }, [keys]);
  const press = {
    'aria-expanded': open,
    onPointerDown: () => {
      const f = keys.frame;
      had.current = f !== null && document.activeElement === f;
    },
    onClick: (e: ReactMouseEvent) => {
      if (open) {
        close();
        return;
      }
      back.current = e.detail !== 0 && had.current;
      had.current = false;
      setOpen(true);
    },
  };
  return { open, close, press };
}

/** The two-places limit's next step, after the connection's own words. */
export const PER_PERSON_STEP = 'Close one of them, then reconnect.';

/**
 * What a tab that is not connected says in its body: the connection's own
 * words (the driver's, as the Workspace shows them), with the next step
 * where there is one; the Workspace's "<name> is not connected." when the
 * connection said nothing. Fixed words, never a problem's code.
 */
export function downText(snap: Pick<ConnSnapshot, 'detail'>, me: TabMeResponse): string {
  if (snap.detail === guestText(me.kind).perPerson) return `${snap.detail} ${PER_PERSON_STEP}`;
  if (snap.detail !== '') return snap.detail;
  return `${resourceName(me)} is not connected.`;
}

/**
 * While the connection is on its way, what it says ("No direct path; trying
 * the relay."), on a line of its own under the bar: it wraps on a narrow
 * screen, and the bar keeps its one line. Once it has failed, Down says it.
 */
function Detail({ conn }: { conn: ResourceConnection }) {
  const snap = useSyncExternalStore(
    (fn) => conn.subscribe(fn),
    () => conn.snapshot,
  );
  if (!connecting(snap) || snap.detail === '') return null;
  return (
    <p
      className="shrink-0 border-b border-border bg-background px-2 py-1 text-xs text-muted-foreground"
      role="status"
      data-testid="tab-detail"
    >
      {snap.detail}
    </p>
  );
}

/**
 * A tab that is not connected and not on its way (refused, failed, closed):
 * over its blank body, centred, what happened and what to do, with the
 * bar's Reconnect (Reload page for a runtime out of date). Gone the moment
 * the connection opens.
 */
function Down({ conn, me }: { conn: ResourceConnection; me: TabMeResponse }) {
  const snap = useSyncExternalStore(
    (fn) => conn.subscribe(fn),
    () => conn.snapshot,
  );
  if (snap.status === 'open' || connecting(snap)) return null;
  return (
    <div
      className="absolute inset-0 z-10 flex items-center justify-center bg-background p-4"
      data-testid="tab-down"
    >
      <div className="flex min-w-0 max-w-sm flex-col items-center gap-3 rounded-xl border border-border bg-surface p-6 text-center shadow-sm">
        <div className="flex flex-col gap-1">
          <p className="font-medium">{statusLabel(snap)}</p>
          <p className="text-sm text-muted-foreground" role="status" data-testid="tab-down-text">
            {downText(snap, me)}
          </p>
        </div>
        {snap.status === 'stale' ? (
          <Button size="sm" onClick={() => location.reload()}>
            Reload page
          </Button>
        ) : (
          snap.status !== 'identity_failed' && (
            <Button size="sm" onClick={() => void conn.reconnect()} disabled={snap.reconnectsLeft === 0}>
              Reconnect
            </Button>
          )
        )}
      </div>
    </div>
  );
}

/**
 * The owner's Stop sharing on a person's line (§7.3), armed as §6 says,
 * through the tab API's signed revoke. On a line only where the owner's
 * tab's presence names that person's share (`shares`).
 */
export function StopSharing({ who, stop }: { who: string; stop: () => Promise<void> }) {
  const { armed, guard, say } = useArming(who);
  const [state, setState] = useState<'idle' | 'busy' | 'failed'>('idle');
  return (
    <span className="flex items-center gap-1">
      <Button
        size="xs"
        variant="destructive-outline"
        aria-label={`Stop sharing with ${who}`}
        data-testid="tab-stop-sharing"
        aria-disabled={!armed}
        data-arm="tab-stop-sharing"
        onClick={guard('tab-stop-sharing', () => {
          if (state === 'busy') return;
          setState('busy');
          stop().then(
            () => setState('idle'),
            () => setState('failed'),
          );
        })}
      >
        {say('tab-stop-sharing', 'Stop sharing')}
      </Button>
      {state === 'failed' && <span className="text-red-700">Couldn&apos;t stop sharing.</span>}
    </span>
  );
}

/** Program copy for this tab (§9): on while programs here may copy (Allowed
 * or Ask first), off once paused here. None while the machine is Off in this
 * page (at open, or lowered since): there is nothing to give back. */
function ProgramCopySwitch({
  copy,
  machineId,
  set,
}: {
  copy: ProgramCopy;
  machineId: string;
  set: (on: boolean) => void;
}) {
  const isOff = useSyncExternalStore(copy.subscribe, () => copy.off(machineId));
  const paused = useSyncExternalStore(copy.subscribe, () => copy.paused(machineId));
  if (isOff) return null;
  return (
    <label className="flex cursor-pointer items-center justify-between gap-3 rounded-md px-2 py-1.5 hover:bg-subtle">
      <span>Program copy</span>
      <Switch
        checked={!paused}
        onCheckedChange={set}
        aria-label="Program copy"
        data-testid="tab-program-copy"
      />
    </label>
  );
}

/** §7.3: the people besides the user, a dot while anyone is in, and the
 * panel with each by name and mode. A join or a leave shows a short note. */
/** A share's grantee as the CP names them; unnamed, as the dashboard's
 * granteeName says of an empty name. */
export function shareName(s: Pick<TabShare, 'grantee_name'>): string {
  return (s.grantee_name !== undefined && plain(s.grantee_name)) || 'Unnamed account';
}

function PresenceIndicator({
  me,
  shell,
}: {
  me: TabMeResponse;
  shell: Pick<TabShell, 'subscribeShares' | 'getShares' | 'stopSharing'>;
}) {
  const p = usePresenceOf(presenceSource(me), me.resource, true);
  const [open, setOpen] = useState(false);
  const people = p?.people ?? [];
  if (people.length === 0) return null;
  return (
    <span className="relative flex items-center gap-1 max-sm:hidden">
      {people.length > 0 && (
        <Button
          size="xs"
          variant="ghost"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
          data-testid="tab-presence"
          aria-label={`${people.length} other ${people.length === 1 ? 'person' : 'people'} here`}
        >
          <Dot tone="green" />
          <UsersIcon aria-hidden="true" />
          {people.length}
        </Button>
      )}
      {open && people.length > 0 && (
        <ul
          className="absolute right-0 top-7 z-20 w-72 max-w-[calc(100vw-1rem)] rounded-lg border border-border bg-surface p-2 shadow-sm"
          data-testid="tab-presence-panel"
        >
          <PresenceLines me={me} shell={shell} people={people} />
        </ul>
      )}
    </span>
  );
}

/** Each person by name and mode, with the owner's Stop sharing on a
 * guest's line (§7.3): the bar's presence panel, and More on a phone. */
function PresenceLines({
  me,
  shell,
  people,
}: {
  me: TabMeResponse;
  shell: Pick<TabShell, 'subscribeShares' | 'getShares' | 'stopSharing'>;
  people: readonly PresenceEntry[];
}) {
  const shares = useSyncExternalStore(shell.subscribeShares, shell.getShares);
  return people.map((e, i) => {
    // The owner's tab only (a guest's has no shares): this line's own
    // share, tied by its grantee as the Workspace ties them.
    const share =
      me.share_id === undefined && e.user_id !== undefined
        ? shares.find((s) => s.grantee_id === e.user_id)
        : undefined;
    return (
      <li
        key={`${e.user_id ?? '?'}:${e.mode}:${i}`}
        className="flex items-center justify-between gap-3 py-0.5"
        data-testid="tab-presence-line"
      >
        <span className="min-w-0 flex-1 truncate">{personName(e)}</span>
        <span className="shrink-0 text-muted-foreground">{roleWord(e, me.owner_id)}</span>
        {share !== undefined && (
          <StopSharing who={shareName(share)} stop={() => shell.stopSharing(share.id)} />
        )}
      </li>
    );
  });
}

/** Whose presence the tab reads: its share's, or the owner's machine's. */
function presenceSource(me: TabMeResponse) {
  return me.share_id !== undefined
    ? { kind: 'share' as const, shareId: me.share_id }
    : { kind: 'machine' as const, machineId: me.machine_id };
}

/** A person as a note names them (S2-1): their own words quoted and cut to
 * 48 characters (toastName, as the Workspace's notes), so the note's other
 * words stay Lem's; Lem's "Someone" for no name. */
export function noteName(e: PresenceEntry): string {
  return e.name === undefined || plain(e.name) === '' ? 'Someone' : toastName(e.name);
}

/** The join or leave note, outside the right-hand group: the name in a box
 * that truncates, Lem's word after it in one that does not. */
function PresenceNote({
  source,
  resource,
}: {
  source: Parameters<typeof usePresenceOf>[0];
  resource: string;
}) {
  const p = usePresenceOf(source, resource, true);
  const note = useJoinNote(p?.people ?? null);
  if (note === null) return null;
  return (
    <span
      className="hidden min-w-0 shrink items-center gap-1 text-muted-foreground sm:flex"
      role="status"
      data-testid="tab-presence-note"
    >
      <span className="min-w-0 truncate" data-testid="tab-presence-note-name">
        {note.who}
      </span>{' '}
      <span className="shrink-0">{note.what}</span>
    </span>
  );
}

/** "Bob joined" / "Bob left" for a few seconds after the list changes. */
function useJoinNote(people: PresenceEntry[] | null): { who: string; what: string } | null {
  const before = useRef<PresenceEntry[] | null>(null);
  const [note, setNote] = useState<{ who: string; what: string } | null>(null);
  const key = (e: PresenceEntry) => `${e.user_id ?? '?'}:${e.mode}`;
  // The list's identity, so the note's timer outlives re-renders.
  const ids = people === null ? null : people.map(key).sort().join(',');
  useEffect(() => {
    const prev = before.current;
    before.current = people;
    if (prev === null || people === null) return;
    const was = new Set(prev.map(key));
    const now = new Set(people.map(key));
    const joined = people.find((e) => !was.has(key(e)));
    const left = prev.find((e) => !now.has(key(e)));
    const text =
      joined !== undefined
        ? { who: noteName(joined), what: 'joined' }
        : left !== undefined
          ? { who: noteName(left), what: 'left' }
          : null;
    if (text === null) return;
    setNote(text);
    const t = setTimeout(() => setNote(null), 4000);
    return () => clearTimeout(t);
    // The list is its ids.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ids]);
  return note;
}
