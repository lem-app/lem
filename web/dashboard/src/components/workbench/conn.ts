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

/** A tab's connection, in words and tones, for the workbench and its dialog. */

import { useSyncExternalStore } from 'react';
import type { Tone } from '@/components/brand';
import type { ConnSnapshot } from '@/runtime/connection';
import type { Tab } from '@/runtime/workspace';

/** The tab's connection; re-renders when it changes. */
export function useConn(tab: Pick<Tab, 'conn'>): ConnSnapshot {
  return useSyncExternalStore(
    (fn) => tab.conn.subscribe(fn),
    () => tab.conn.snapshot,
  );
}

export const STATUS_TEXT: Record<ConnSnapshot['status'], string> = {
  loading: 'loading',
  connecting: 'connecting',
  open: 'connected',
  closed: 'closed',
  failed: 'failed',
  identity_failed: 'host identity check failed',
  limited: 'reconnect limit',
  stale: 'reload needed',
};

export function tone(s: ConnSnapshot): Tone {
  switch (s.status) {
    case 'open':
      return 'green';
    case 'loading':
    case 'connecting':
      return 'amber';
    case 'closed':
      return 'grey';
    default:
      return 'red';
  }
}

export const connecting = (s: ConnSnapshot): boolean => s.status === 'loading' || s.status === 'connecting';

/** The path as a word: "direct", "relayed", "relay only", or null while
 * there is none. */
export function pathWord(s: ConnSnapshot): string | null {
  if (s.path === null) return null;
  if (s.path === 'direct') return 'direct';
  return s.transport === 'relay' ? 'relay only' : 'relayed';
}

/** The state as a short phrase: "Connected · direct", "Connecting…". */
export function statusLabel(s: ConnSnapshot): string {
  if (s.status === 'open') {
    const p = pathWord(s);
    return p === null ? 'Connected' : `Connected · ${p}`;
  }
  if (connecting(s)) return 'Connecting…';
  if (s.status === 'failed') return "Couldn't connect";
  if (s.status === 'closed') return 'Disconnected';
  if (s.status === 'identity_failed') return 'Host identity check failed';
  if (s.status === 'limited') return 'Reconnect limit reached';
  return 'Reload needed';
}

/** The state as a sentence fragment: "Connected directly", "Connected
 * through the relay (relay only)", "Connecting…". */
export function connWords(s: ConnSnapshot): string {
  if (s.status !== 'open') return statusLabel(s);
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
