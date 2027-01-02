// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Every name is the control plane's, set as text, never markup and never a frame's.

import {
  ArrowSquareOutIcon,
  DotsThreeIcon,
  PaletteIcon,
  UsersIcon,
  UsersThreeIcon,
} from '@phosphor-icons/react';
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
import { Dot, LemLogo } from '@lem/design-system/react/brand';
import { Button } from '@lem/design-system/react/button';
import { cn } from '@lem/design-system/react/cn';
import { Popover } from '@lem/design-system/react/popover';
import { Switch } from '@lem/design-system/react/switch';
import { Tooltip } from '@lem/design-system/react/tooltip';
import { useNarrow } from '@lem/design-system/react/viewport';
import type { PresenceEntry, ShareRole, TabMeResponse, TabShare } from '@/api/types';
import { ConnectionDetails } from '@/components/dialogs/ConnectionDetails';
import { AppearancePanel } from '@/components/TerminalAppearance';
import { ROLE_ICON, Text } from '@/components/sharing/bits';
import { GuestMarker, personName, roleWord } from '@/components/sharing/Presence';
import {
  shownState,
  showLayout,
  useAgentBar,
  useBackdropOf,
  useRoomForBoth,
} from '@/components/workspace/agent-bar';
import { AgentState, ViewSwitch } from '@/components/workspace/AgentControls';
import { CopyQuestion, type CopyWords } from '@/components/workspace/CopyAsk';
import {
  chipTone,
  connecting,
  fine,
  pathWord,
  reconnecting,
  statusLabel,
  tone,
} from '@/components/workspace/conn';
import { BelowPage } from '@/components/shell/BelowPage';
import { ToolbarColour } from '@/components/shell/ToolbarColour';
import { StillLoading } from '@/components/workspace/StillLoading';
import { useArming, useSeenToEnd } from '@/lib/arming';
import { PresenceContext, usePresenceOf } from '@/lib/presence-store';
import { plain, toastName } from '@/lib/sharing';
import { useKeyboardLayout, useOverhang } from '@/lib/viewport';
import { STOP_TEXT } from '@/lock/stop';
import { guestText, type ConnSnapshot, type ResourceConnection } from '@/runtime/connection';
import { keysBack } from '@/runtime/focus-guard';
import type { ProgramCopy } from '@/runtime/program-copy';
import type { End } from './session';
import { accountName, machineAlias, resourceName, type Screen, type TabShell } from './shell';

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

export function Refusal({ text, workspace }: { text: string; workspace: string | null }) {
  return (
    <Centered>
      <p data-testid="tab-refused">{text}</p>
      {workspace !== null && <WorkspaceLink href={workspace} />}
    </Centered>
  );
}

// Only shows: the dashboard opens nothing from it.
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
  const checking = (screen.s === 'live' || screen.s === 'interstitial') && screen.checking === true;
  // Always this one wrapper, so the cover's coming and going never remounts the page.
  return (
    <>
      <div className="contents" inert={checking} data-testid="tab-page">
        <Page shell={shell} workspace={workspace} screen={screen} />
      </div>
      {checking && <Cover />}
    </>
  );
}

// Takes the focus as it shows: inert alone left a focused frame taking keys in Chromium.
// Taken in a layout effect, in the commit that shows it.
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

export function Interstitial({
  me,
  path,
  choose,
}: {
  me: TabMeResponse;
  path: string;
  choose: (open: boolean) => void;
}) {
  // What it shows is part of the wait: a change disarms it.
  const shown = `${resourceName(me)}\n${path}`;
  // Open waits, besides, until the end of a long address has been in view; the front page asks
  // for nothing of the app, so it does not.
  const end = useSeenToEnd<HTMLElement>(path);
  const { armed, guard, say } = useArming(shown, !end.seen);
  const front = useArming(shown);
  const [done, setDone] = useState(false);
  const once = (open: boolean) => () => {
    if (done) return;
    setDone(true);
    choose(open);
  };
  return (
    <div className="flex h-dvh flex-col">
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
            ref={end.ref}
            tabIndex={0}
            data-seen={end.seen ? 'end' : 'start'}
            className="block max-h-48 max-w-full overflow-y-auto break-all whitespace-pre-wrap rounded-md bg-subtle px-3 py-2 text-left font-mono text-sm"
            data-testid="tab-path"
          >
            {path}
          </code>
          <span className="flex flex-wrap justify-center gap-2">
            <Button
              variant="outline"
              aria-disabled={!front.armed}
              data-arm="tab-front"
              onClick={front.guard('tab-front', once(false))}
            >
              {front.say('tab-front', 'Go to the front page')}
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

// Each name another person chose sits in its own truncating box, so none can push a mark of Lem's
// aside.
function Marks({
  me,
  live,
  views = false,
}: {
  me: TabMeResponse;
  live?: Pick<TabShell, 'frame' | 'giveKeys'>;
  views?: boolean;
}) {
  const guest = me.share_id !== undefined;
  const owner = plain(me.owner_name ?? '');
  const role = guest ? knownRole(me.role) : undefined;
  return (
    <>
      <LemLogo className="h-3.5 shrink-0" />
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
      <span
        className={cn('min-w-12 max-w-64 truncate font-medium', guest && views && 'max-[359px]:hidden')}
        data-testid="tab-resource"
      >
        {resourceName(me)}
      </span>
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

function knownRole(role: string | undefined): ShareRole | undefined {
  return role !== undefined && isRole(role) ? role : undefined;
}
function isRole(role: string): role is ShareRole {
  return Object.hasOwn(ROLE_WORD, role);
}

function roleSuffix(role: string | undefined): string {
  const r = knownRole(role);
  return r === undefined ? '' : ` · ${ROLE_WORD[r]}`;
}

// The owner's name, another person's words, last, so it can never push Lem's words out.
function sharedWords(owner: string, role: ShareRole | undefined): string {
  return `Shared with you${roleSuffix(role)}${owner === '' ? '' : ` · by ${owner}`}`;
}

const SHARED_MARK =
  'relative inline-flex h-5 shrink-0 items-center gap-1 rounded-full border border-sky-300 bg-sky-50 px-1.5 text-sky-950 transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring before:absolute before:inset-x-0 before:-inset-y-[7px] before:content-[""]';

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

const ACCOUNT_CAP = 'max-sm:max-w-16';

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
  const { kb } = useKeyboardLayout();
  const over = useOverhang();
  const backdrop = useBackdropOf(shell.host, me.kind);
  useEffect(() => {
    // Once per connection: a second start would post init (an app's path with it) and connect
    // again.
    if (area.current === null || started.has(conn)) return;
    started.add(conn);
    void conn.start(area.current);
  }, [conn]);
  return (
    <PresenceContext.Provider value={shell.presence}>
      <div
        className="fixed inset-x-0 top-0 flex flex-col"
        style={
          kb !== null
            ? { top: kb.top, height: kb.height + over, paddingBottom: over }
            : {
                height: `calc(100dvh + ${over}px)`,
                paddingBottom: `calc(${over}px + env(safe-area-inset-bottom))`,
              }
        }
        data-testid="tab-shell"
      >
        <Bar shell={shell} me={me} conn={conn} workspace={workspace} />
        <Detail conn={conn} />
        <div
          ref={area}
          className="relative min-h-0 flex-1"
          style={{ backgroundColor: backdrop }}
          data-testid="tab-frame"
        >
          <Down conn={conn} me={me} shell={shell} />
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
      <ToolbarColour colour={backdrop} />
      <BelowPage />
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
  // Open with whether the keys go back to the frame as it closes.
  const [look, setLook] = useState<{ back: boolean } | null>(null);
  // Read at pointerdown, before the press moves the keys to the button.
  const had = useRef(false);
  const keys = useRef(false);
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
  // Why Lock stopped it is not this tab's to say.
  const title =
    snap.detail !== '' && snap.lock === undefined
      ? `${statusLabel(snap)}. ${snap.detail}`
      : statusLabel(snap);
  const path = snap.status === 'open' && !reconnecting(snap) && !connecting(snap) ? pathWord(snap) : null;
  const shared = me.share_id !== undefined;
  const ownerName = plain(me.owner_name ?? '');
  const people = usePresenceOf(source, me.resource, true)?.people ?? [];
  const { host } = shell;
  const agent = useAgentBar(host);
  const narrow = useNarrow();
  const room = useRoomForBoth();
  const dot = shared || agent !== null;
  const giveKeys = () => shell.giveKeys();
  return (
    <header
      className="flex h-[calc(2rem+env(safe-area-inset-top))] shrink-0 items-center gap-1 border-b border-border bg-background px-2 pt-[env(safe-area-inset-top)] text-xs sm:gap-2"
      data-testid="tab-bar"
    >
      <Marks me={me} live={shell} views={agent !== null} />
      {agent !== null && fine(snap) && (
        <AgentState state={shownState(agent.state, null, shared)} words={!narrow} />
      )}
      <PresenceNote source={source} resource={me.resource} />
      <span className="ml-auto flex items-center gap-1 sm:shrink-0 sm:gap-2" data-testid="tab-bar-right">
        {agent !== null && host !== null && (
          <ViewSwitch host={host} layout={agent.layout} phone={false} compact={false} onKeys={giveKeys} />
        )}
        <PresenceIndicator me={me} shell={shell} />
        <button
          type="button"
          aria-haspopup="dialog"
          className={cn(
            'inline-flex min-w-0 shrink items-center gap-1.5 whitespace-nowrap rounded-full border px-2 py-0.5 font-medium max-sm:max-w-32 transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
            chipTone[tone(snap)],
            dot &&
              'max-sm:relative max-sm:h-8 max-sm:w-5 max-sm:shrink-0 max-sm:justify-center max-sm:rounded-md max-sm:border-transparent max-sm:bg-transparent max-sm:p-0 max-sm:before:absolute max-sm:before:inset-y-0 max-sm:before:-inset-x-2 max-sm:before:content-[""]',
          )}
          aria-label={dot ? statusLabel(snap) : undefined}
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
          {path === null ? (
            <span className={cn('truncate', dot && 'max-sm:sr-only')}>{statusLabel(snap)}</span>
          ) : (
            <>
              <span className="hidden sm:inline">Connected · </span>
              <span
                className={cn('inline-block truncate max-sm:first-letter:uppercase', dot && 'max-sm:sr-only')}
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
        <More
          hideWide={!copyRow && me.kind !== 'terminal'}
          people={people.length}
          keys={shell}
          appearance={me.kind === 'terminal' ? (back) => setLook({ back }) : null}
          both={
            agent !== null && host !== null && agent.layout !== 'both' && room
              ? () => showLayout(host, 'both', giveKeys)
              : null
          }
        >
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
        {look !== null && (
          // Kept in this tab's own origin: its terminal and every later one opened here draw it.
          <AppearancePanel
            close={() => {
              setLook(null);
              if (look.back)
                keysBack(
                  () => shell.frame,
                  () => shell.giveKeys(),
                );
            }}
          />
        )}
      </span>
    </header>
  );
}

const noSubscription = () => () => {};

const MORE_REL = 'noopener noreferrer';

// A Popover: the press that closes it never lands in the frame.
function More({
  children,
  hideWide,
  people,
  keys,
  appearance,
  both,
}: {
  children: ReactNode;
  hideWide: boolean;
  people: number;
  keys: Pick<TabShell, 'frame' | 'giveKeys'>;
  appearance: ((back: boolean) => void) | null;
  both: (() => void) | null;
}) {
  const { open, close, hand, press } = useBarPanel(keys);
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
        {/* A count, not a dot, so it never reads as the connection's dot beside it. */}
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
        {both !== null && (
          <Button
            size="xs"
            variant="ghost"
            className="justify-start"
            data-testid="tab-more-both"
            onClick={() => {
              hand();
              both();
            }}
          >
            Show both
          </Button>
        )}
        {appearance !== null && (
          <Button
            size="xs"
            variant="ghost"
            className="justify-start"
            data-testid="tab-more-appearance"
            onClick={() => appearance(hand())}
          >
            <PaletteIcon aria-hidden="true" />
            Appearance
          </Button>
        )}
      </Popover>
    </span>
  );
}

// The keys go back to the frame only if it had them at the pointer press that opened the panel;
// never after a keyboard press.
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
  // Closed for another panel, which the keys go to: whether they would have gone back is its to
  // keep.
  const hand = useCallback(() => {
    setOpen(false);
    const b = back.current;
    back.current = false;
    return b;
  }, []);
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
  return { open, close, hand, press };
}

export const PER_PERSON_STEP = 'Close one of them, then reconnect.';

// Fixed words, never a problem's code.
export function downText(snap: Pick<ConnSnapshot, 'detail'>, me: TabMeResponse): string {
  if (snap.detail === guestText(me.kind).perPerson) return `${snap.detail} ${PER_PERSON_STEP}`;
  if (snap.detail !== '') return snap.detail;
  return `${resourceName(me)} is not connected.`;
}

function Detail({ conn }: { conn: ResourceConnection }) {
  const snap = useSyncExternalStore(
    (fn) => conn.subscribe(fn),
    () => conn.snapshot,
  );
  if (snap.status === 'open' || !connecting(snap) || snap.detail === '') return null;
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

// This tab has nothing a machine signed about its lock, so it gives no reason but the one it has itself, the
// end of its pass: only the dashboard can find another.
export const LOCK_TEXT = {
  refused: 'This machine could not be opened.',
  identity: STOP_TEXT.identity,
  over: STOP_TEXT.over,
} as const;

function LockDown({ snap, shell }: { snap: ConnSnapshot; shell: Pick<TabShell, 'open'> }) {
  return (
    <>
      <p className="font-medium" role="status" data-testid="tab-lock-down">
        {LOCK_TEXT[snap.lock === 'identity' || snap.lock === 'over' ? snap.lock : 'refused']}
      </p>
      <Button size="sm" onClick={() => void shell.open(null, null, { refused: true })}>
        Open again
      </Button>
    </>
  );
}

function Down({
  conn,
  me,
  shell,
}: {
  conn: ResourceConnection;
  me: TabMeResponse;
  shell: Pick<TabShell, 'open'>;
}) {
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
        {snap.lock !== undefined ? (
          <LockDown snap={snap} shell={shell} />
        ) : (
          <>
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
          </>
        )}
      </div>
    </div>
  );
}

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

function presenceSource(me: TabMeResponse) {
  return me.share_id !== undefined
    ? { kind: 'share' as const, shareId: me.share_id }
    : { kind: 'machine' as const, machineId: me.machine_id };
}

// Their own words quoted and cut, so the note's other words stay Lem's.
export function noteName(e: PresenceEntry): string {
  return e.name === undefined || plain(e.name) === '' ? 'Someone' : toastName(e.name);
}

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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ids]);
  return note;
}
