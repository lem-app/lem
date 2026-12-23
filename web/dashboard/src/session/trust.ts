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

const NO_RETRIES_MS = [1_000, 4_000, 15_000, 60_000];

// Not now. The server hears it at once if it can: until then it would still take a yes. One that does
// not get through holds nobody up, and is sent again for as long as the page is there.
export async function sayNo(untrust: () => Promise<void>): Promise<void> {
  const send = (): Promise<boolean> =>
    untrust().then(
      () => true,
      (e: unknown) => e instanceof ProblemError,
    );
  if (await send()) return;
  void (async () => {
    for (const ms of NO_RETRIES_MS) {
      await new Promise((r) => setTimeout(r, ms));
      if (await send()) return;
    }
  })();
}
