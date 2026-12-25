// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import type { MeResponse } from '@/api/types';
import { signInReturn } from '@/lib/own-tab';
import { stepUpFrom, type PressedFor, type Trip } from './step-up';
import { trustOf } from './trust';

const GOOD_MS = 10 * 60_000;

// The control plane trusts a browser only after a step-up, so the press goes with one.
export function pressTrust(
  tab: Storage | null,
  session: Pick<MeResponse, 'session_id'>,
  pathname: string,
  what?: PressedFor,
): boolean {
  if (session.session_id === undefined) return false;
  return stepUpFrom(tab, signInReturn(pathname), { trust: session.session_id, what });
}

// In a short session step_up_fresh means a step-up, and not the sign-in.
export function pressHolds(
  trip: Trip,
  session: Pick<MeResponse, 'session_id' | 'short_session' | 'step_up_fresh'>,
): boolean {
  const age = Date.now() - trip.at;
  return (
    trip.trust !== undefined &&
    trip.trust === session.session_id &&
    age >= 0 &&
    age < GOOD_MS &&
    !trustOf(session).trusted &&
    session.step_up_fresh
  );
}
