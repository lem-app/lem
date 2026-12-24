// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { stepUpUrl } from '@/api/client';
import type { MeResponse } from '@/api/types';
import { signInReturn } from '@/lib/own-tab';
import { leavePage } from '@/lib/sharing';
import { trustOf } from './trust';

const KEY = 'lem.trust-press.v1';
const PARAM = 'trust';
// The control plane goes back to no address with a query on Home, nor to one with a % in it.
const BACK = '/settings';
const GOOD_MS = 10 * 60_000;

// What the person was about to do, which goes on once the browser is trusted.
export type PressedFor = 'lock-on' | 'add-passkey';

export interface Press {
  session: string;
  nonce: string;
  // Where the person was.
  path: string;
  at: number;
  what?: PressedFor;
}

// The control plane trusts a browser only after a step-up, so the press waits in this tab for one. The
// step-up comes back to an address only this press knows, and one that was given up never does.
export function pressTrust(
  tab: Storage | null,
  session: Pick<MeResponse, 'session_id'>,
  pathname: string,
  what?: PressedFor,
): boolean {
  if (tab === null || session.session_id === undefined) return false;
  const press: Press = {
    session: session.session_id,
    nonce: crypto.randomUUID(),
    path: signInReturn(pathname),
    at: Date.now(),
    what,
  };
  try {
    tab.setItem(KEY, JSON.stringify(press));
  } catch {
    return false;
  }
  leavePage.to(stepUpUrl(`${BACK}?${PARAM}=${press.nonce}`));
  return true;
}

export function forgetPress(tab: Storage | null): void {
  try {
    tab?.removeItem(KEY);
  } catch {
    // Nothing kept.
  }
}

// Every load uses it up, whatever comes of it.
export function takePress(tab: Storage | null): Press | null {
  const query = new URLSearchParams(location.search);
  const nonce = query.get(PARAM);
  if (nonce !== null) {
    query.delete(PARAM);
    const rest = query.size > 0 ? `?${query}` : '';
    history.replaceState(history.state, '', location.pathname + rest + location.hash);
  }
  try {
    const press = JSON.parse(tab?.getItem(KEY) ?? 'null') as Press | null;
    forgetPress(tab);
    if (press === null || press.nonce !== nonce) return null;
    history.replaceState(history.state, '', press.path);
    const age = Date.now() - press.at;
    return age >= 0 && age < GOOD_MS ? press : null;
  } catch {
    forgetPress(tab);
    return null;
  }
}

// In a short session step_up_fresh means a step-up, and not the sign-in.
export function pressHolds(
  press: Press,
  session: Pick<MeResponse, 'session_id' | 'short_session' | 'step_up_fresh'>,
): boolean {
  return press.session === session.session_id && !trustOf(session).trusted && session.step_up_fresh;
}
