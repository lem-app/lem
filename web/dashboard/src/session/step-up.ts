// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { stepUpUrl } from '@/api/client';
import { settingsPath } from '@/lib/settings-pages';
import { leavePage } from '@/lib/sharing';

const KEY = 'lem.step-up.v1';
const PARAM = 'back';
// The control plane goes back to no address with a query on Home, nor to one with a % in it.
const BACK = settingsPath('security');

// What the person was about to do, which goes on once the browser is trusted.
export type PressedFor = 'lock-on' | 'add-passkey';

export interface Trip {
  nonce: string;
  // Where the person was, with what is to go on there.
  path: string;
  at: number;
  // The session in which Trust was pressed, if that is what the step-up is for.
  trust?: string;
  what?: PressedFor;
}

// Leaves for a step-up. It comes back to an address only this trip knows, and one that was given up never
// does. False: the tab keeps nothing, and the page stays.
export function stepUpFrom(
  tab: Storage | null,
  path: string,
  press: Pick<Trip, 'trust' | 'what'> = {},
): boolean {
  if (tab === null) return false;
  const trip: Trip = { nonce: crypto.randomUUID(), path, at: Date.now(), ...press };
  try {
    tab.setItem(KEY, JSON.stringify(trip));
  } catch {
    return false;
  }
  leavePage.to(stepUpUrl(`${BACK}?${PARAM}=${trip.nonce}`));
  return true;
}

export function stepUp(tab: Storage | null, path: string): void {
  if (!stepUpFrom(tab, path)) leavePage.to(stepUpUrl(path));
}

export function forgetTrip(tab: Storage | null): void {
  try {
    tab?.removeItem(KEY);
  } catch {
    // Nothing kept.
  }
}

// Back where the person was. Every load uses the trip up, whatever comes of it.
export function takeTrip(tab: Storage | null): Trip | null {
  const query = new URLSearchParams(location.search);
  const nonce = query.get(PARAM);
  if (nonce !== null) {
    query.delete(PARAM);
    const rest = query.size > 0 ? `?${query}` : '';
    history.replaceState(history.state, '', location.pathname + rest + location.hash);
  }
  try {
    const trip = JSON.parse(tab?.getItem(KEY) ?? 'null') as Trip | null;
    forgetTrip(tab);
    if (trip === null || trip.nonce !== nonce) return null;
    history.replaceState(history.state, '', trip.path);
    return trip;
  } catch {
    forgetTrip(tab);
    return null;
  }
}
