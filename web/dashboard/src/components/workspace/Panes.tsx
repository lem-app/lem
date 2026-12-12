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
 * The panes: one grid holds, in this order, a head per pane, every tab's
 * frame slot (in the order the tabs were opened) and the state cards over
 * the panes. A layout is only where each of them is placed in the grid,
 * drawn from the tree (runtime/layout/place.ts): a slot is never moved in
 * the DOM, as moving an iframe reloads it.
 */

import {
  ArrowClockwiseIcon,
  ArrowSquareInIcon,
  ArrowSquareOutIcon,
  ArrowsInSimpleIcon,
  ArrowsOutSimpleIcon,
  BrowsersIcon,
  CircleNotchIcon,
  DotsThreeIcon,
  EyeSlashIcon,
  HourglassIcon,
  InfoIcon,
  KeyIcon,
  PencilSimpleIcon,
  PlugsIcon,
  ProhibitIcon,
  ShareNetworkIcon,
  ShieldWarningIcon,
  SignInIcon,
  TerminalIcon,
  WifiSlashIcon,
  type Icon,
} from '@phosphor-icons/react';
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { stepUpUrl } from '@/api/client';
import { useLem } from '@/app-context';
import { OWN_TAB, SafariLine, useOpenOwnTab } from '@/components/own-tab/OwnTab';
import { useActiveShares, useStopSharing } from '@/components/sharing/actions';
import { FullPresence, GuestBar, SharedLine, useSharedByMe } from '@/components/sharing/Presence';
import { Dot } from '@/components/brand';
import { useDialogs } from '@/components/dialogs/controller';
import { Button } from '@/components/ui/button';
import { MenuButton, useMenuShield, type MenuItem } from '@/components/ui/menu';
import { StillLoading } from '@/components/workspace/StillLoading';
import { useInventory } from '@/lib/inventory';
import { newerEngineNeeded } from '@/lib/engine-features';
import { useAppSharing, useSharing } from '@/lib/share-store';
import { granteeName, isOver, markPendingOpen, plain, stateText, tabStorage } from '@/lib/sharing';
import { cn } from '@/lib/utils';
import type { FramedTab, Tab } from '@/runtime/workspace';
import {
  chipTone,
  ELSEWHERE_TEXT,
  IDLE_DETAIL,
  connecting,
  overText,
  statusLabel,
  tone,
  useConn,
  useConnectionOpen,
  viewEndText,
  type TabStatus,
} from './conn';
import { CopyAsk } from './CopyAsk';
import { kindIcon } from './TabStrip';

/** The two panes' names, in the layouts that have two. */
export const PANE_NAME: Record<'split' | 'stack', readonly [string, string]> = {
  split: ['Left pane', 'Right pane'],
  stack: ['Top pane', 'Bottom pane'],
};

/** A pane head's "another one beside": another tab like the one in the
 * pane, next to it. For an app, the same app again (its own frame and
 * connection): a duplicate, drawn as two windows (Browsers; never Copy, which
 * reads as the clipboard). For a terminal, a new terminal on
 * the same machine (a fresh shell, never a second view of this one): drawn
 * as a terminal prompt. Never a plus: the tab strip's `+` (Add to
 * workspace) is the only one. */
export interface BesideAction {
  /** The button's name: what it does, with the tab's name. */
  label: string;
  title: string;
  disabled: boolean;
  run: () => void;
}

/** What a pane's head offers for its resource, whatever draws the head:
 * Open in its own tab (Use here while it is there) and More's items (Rename…,
 * Details, Share…, Stop sharing; none for someone else's). */
export function usePaneMenu(tab: Tab): {
  more: MenuItem[];
  ownTab: { name: string; icon: ReactNode; disabled: boolean; run: () => void } | null;
  sharing: boolean;
  moved: () => void;
} {
  const dialogs = useDialogs();
  const inv = useInventory();
  const sharing = useSharing().state === 'on';
  const appsOn = useAppSharing();
  const mine = useSharedByMe(tab);
  const shares = useActiveShares(tab.machineId, tab.ref.id, mine);
  const stop = useStopSharing();
  // A terminal shared with the user is someone else's: nothing here renames,
  // inspects, shares or adds to it.
  const guest = tab.guest !== undefined;
  // Stop sharing, one click from the tab (ADR-0010 §2.6): no confirmation,
  // no undo; a note says it is done.
  const stops: MenuItem[] = shares.map((sh) => ({
    label: shares.length === 1 ? 'Stop sharing' : `Stop sharing with ${granteeName(sh)}`,
    icon: <ProhibitIcon aria-hidden="true" />,
    onSelect: () => void stop(sh),
  }));
  const engine = inv.machine(tab.machineId)?.engine_version;
  const app = tab.ref.kind === 'app';
  const tooOld = newerEngineNeeded(app ? 'appSharing' : 'sharing', engine) !== null;
  // Apps only where the deployment shares them (me.app_sharing).
  const shareable = app ? appsOn : sharing && tab.ref.kind === 'terminal';
  // In its own tab, for the owner and a guest alike (ADR-0014 §13), a
  // button of the head (not in More): once the tab is opened this pane
  // keeps its place and lets go of its connection (elsewhere), and stays
  // connected when it is not. Open in its own tab, it is Use here. Only
  // where the control plane offers own tabs; enabled once the tab's label is
  // computed.
  const { session, workspace } = useLem();
  const moved = () => workspace.elsewhere(tab.id);
  const openOwn = useOpenOwnTab(tab.machineId, tab.ref.id, moved);
  const ownTab: { name: string; icon: ReactNode; disabled: boolean; run: () => void } | null =
    tab.elsewhere === true
      ? {
          name: USE_HERE,
          icon: <ArrowSquareInIcon aria-hidden="true" />,
          disabled: false,
          run: () => workspace.useHere(tab.id),
        }
      : session.own_tab === true
        ? {
            name: OWN_TAB,
            icon: <ArrowSquareOutIcon aria-hidden="true" />,
            disabled: openOwn === null,
            run: () => openOwn?.(),
          }
        : null;
  const more: MenuItem[] = guest
    ? []
    : [
        {
          label: 'Rename…',
          icon: <PencilSimpleIcon aria-hidden="true" />,
          onSelect: () => dialogs.open({ kind: 'rename', machineId: tab.machineId, ref: tab.ref }),
        },
        {
          label: 'Details',
          icon: <InfoIcon aria-hidden="true" />,
          onSelect: () => dialogs.open({ kind: 'resource', machineId: tab.machineId, ref: tab.ref }),
        },
        ...(shareable
          ? [
              {
                label: 'Share…',
                icon: <ShareNetworkIcon aria-hidden="true" />,
                onSelect: () =>
                  dialogs.open({ kind: 'share', machineId: tab.machineId, resourceId: tab.ref.id }),
                ...(tooOld
                  ? {
                      disabled: true,
                      description: app
                        ? `Update Lem Engine on ${plain(tab.machineAlias)} to share apps.`
                        : `${plain(tab.machineAlias)} needs a newer Lem Engine to share terminals.`,
                    }
                  : {}),
              },
              ...stops,
            ]
          : []),
      ];
  return { more, ownTab, sharing, moved };
}

/**
 * A pane's head: what is in it, its connection (a button: the connection
 * dialog), another one beside it, Open in its own tab (Use here while it is
 * there), Full screen and More (the resource dialog).
 *
 * Narrow (a phone, 320 px up), the buttons are icons only and all stay: one
 * tap each. What gives way, in order: the machine's name (a screen reader's
 * only, below sm), Full screen's word (below sm), then the connection chip's
 * words, down to its dot (it shrinks first, by weight), and only then the
 * resource's name, which keeps what the chip has given up.
 */
export function PaneHead({
  tab,
  onFull,
  beside,
  shown = true,
}: {
  tab: Tab;
  onFull: () => void;
  beside: BesideAction;
  /** The workspace is on screen (a shared terminal's presence is read then). */
  shown?: boolean;
}) {
  const s = useConn(tab);
  const openConn = useConnectionOpen(tab);
  const Icon = kindIcon(tab);
  const t = tone(s);
  const label = tab.label;
  const guest = tab.guest !== undefined;
  const app = tab.ref.kind === 'app';
  const { more, ownTab, sharing, moved } = usePaneMenu(tab);
  return (
    <>
      <div className="flex items-center gap-x-2 px-3 py-1.5 text-xs sm:gap-x-3" data-testid="pane-head">
        <span className="flex min-w-0 items-center gap-2">
          <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="truncate" data-testid="pane-name">
            <span className="font-medium">{label}</span>
            {/* The tab names the machine: below sm only a screen reader is told here, so the chip fits. */}
            <span className="text-muted-foreground max-sm:sr-only"> on {tab.machineAlias}</span>
          </span>
        </span>
        {/* In its own tab: the card and the status line say so; no chip, as
            there is no connection to show. */}
        {s.status !== 'elsewhere' && (
          <button
            type="button"
            aria-label={`Connection: ${label}`}
            title={s.detail !== '' ? `${statusLabel(s)}. ${s.detail}` : statusLabel(s)}
            className={cn(
              // shrink-[8]: its words give way before the resource's name.
              'inline-flex min-w-0 shrink-[8] items-center gap-1.5 whitespace-nowrap rounded-full border px-2 py-0.5 font-medium transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
              chipTone[t],
            )}
            onPointerDown={openConn.onPointerDown}
            onClick={openConn.onClick}
          >
            <Dot tone={t} pulse={connecting(s)} />
            <span className="truncate">{statusLabel(s)}</span>
          </button>
        )}
        <span className="ml-auto flex shrink-0 gap-1">
          {!guest && (
            <Button
              size="xs"
              variant="ghost"
              className="max-sm:px-2"
              aria-label={beside.label}
              title={beside.title}
              disabled={beside.disabled}
              onClick={beside.run}
              data-testid="pane-beside"
            >
              {app ? <BrowsersIcon aria-hidden="true" /> : <TerminalIcon aria-hidden="true" />}
            </Button>
          )}
          {ownTab !== null && (
            <Button
              size="xs"
              variant="ghost"
              className="max-sm:px-2"
              aria-label={`${ownTab.name}: ${label}`}
              title={ownTab.name}
              disabled={ownTab.disabled}
              onClick={ownTab.run}
              data-testid="pane-own-tab"
            >
              {ownTab.icon}
            </Button>
          )}
          <Button
            size="xs"
            variant="ghost"
            className="max-sm:px-2"
            onClick={onFull}
            aria-label={`Full screen: ${label}`}
            title="Full screen: this pane fills the screen. Exit with the button at its top right."
          >
            <ArrowsOutSimpleIcon aria-hidden="true" />
            <span className="max-sm:hidden">Full screen</span>
          </Button>
          {more.length > 0 && (
            <MenuButton
              size="xs"
              variant="ghost"
              className="max-sm:px-2"
              aria-label={`More: ${label}`}
              title="More"
              menuLabel={`More: ${label}`}
              items={more}
            >
              <DotsThreeIcon aria-hidden="true" />
            </MenuButton>
          )}
        </span>
      </div>
      {sharing && <SharedLine tab={tab} shown={shown} />}
      <SafariLine machineId={tab.machineId} resource={tab.ref} moved={moved} />
    </>
  );
}

/**
 * A pane's way in from the keyboard, first in its slot: frames are out of
 * the Tab order (frame-host.ts), so this gives the pane's frame the keys, as
 * a click in it does. A frame's own content is still in the order on some
 * engines (Chromium), and this keeps the dashboard between two frames' in
 * it: Tab out of one frame comes here first. Shown only while it has the
 * focus.
 */
export function TypeIn({ tab, onGive }: { tab: FramedTab; onGive?: () => void }) {
  return (
    <button
      type="button"
      className="sr-only rounded-md bg-surface px-2 py-1 text-xs font-medium focus-visible:not-sr-only focus-visible:absolute focus-visible:top-2 focus-visible:left-2 focus-visible:z-20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      aria-label={`Type in ${tab.label} on ${tab.machineAlias}`}
      onClick={() => {
        onGive?.();
        tab.host.focus();
      }}
    >
      Type in {tab.label}
    </button>
  );
}

/**
 * Over a frame that does not have the keys by the dashboard's act: the
 * pointer is the dashboard's here, so a frame cannot tell a press from its
 * own grab (runtime/focus-guard.ts). A press gives the frame the keys and
 * does nothing else (it is not passed on): the cover goes once the frame has
 * them. Wheel and hover reach a pane only once it has been pressed.
 */
function Cover({ tab, onPress, onGive }: { tab: FramedTab; onPress: () => void; onGive?: () => void }) {
  // A touch's or a pen's press under way on this cover: its pointer.
  const touch = useRef<number | null>(null);
  const give = () => {
    onGive?.();
    tab.host.focus();
  };
  return (
    <div
      aria-hidden="true"
      className="absolute inset-0"
      data-testid={`cover-${tab.ref.id}`}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        // No mouse events for this press: a tap's come after its pointerup,
        // when the cover is gone, and its mousedown would put the keys on
        // what is behind (the Workspace).
        e.preventDefault();
        onPress();
        // A touch or a pen gives on its lift (pointerup), a mouse on its
        // press: only those are a user activation (HTML), and iOS's Safari
        // moves no keys into a cross-origin frame without one (the pane
        // stayed covered, no keyboard).
        if (e.pointerType === 'touch' || e.pointerType === 'pen') touch.current = e.pointerId;
        else give();
      }}
      onPointerUp={(e) => {
        if (touch.current !== e.pointerId) return;
        touch.current = null;
        // Lifted on the cover: a drag that ends elsewhere gives nothing.
        const r = e.currentTarget.getBoundingClientRect();
        if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) return;
        give();
      }}
      onPointerCancel={(e) => {
        if (touch.current === e.pointerId) touch.current = null;
      }}
      // The press would put the keys on the Workspace (its tabindex) after
      // the frame's.
      onMouseDown={(e) => e.preventDefault()}
    />
  );
}

/** A press on a cover until it ends: the cover stays for the rest of it (its
 * mousedown and click land on the cover, not on the Workspace behind, which
 * would take the keys back from the frame just given them: measured on
 * Chromium, the cover gone before the mousedown). */
function usePress(): [boolean, () => void] {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (!held) return;
    // The window's own blur, not an element's: the frame taking the keys
    // blurs the element that had them.
    const end = (e: Event) => {
      if (e.type !== 'blur' || e.target === window) setHeld(false);
    };
    const types = ['pointerup', 'pointercancel', 'blur'] as const;
    for (const t of types) window.addEventListener(t, end, true);
    return () => {
      for (const t of types) window.removeEventListener(t, end, true);
    };
  }, [held]);
  return [held, () => setHeld(true)];
}

/** In two panes: which pane tabs open in, and the button that moves it. */
export function PaneFocus({
  name,
  focused,
  onFocus,
}: {
  name: string;
  focused: boolean;
  onFocus: () => void;
}) {
  return (
    <button
      type="button"
      className={cn(
        'flex w-full items-center gap-1.5 border-b border-border px-3 py-1 text-left font-mono text-[11px] uppercase tracking-wide focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
        focused ? 'text-foreground' : 'text-muted-foreground hover:text-foreground',
      )}
      aria-pressed={focused}
      onClick={onFocus}
    >
      {focused && <span aria-hidden="true" className="size-1.5 rounded-full bg-brand" />}
      {name}
      {focused ? ' (tabs open here)' : ': choose to open tabs here'}
    </button>
  );
}

const STATE_ICON: Partial<Record<TabStatus, Icon>> = {
  failed: PlugsIcon,
  closed: PlugsIcon,
  identity_failed: ShieldWarningIcon,
  limited: HourglassIcon,
  stale: ArrowClockwiseIcon,
  offline: WifiSlashIcon,
};

/** Over a pane: what it waits for, as a pill over the frame, and what can
 * be done meanwhile. */
function Waiting({
  at,
  area,
  children,
  action,
}: {
  at: string;
  area?: CSSProperties;
  children: string;
  action?: ReactNode;
}) {
  return (
    <div className={cn(at, 'pointer-events-none flex flex-col items-center gap-2 p-4')} style={area}>
      <p
        role="status"
        className="flex h-fit items-center gap-2 rounded-full border border-border bg-surface/95 px-3.5 py-1.5 text-sm shadow-sm"
      >
        <CircleNotchIcon className="size-4 animate-spin text-muted-foreground" aria-hidden="true" />
        {children}
      </p>
      {action !== undefined && <div className="pointer-events-auto">{action}</div>}
    </div>
  );
}

/** What brings a pane open in its own tab back (ADR-0014 §13). */
export const USE_HERE = 'Use here';

/** A pane whose tab is open in its own tab: its state, and Use here. */
function Elsewhere({ tab, at, area }: { tab: Tab; at: string; area?: CSSProperties }) {
  const { workspace } = useLem();
  return (
    <div
      className={cn(at, 'flex items-center justify-center p-1.5 sm:p-4')}
      style={area}
      data-testid="pane-elsewhere"
    >
      <div className="flex min-w-0 max-w-sm flex-col items-center gap-3 rounded-xl border border-border bg-surface p-3 text-center shadow-sm sm:p-6">
        <span
          aria-hidden="true"
          className="grid size-10 place-items-center rounded-full bg-muted text-secondary-foreground"
        >
          <ArrowSquareOutIcon className="size-5" weight="regular" />
        </span>
        <p className="font-medium" role="status">
          {ELSEWHERE_TEXT}
        </p>
        <Button size="sm" variant="outline" onClick={() => workspace.useHere(tab.id)}>
          <ArrowSquareInIcon aria-hidden="true" />
          {USE_HERE}
        </Button>
      </div>
    </div>
  );
}

/** Over a pane that is not connected: what happened, and what to do.
 * `area`: the pane's body in the grid (runtime/layout/place.ts). */
export function PaneState({ tab, place = '', area }: { tab: Tab; place?: string; area?: CSSProperties }) {
  const s = useConn(tab);
  const inv = useInventory();
  const at = cn(place, 'z-10 min-h-0 overflow-hidden');
  if (tab.elsewhere === true) return <Elsewhere tab={tab} at={at} area={area} />;
  // Open: an app's hint if it has shown nothing yet.
  if (s.status === 'open')
    return tab.conn !== null && tab.ref.kind === 'app' ? (
      <StillLoading conn={tab.conn} label={tab.label} className={at} style={area} />
    ) : null;
  const where = `${tab.label} on ${tab.machineAlias}`;
  const again = (
    <Button size="sm" variant="outline" onClick={() => void inv.reload()}>
      <ArrowClockwiseIcon aria-hidden="true" />
      Check again
    </Button>
  );
  // A kept tab: checked against the inventory first, then connected as shown.
  // Its names come from the inventory: until then, no names at all. A read
  // that does not come (or says nothing yet) can be asked for again.
  if (tab.idle === 'unchecked')
    return (
      <Waiting at={at} area={area} action={again}>
        {tab.item === null ? 'Checking this tab…' : `Checking ${where}…`}
      </Waiting>
    );
  if (tab.idle === 'ready' || connecting(s))
    return <Waiting at={at} area={area}>{`Connecting to ${where}…`}</Waiting>;
  if (tab.guest !== undefined && s.viewEnd !== undefined && tab.conn !== null)
    return (
      <ViewEnded tab={tab} at={at} area={area} end={s.viewEnd} revoked={s.revoked === true} conn={tab.conn} />
    );
  // A share's pane whose share ended before it connected (synced from
  // another device): Access ended, never removed by itself (ADR-0015 §8.2).
  if (tab.guest !== undefined && (tab.ref.kind === 'app' || tab.idle === 'ended' || tab.idle === 'pending'))
    return <AppGuestState tab={tab} at={at} area={area} />;
  const signIn = s.reauth === true && tab.guest !== undefined;
  const Icon = signIn ? KeyIcon : (STATE_ICON[s.status] ?? PlugsIcon);
  const conn = tab.conn;
  return (
    <div
      className={cn(at, 'flex items-center justify-center bg-background/80 p-1.5 backdrop-blur-[2px] sm:p-4')}
      style={area}
    >
      {/* Narrow (a split pane on a phone is about 165 px): less padding, so
          the card and its button stay inside the pane. */}
      <div className="flex min-w-0 max-w-sm flex-col items-center gap-3 rounded-xl border border-border bg-surface p-3 text-center shadow-sm sm:p-6">
        <span
          aria-hidden="true"
          className={cn(
            'grid size-10 place-items-center rounded-full',
            tone(s) === 'grey'
              ? 'bg-muted text-secondary-foreground'
              : tone(s) === 'amber'
                ? 'bg-amber-50 text-amber-700'
                : 'bg-red-50 text-red-600',
          )}
        >
          <Icon className="size-5" weight="regular" />
        </span>
        <div className="flex flex-col gap-1">
          <p className="font-medium">{signIn ? "Confirm it's you" : statusLabel(s)}</p>
          <p className="text-sm text-muted-foreground">
            {signIn && tab.guest !== undefined
              ? `Sign in again to type in ${plain(tab.guest.ownerName)}'s terminal. You'll come back here.`
              : tab.idle === 'offline'
                ? `${tab.machineAlias} is offline. ${tab.label} connects once it is back.`
                : s.detail !== ''
                  ? s.detail
                  : `${where} is not connected.`}
          </p>
        </div>
        {conn === null ? (
          again
        ) : s.reauth === true && tab.guest !== undefined ? (
          <Button size="sm" className="max-md:h-11" asChild>
            <a
              href={stepUpUrl(`/shared?open=${encodeURIComponent(tab.guest.shareId)}`)}
              // This tab asked: the way back may open it (SharedPage).
              onClick={() => tab.guest !== undefined && markPendingOpen(tabStorage(), tab.guest.shareId)}
            >
              <SignInIcon aria-hidden="true" />
              Sign in again
            </a>
          </Button>
        ) : s.status === 'stale' ? (
          <Button size="sm" onClick={() => location.reload()}>
            <ArrowClockwiseIcon aria-hidden="true" />
            Reload page
          </Button>
        ) : (
          s.status !== 'identity_failed' && (
            <Button size="sm" onClick={() => void conn.reconnect()} disabled={s.reconnectsLeft === 0}>
              <ArrowClockwiseIcon aria-hidden="true" />
              Try again
            </Button>
          )
        )}
      </div>
    </div>
  );
}

/**
 * Over an app shared with the user that is not connected (ADR-0013 §11):
 * the share over (why, from Shared with me, and Close tab, never Try
 * again), its machine offline (it connects once back), else what the
 * connection said (no longer shared, limit reached, …) and Try again.
 * Fixed words and the share's own, never the app's.
 */
function AppGuestState({ tab, at, area }: { tab: Tab; at: string; area?: CSSProperties }) {
  const s = useConn(tab);
  const { workspace } = useLem();
  const { shared } = useSharing();
  const id = tab.guest?.shareId;
  const share = shared.state === 'ok' ? shared.value.find((x) => x.id === id) : undefined;
  // 'ended': Shared with me lists no active share of this resource for it.
  const over = tab.idle === 'ended' || (share !== undefined && isOver(share));
  // Listed, not active yet: it connects once the owner gives access.
  const pending = !over && tab.idle === 'pending';
  const conn = tab.conn;
  const offline = !over && !pending && (tab.idle === 'offline' || s.status === 'offline');
  const title = over ? 'Access ended' : pending ? 'Waiting for access' : offline ? 'Offline' : statusLabel(s);
  const why = over
    ? share !== undefined && isOver(share)
      ? overText(share)
      : 'It is no longer shared with you.'
    : pending
      ? share !== undefined
        ? `${stateText(share, 'grantee')}.`
        : IDLE_DETAIL.pending
      : offline
        ? `${plain(tab.machineAlias)} is offline. ${plain(tab.label)} connects once it is back.`
        : s.detail !== ''
          ? s.detail
          : `${plain(tab.label)} is not connected.`;
  return (
    <div
      className={cn(at, 'flex items-center justify-center bg-background/80 p-1.5 backdrop-blur-[2px] sm:p-4')}
      style={area}
      data-testid="app-guest-state"
      data-over={over ? 'true' : undefined}
    >
      <div className="flex min-w-0 max-w-sm flex-col items-center gap-3 rounded-xl border border-border bg-surface p-3 text-center shadow-sm sm:p-6">
        <span
          aria-hidden="true"
          className="grid size-10 place-items-center rounded-full bg-muted text-secondary-foreground"
        >
          {offline ? (
            <WifiSlashIcon className="size-5" weight="regular" />
          ) : (
            <PlugsIcon className="size-5" weight="regular" />
          )}
        </span>
        <div className="flex flex-col gap-1" role="status">
          <p className="font-medium">{title}</p>
          <p className="text-sm text-muted-foreground">{why}</p>
        </div>
        {over ? (
          <Button size="sm" variant="outline" onClick={() => workspace.close(tab.id)}>
            Close tab
          </Button>
        ) : (
          conn !== null &&
          !offline && (
            <Button size="sm" onClick={() => void conn.reconnect()} disabled={s.reconnectsLeft === 0}>
              <ArrowClockwiseIcon aria-hidden="true" />
              Try again
            </Button>
          )
        )}
      </div>
    </div>
  );
}

/**
 * Over a guest's view that ended (the frame's stream_end, or a revoke):
 * what happened, in fixed words, and why when the dashboard's own state
 * says (Shared with me, or the control plane's revoke). Nothing here is
 * done by itself: Try again is a click, and only while the share can still
 * be used.
 */
function ViewEnded({
  tab,
  at,
  area,
  end,
  revoked,
  conn,
}: {
  tab: Tab;
  at: string;
  area?: CSSProperties;
  end: 'refused' | 'ended';
  revoked: boolean;
  conn: NonNullable<Tab['conn']>;
}) {
  const s = useConn(tab);
  const { shared } = useSharing();
  const id = tab.guest?.shareId;
  const share = shared.state === 'ok' ? shared.value.find((x) => x.id === id) : undefined;
  const t = viewEndText(end, share, revoked);
  return (
    <div
      className={cn(at, 'flex items-center justify-center bg-background/80 p-1.5 backdrop-blur-[2px] sm:p-4')}
      style={area}
      data-testid="view-end"
      data-reason={end}
    >
      <div className="flex min-w-0 max-w-sm flex-col items-center gap-3 rounded-xl border border-border bg-surface p-3 text-center shadow-sm sm:p-6">
        <span
          aria-hidden="true"
          className="grid size-10 place-items-center rounded-full bg-muted text-secondary-foreground"
        >
          <EyeSlashIcon className="size-5" weight="regular" />
        </span>
        <div className="flex flex-col gap-1" role="status">
          <p className="font-medium">{t.title}</p>
          {t.why !== null && <p className="text-sm text-muted-foreground">{t.why}</p>}
        </div>
        {t.again && (
          <Button size="sm" onClick={() => void conn.reconnect()} disabled={s.reconnectsLeft === 0}>
            <ArrowClockwiseIcon aria-hidden="true" />
            Try again
          </Button>
        )}
      </div>
    </div>
  );
}

/** A slot in version 2's tiling (components/workspace/Tiling.tsx). */
export interface TiledSlot {
  /** Its rectangle (and padding) in the panes' container. */
  style: CSSProperties;
  /** Compact: edge to edge, no border. */
  edge: boolean;
  /** Someone else's (a share): the sky border (§8.1). */
  share: boolean;
  /** The pane with the keys, among others shown: the ink border. */
  active: boolean;
  /** No pointer for the frame: a drag, or the settle. */
  off: boolean;
  /** The frame's size held while a divider moves, or null. */
  held: { w: number; h: number } | null;
}

/** A tab's frame. Mounted once, where the tab's slot is, once the tab has
 * one (a kept tab gets it when first shown); only its classes and its grid
 * area change after that (runtime/layout/place.ts): it is never moved. */
export function FrameSlot({
  tab,
  place,
  area,
  bare,
  keys = false,
  covered = false,
  onGive,
  tiled,
}: {
  tab: Tab;
  /** 'hidden' when not shown. */
  place: string;
  /** Its pane's body in the grid, from the tree; none while hidden. */
  area?: CSSProperties;
  bare: boolean;
  /** Its frame has the keys (the focus guard's reading): the ring. */
  keys?: boolean;
  /** Its frame does not have the keys by the dashboard's act: a press on
   * the pane is the dashboard's, and gives them (runtime/focus-guard.ts). */
  covered?: boolean;
  /** The user gives this frame the keys (a press on its cover, its Type
   * in): before the dashboard's focus call. */
  onGive?: () => void;
  /** Version 2's tiling (Tiling.tsx): the slot's rectangle and how it is
   * drawn, instead of a grid area. */
  tiled?: TiledSlot;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (el !== null && tab.idle === null && tab.host.el.parentElement === null) void tab.conn.start(el);
  }, [tab]);
  const [held, press] = usePress();
  const cover = covered || held;
  const t = tiled;
  // A menu open, or just closed (ui/menu.tsx): it may lie or have lain over
  // this frame, so neither a click on an item, the press that closes it,
  // nor a double click's second is the frame's (§5.2), in either view.
  const menuShield = useMenuShield();
  return (
    <div
      className={cn(
        'relative flex min-h-0 flex-col overflow-hidden bg-surface',
        t === undefined && !bare && 'rounded-b-xl border border-t-0',
        t === undefined && !bare && (keys ? 'border-brand' : 'border-border'),
        // The padding a divider's hit area reaches over is the slot's own,
        // painted as the frame's background, so a press there is never the
        // frame's (layout/tile.ts).
        t !== undefined && cn('absolute', tab.ref.kind === 'terminal' ? 'bg-black' : 'bg-surface'),
        t !== undefined && !t.edge && 'rounded-b-lg border border-t-0',
        t !== undefined &&
          !t.edge &&
          (t.active ? 'border-secondary-foreground' : t.share ? 'border-sky-500' : 'border-border'),
        // While anything is dragged and until the settle, no frame takes the
        // pointer (§5.2, M-5): the third part of the cover.
        t?.off === true && 'pointer-events-none',
        menuShield && 'pointer-events-none',
        place,
      )}
      style={t === undefined ? area : t.style}
      data-testid={`slot-${tab.ref.id}`}
      data-tab={tab.id}
      data-keys={keys ? 'true' : undefined}
      data-off={t?.off === true ? 'true' : undefined}
      data-menu-off={menuShield ? 'true' : undefined}
    >
      {/* Before the frame: Tab from one frame to the next passes through
          the dashboard here (the user's own act), never straight across. */}
      {tab.idle === null && <TypeIn tab={tab} onGive={onGive} />}
      {/* Covered, the frame takes no pointer (ADR-0015 M-5: a cover alone
          does not stop one on Chromium), and is out of the accessibility
          tree: a screen reader's activation in it would be the frame taking
          the keys, a strike. Its Type in (above) is the way in. */}
      <div
        ref={ref}
        className={cn('min-h-0 flex-1', cover && 'pointer-events-none')}
        // A terminal held at its size while a divider moves (Tiling.tsx): its
        // engine is told once the pointer rests, not at every step.
        style={t?.held == null ? undefined : { width: t.held.w, height: t.held.h, flex: 'none' }}
        aria-hidden={cover ? 'true' : undefined}
      />
      {tab.idle === null && cover && <Cover tab={tab} onPress={press} onGive={onGive} />}
      {/* A guest's terminal never takes program copies: no question. */}
      {tab.ref.kind === 'terminal' && tab.guest === undefined && <CopyAsk tab={tab} />}
    </div>
  );
}

/** The button that ends full screen: small, at the top right, over the
 * pane; for a guest, at the end of the guest's line over the frame. */
export function ExitFull({ tab, onExit }: { tab: Tab; onExit: () => void }) {
  const exit = (
    <Button
      size="icon-sm"
      variant="outline"
      className="pointer-events-auto opacity-60 shadow-sm hover:opacity-100 focus-visible:opacity-100"
      aria-label={`Exit full screen: ${tab.label} on ${tab.machineAlias}`}
      title="Exit full screen"
      onClick={onExit}
      data-testid="exit-full"
    >
      <ArrowsInSimpleIcon aria-hidden="true" />
    </Button>
  );
  // Someone else's terminal or app keeps Lem's mark and its owner's name in
  // full screen, above the frame: nothing the frame draws is under them.
  if (tab.guest !== undefined) return <GuestBar tab={tab} exit={exit} />;
  return (
    <div className="pointer-events-none absolute top-[calc(env(safe-area-inset-top)+0.375rem)] right-[calc(env(safe-area-inset-right)+0.375rem)] z-20 flex items-start gap-1.5 [&>*]:pointer-events-auto">
      <FullPresence tab={tab} />
      {exit}
    </div>
  );
}
