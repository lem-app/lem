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

/** A tab's connection, in words and tones, for the workspace and its dialog. */

import { useRef, useSyncExternalStore, type MouseEvent } from 'react';
import type { Tone } from '@/components/brand';
import { useDialogs } from '@/components/dialogs/controller';
import { grantMark } from '@/runtime/focus-guard';
import type { ShareItem } from '@/api/types';
import { endText, isOver, plain, stateText, toastName } from '@/lib/sharing';
import { GUEST_TEXT, VIEW_TEXT, type ConnSnapshot, type ConnStatus } from '@/runtime/connection';
import type { Idle, Tab } from '@/runtime/workspace';

/**
 * A tab's status: its connection's, or, for a tab kept from an earlier page
 * and not connected yet (Idle in runtime/workspace.ts), 'idle' ("not
 * connected yet": it connects when shown) or 'offline' (its machine is
 * offline, as lib/resource-status.ts says it: it connects when shown once
 * the machine is back); 'elsewhere' for a tab open in its own tab, which
 * holds no connection until Use here (ADR-0014 §13). It is the tab's
 * data-status.
 */
export type TabStatus = ConnStatus | 'idle' | 'offline' | 'elsewhere';

export interface TabSnapshot extends Omit<ConnSnapshot, 'status'> {
  status: TabStatus;
}

/** What a tab not connected yet says, by why. */
export const IDLE_DETAIL: Record<Idle, string> = {
  unchecked: 'Not connected yet: it connects when shown.',
  ready: 'Not connected yet: it connects when shown.',
  offline: 'Its machine is offline: it connects once the machine is back.',
  unknown: "Its machine's list could not be read.",
  ended: 'Access ended.',
  pending: 'Waiting for access.',
};

const IDLE: Record<Idle, TabSnapshot> = {
  unchecked: idleSnapshot('unchecked'),
  ready: idleSnapshot('ready'),
  offline: idleSnapshot('offline'),
  unknown: idleSnapshot('unknown'),
  ended: idleSnapshot('ended'),
  pending: idleSnapshot('pending'),
};

function idleSnapshot(why: Idle): TabSnapshot {
  return {
    status: why === 'offline' ? 'offline' : why === 'ended' ? 'closed' : 'idle',
    path: null,
    transport: 'auto',
    reconnectsLeft: 0,
    detail: IDLE_DETAIL[why],
  };
}

/** The state of a tab open in its own tab, in words. */
export const ELSEWHERE_TEXT = 'In its own tab';

const ELSEWHERE: TabSnapshot = {
  status: 'elsewhere',
  path: null,
  transport: 'auto',
  reconnectsLeft: 0,
  detail: '',
};

const noSubscription = () => () => {};

/** The tab's connection, or why it has none yet; re-renders when it changes. */
export function useConn(tab: Pick<Tab, 'conn' | 'idle' | 'elsewhere'>): TabSnapshot {
  const { conn, idle, elsewhere } = tab;
  return useSyncExternalStore(conn === null ? noSubscription : (fn) => conn.subscribe(fn), () =>
    conn === null ? (elsewhere === true ? ELSEWHERE : IDLE[idle ?? 'unchecked']) : conn.snapshot,
  );
}

export const STATUS_TEXT: Record<TabStatus, string> = {
  loading: 'loading',
  connecting: 'connecting',
  open: 'connected',
  closed: 'closed',
  failed: 'failed',
  identity_failed: 'host identity check failed',
  limited: 'reconnect limit',
  stale: 'reload needed',
  idle: 'not connected yet',
  offline: 'machine offline',
  elsewhere: 'in its own tab',
};

/** An open connection whose path is being brought back (an ICE restart,
 * ADR-0017): its frame and terminal stay, so it is still 'open'. */
export const reconnecting = (s: TabSnapshot): boolean => s.status === 'open' && s.reconnecting === true;

/** The status in a word, as the tab strip shows it. */
export function statusWord(s: TabSnapshot): string {
  return reconnecting(s) ? 'reconnecting' : STATUS_TEXT[s.status];
}

export function tone(s: TabSnapshot): Tone {
  // A sign-in the share needs is a step to take, not a failure.
  if (s.reauth === true) return 'amber';
  if (reconnecting(s)) return 'amber';
  switch (s.status) {
    case 'open':
      return 'green';
    case 'loading':
    case 'connecting':
      return 'amber';
    case 'closed':
    case 'idle':
    case 'offline':
    case 'elsewhere':
      return 'grey';
    default:
      return 'red';
  }
}

export const connecting = (s: TabSnapshot): boolean => s.status === 'loading' || s.status === 'connecting';

/** The path as a word: "direct", "relayed", "relay only", or null while
 * there is none. */
export function pathWord(s: TabSnapshot): string | null {
  if (s.path === null) return null;
  if (s.path === 'direct') return 'direct';
  return s.transport === 'relay' ? 'relay only' : 'relayed';
}

/** The state as a short phrase: "Connected · direct", "Connecting…". */
export function statusLabel(s: TabSnapshot): string {
  if (reconnecting(s)) return 'Reconnecting…';
  if (s.status === 'open') {
    const p = pathWord(s);
    return p === null ? 'Connected' : `Connected · ${p}`;
  }
  if (connecting(s)) return 'Connecting…';
  if (s.reauth === true) return 'Sign-in needed';
  if (s.status === 'failed') return "Couldn't connect";
  if (s.status === 'closed') return 'Disconnected';
  if (s.status === 'identity_failed') return 'Host identity check failed';
  if (s.status === 'limited') return 'Reconnect limit reached';
  if (s.status === 'idle') return 'Not connected yet';
  if (s.status === 'offline') return 'Machine offline';
  if (s.status === 'elsewhere') return ELSEWHERE_TEXT;
  return 'Reload needed';
}

/** A guest's view that ended, as its tab says it: what happened, why when
 * the dashboard's own control-plane state says (its Shared with me list,
 * or a revoke on the connection), and whether Try again makes sense. Fixed
 * words, and the share's own (lib/sharing.ts), never the frame's or the
 * engine's. */
export interface ViewEnd {
  title: string;
  why: string | null;
  again: boolean;
}

export function viewEndText(
  end: 'refused' | 'ended',
  share: ShareItem | undefined,
  revoked: boolean,
): ViewEnd {
  // A share that is over, or a revoke, outranks the engine's refusal: Try
  // again only while the share can still be used.
  if (share !== undefined && isOver(share))
    return { title: VIEW_TEXT.ended, why: overText(share), again: false };
  if (revoked) return { title: VIEW_TEXT.ended, why: GUEST_TEXT.ended, again: false };
  if (end === 'refused') return { title: VIEW_TEXT.refused, why: VIEW_TEXT.refusedWhy, again: true };
  return { title: VIEW_TEXT.ended, why: null, again: true };
}

/** Why the share is over. The owner's name, when it is there, quoted and
 * bounded (toastName), so it cannot read as the dashboard's own words. */
export function overText(share: ShareItem): string {
  const why = endText(share, 'grantee');
  if (why !== null) return why;
  if (share.state === 'revoked')
    return plain(share.owner_name) === ''
      ? 'The owner stopped sharing.'
      : `${toastName(share.owner_name)} stopped sharing.`;
  return `${stateText(share, 'grantee')}.`;
}

/** The state as a sentence fragment: "Connected directly", "Connected
 * through the relay (relay only)", "Connecting…". */
export function connWords(s: TabSnapshot): string {
  if (s.status !== 'open' || reconnecting(s)) return statusLabel(s);
  if (s.path === 'direct') return 'Connected directly';
  if (s.path === 'relay')
    return s.transport === 'relay'
      ? 'Connected through the relay (relay only)'
      : 'Connected through the relay';
  return 'Connected';
}

export const chipTone: Record<Tone, string> = {
  green: 'border-green-200 bg-green-50 text-green-800',
  amber: 'border-amber-200 bg-amber-50 text-amber-800',
  red: 'border-red-200 bg-red-50 text-red-700',
  grey: 'border-border bg-subtle text-secondary-foreground',
};

/**
 * A press on a pane's connection status opens its Connection dialog. The
 * pane's frame had the keys by the dashboard's give just before (the
 * guard's grant, read at pointerdown, before the press moves them to the
 * button; not merely holding them: review of 48c7f94b, V5-S3-1): the dialog
 * gives them back as it closes, so typing goes on without a click, unless
 * the frame was struck meanwhile (ConnectionDialog). From the keyboard (a
 * click with no detail) the frame had none.
 */
export function useConnectionOpen(tab: Tab): {
  onPointerDown: () => void;
  onClick: (e: MouseEvent) => void;
} {
  const dialogs = useDialogs();
  const had = useRef<number | null>(null);
  return {
    onPointerDown: () => {
      had.current = tab.idle === null ? grantMark(tab.id) : null;
    },
    onClick: (e) => {
      const struck = e.detail !== 0 ? had.current : null;
      had.current = null;
      dialogs.open({ kind: 'connection', tabId: tab.id, ...(struck === null ? {} : { keys: { struck } }) });
    },
  };
}
