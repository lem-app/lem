// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useRef, useSyncExternalStore, type MouseEvent } from 'react';
import type { Tone } from '@/components/brand';
import { useDialogs } from '@/components/dialogs/controller';
import { grantMark } from '@/runtime/focus-guard';
import type { ShareItem } from '@/api/types';
import { endText, isOver, plain, stateText, toastName } from '@/lib/sharing';
import type { Stop } from '@/lock/keeper';
import { GUEST_TEXT, VIEW_TEXT, type ConnSnapshot, type ConnStatus } from '@/runtime/connection';
import type { Idle, Tab } from '@/runtime/workspace';

export type TabStatus = ConnStatus | 'idle' | 'offline' | 'elsewhere' | 'suspended';

export interface TabSnapshot extends Omit<ConnSnapshot, 'status'> {
  status: TabStatus;
}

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

export const ELSEWHERE_TEXT = 'In its own tab';

const ELSEWHERE: TabSnapshot = {
  status: 'elsewhere',
  path: null,
  transport: 'auto',
  reconnectsLeft: 0,
  detail: '',
};

export const SUSPENDED_TEXT = {
  title: 'Suspended',
  why: 'Suspended to save connections',
} as const;

const SUSPENDED: TabSnapshot = {
  status: 'suspended',
  path: null,
  transport: 'auto',
  reconnectsLeft: 0,
  detail: SUSPENDED_TEXT.why,
};

const noSubscription = () => () => {};

// Somebody else's machine is no part of this browser's lock: whatever stop a guest's connection is
// given, its pane neither says "Locked" nor asks for this person's passkey. Kept per snapshot, since
// a store has to give the same object until it changes.
const guests = new WeakMap<ConnSnapshot, ConnSnapshot>();
function connSnapshot(tab: Pick<Tab, 'guest'>, s: ConnSnapshot): ConnSnapshot {
  if (tab.guest === undefined || s.lock === undefined) return s;
  let own = guests.get(s);
  if (own === undefined) guests.set(s, (own = { ...s, lock: undefined }));
  return own;
}

export function useConn(
  tab: Pick<Tab, 'conn' | 'idle' | 'elsewhere' | 'suspended'> & Partial<Pick<Tab, 'guest'>>,
): TabSnapshot {
  const { conn, idle, elsewhere } = tab;
  return useSyncExternalStore(conn === null ? noSubscription : (fn) => conn.subscribe(fn), () =>
    conn !== null
      ? connSnapshot(tab, conn.snapshot)
      : elsewhere === true
        ? ELSEWHERE
        : idle === 'ready' && tab.suspended !== undefined
          ? SUSPENDED
          : IDLE[idle ?? 'unchecked'],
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
  stopped: 'stopped',
  idle: 'not connected yet',
  offline: 'machine offline',
  elsewhere: 'in its own tab',
  suspended: 'suspended',
};

// An ICE restart keeps its frame and terminal, so it is still 'open'.
export const reconnecting = (s: TabSnapshot): boolean => s.status === 'open' && s.reconnecting === true;

// The frame left a ping unanswered (runtime/liveness.ts); its connection may be as good as ever.
export const unresponsive = (s: TabSnapshot): boolean => s.status === 'open' && s.unresponsive === true;

// Nothing about the connection that the user need be told.
export const fine = (s: TabSnapshot): boolean => s.status === 'open' && !reconnecting(s) && !unresponsive(s);

export const HELD_TEXT = 'The dashboard stopped unexpectedly; shared apps were not restarted';

// The stops that a press in a card of the dashboard's own can end.
export type CardStop = Extract<Stop, 'unlock' | 'account'>;

export function cardStop(s: TabSnapshot): CardStop | null {
  return s.lock === 'unlock' || s.lock === 'account' ? s.lock : null;
}

// Which pane has the card: the chosen one, else the first that needs it. One at a time, as one press
// ends the stop in every pane.
export function useCardPane(tabs: readonly Tab[], selected: string): string | null {
  return useSyncExternalStore(
    (fn) => {
      const offs = tabs.map((t) => t.conn?.subscribe(fn));
      return () => {
        for (const off of offs) off?.();
      };
    },
    () => {
      const need = tabs.filter((t) => t.conn !== null && cardStop(connSnapshot(t, t.conn.snapshot)) !== null);
      return (need.find((t) => t.id === selected) ?? need[0])?.id ?? null;
    },
  );
}

export function tone(s: TabSnapshot): Tone {
  if (s.lock === 'unlock') return 'amber';
  if (s.reauth === true) return 'amber';
  if (reconnecting(s) || unresponsive(s)) return 'amber';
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
    case 'suspended':
      return 'grey';
    default:
      return 'red';
  }
}

export const connecting = (s: TabSnapshot): boolean => s.status === 'loading' || s.status === 'connecting';

export const WAIT_TEXT = {
  title: 'Waiting to connect',
  why: 'Lem starts a few connections at a time',
} as const;

export const waitTime = (seconds: number): string => `About ${seconds} s`;

export const inQueue = (s: TabSnapshot): boolean => connecting(s) && s.wait !== undefined;

export function pathWord(s: TabSnapshot): string | null {
  if (s.path === null) return null;
  if (s.path === 'direct') return 'direct';
  return s.transport === 'relay' ? 'relay only' : 'relayed';
}

export function statusLabel(s: TabSnapshot): string {
  if (unresponsive(s)) return 'Not responding';
  if (reconnecting(s)) return 'Reconnecting…';
  if (s.status === 'open') {
    const p = pathWord(s);
    return p === null ? 'Connected' : `Connected · ${p}`;
  }
  if (inQueue(s)) return WAIT_TEXT.title;
  if (connecting(s)) return 'Connecting…';
  if (s.reauth === true) return 'Sign-in needed';
  if (s.lock === 'unlock') return 'Passkey needed';
  if (s.status === 'failed') return "Couldn't connect";
  if (s.status === 'closed') return 'Disconnected';
  if (s.status === 'identity_failed') return 'Host identity check failed';
  if (s.status === 'limited') return 'Reconnect limit reached';
  if (s.status === 'stopped') return 'Stopped';
  if (s.status === 'idle') return 'Not connected yet';
  if (s.status === 'offline') return 'Machine offline';
  if (s.status === 'elsewhere') return ELSEWHERE_TEXT;
  if (s.status === 'suspended') return SUSPENDED_TEXT.title;
  return 'Reload needed';
}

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
  // A share that is over, or a revoke, outranks the engine's refusal.
  if (share !== undefined && isOver(share))
    return { title: VIEW_TEXT.ended, why: overText(share), again: false };
  if (revoked) return { title: VIEW_TEXT.ended, why: GUEST_TEXT.ended, again: false };
  if (end === 'refused') return { title: VIEW_TEXT.refused, why: VIEW_TEXT.refusedWhy, again: true };
  return { title: VIEW_TEXT.ended, why: null, again: true };
}

// The owner's name is quoted and bounded so it cannot read as the dashboard's own words.
export function overText(share: ShareItem): string {
  const why = endText(share, 'grantee');
  if (why !== null) return why;
  if (share.state === 'revoked')
    return plain(share.owner_name) === ''
      ? 'The owner stopped sharing.'
      : `${toastName(share.owner_name)} stopped sharing.`;
  return `${stateText(share, 'grantee')}.`;
}

export function connWords(s: TabSnapshot): string {
  if (s.status !== 'open' || reconnecting(s) || unresponsive(s)) return statusLabel(s);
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

// The frame had the keys only if the guard's grant held at pointerdown, before the press moved them
// to the button.
// A keyboard click (detail 0) had none.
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
