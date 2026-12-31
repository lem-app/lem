// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { stepUpUrl } from '@/api/client';
import { settingsPath } from '@/lib/settings-pages';
import { leavePage } from '@/lib/sharing';
import { keep, read, take } from './waiting';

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
  // The session in which Add was pressed, the machine's link it was pressed on, and the name
  // the machine is to have. remove: the machine whose removal was pressed on the question about Lock.
  // secret: of an install line, which nothing else in the tab keeps.
  add?: { session: string; rid: string; name: string; remove?: string; secret?: string };
}

// Leaves for a step-up. The nonce is this tab's secret, and the control plane goes back to the address with it
// only from a step-up that succeeded: one that failed or was given up comes back without. False: the tab keeps nothing, and the page stays.
export function stepUpFrom(
  tab: Storage | null,
  path: string,
  press: Pick<Trip, 'trust' | 'what' | 'add'> = {},
): boolean {
  const trip: Trip = { nonce: crypto.randomUUID(), path, at: Date.now(), ...press };
  if (!keep(tab, 'trip', JSON.stringify(trip))) return false;
  leavePage.to(stepUpUrl(`${BACK}?${PARAM}=${trip.nonce}`));
  return true;
}

export function stepUp(tab: Storage | null, path: string): void {
  if (!stepUpFrom(tab, path)) leavePage.to(stepUpUrl(path));
}

// The trip this tab is on, still to be ended by takeTrip.
export function waitingTrip(tab: Storage | null): Trip | null {
  try {
    return JSON.parse(read(tab, 'trip') ?? 'null') as Trip | null;
  } catch {
    return null;
  }
}

// Back where the person was, and the trip if its step-up succeeded. Every load uses the trip up, whatever
// comes of it.
export function takeTrip(tab: Storage | null): Trip | null {
  const query = new URLSearchParams(location.search);
  const nonce = query.get(PARAM);
  if (nonce !== null) {
    query.delete(PARAM);
    const rest = query.size > 0 ? `?${query}` : '';
    history.replaceState(history.state, '', location.pathname + rest + location.hash);
  }
  const kept = take(tab, 'trip');
  try {
    const trip = JSON.parse(kept ?? 'null') as Trip | null;
    if (trip === null) return null;
    if (location.pathname === BACK) history.replaceState(history.state, '', trip.path);
    return trip.nonce === nonce ? trip : null;
  } catch {
    return null;
  }
}
