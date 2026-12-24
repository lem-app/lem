// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { ProblemError } from '@/api/client';
import type { MeResponse } from '@/api/types';

// endsAt: when the sign-in here is over at the latest, in Unix milliseconds.
export type Trust = { trusted: true } | { trusted: false; endsAt: number };

// The control plane's word, and the only place the page takes it from. A long session names no end.
export function trustOf(session: Pick<MeResponse, 'short_session'>): Trust {
  const short = session.short_session;
  return short === undefined ? { trusted: true } : { trusted: false, endsAt: short.ends_at };
}

const ASK_KEY = 'lem.trust-ask.v1';

// This tab is on its way to a sign-in that is to end in the question.
export function askOnReturn(tab: Storage | null): void {
  try {
    tab?.setItem(ASK_KEY, '1');
  } catch {
    // Not asked then, and the session stays short.
  }
}

export function forgetAsk(tab: Storage | null): void {
  try {
    tab?.removeItem(ASK_KEY);
  } catch {
    // Nothing kept.
  }
}

// Only in the tab that went to sign in for it: a sign-in to confirm something else opens the chance too.
export function toAsk(
  tab: Storage | null,
  session: Pick<MeResponse, 'short_session' | 'can_trust'>,
): boolean {
  if (trustOf(session).trusted || session.can_trust !== true) return false;
  try {
    return tab?.getItem(ASK_KEY) === '1';
  } catch {
    return false;
  }
}

const OWED_KEY = 'lem.trust-no.v1';

// This tab said Not now to this session, and the control plane has not been heard to take it.
export function owesNo(tab: Storage | null, session: Pick<MeResponse, 'session_id'>): boolean {
  try {
    return session.session_id !== undefined && tab?.getItem(OWED_KEY) === session.session_id;
  } catch {
    return false;
  }
}

export function forgetNo(tab: Storage | null): void {
  try {
    tab?.removeItem(OWED_KEY);
  } catch {
    // Nothing kept.
  }
}

const MINUTE = 60_000;
// Past the ten minutes in which a yes is taken.
const NO_RETRIES_MS = [1_000, 4_000, 15_000, ...Array.from({ length: 10 }, () => MINUTE)];

// Not now. The server hears it at once if it can: until then it would still take a yes. One that does
// not get through holds nobody up: it is sent again while the page is there, and as the tab loads again.
export async function sayNo(
  tab: Storage | null,
  session: Pick<MeResponse, 'session_id'>,
  untrust: () => Promise<void>,
): Promise<void> {
  try {
    tab?.setItem(OWED_KEY, session.session_id ?? '');
  } catch {
    // Sent again by this page alone.
  }
  const kept = owesNo(tab, session);
  const send = async (): Promise<boolean> => {
    try {
      await untrust();
    } catch (e) {
      if (!(e instanceof ProblemError && e.problem.status === 401)) return false;
    }
    forgetNo(tab);
    return true;
  };
  if (await send()) return;
  void (async () => {
    for (const ms of NO_RETRIES_MS) {
      await new Promise((r) => setTimeout(r, ms));
      // Signed out meanwhile: the cookie may be a newer sign-in's.
      if (kept && !owesNo(tab, session)) return;
      if (await send()) return;
    }
  })();
}
