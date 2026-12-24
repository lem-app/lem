// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { ProblemError, type Api } from '@/api/client';
import type { MeResponse } from '@/api/types';

// endsAt: when the sign-in here is over at the latest, in Unix milliseconds.
export type Trust = { trusted: true } | { trusted: false; endsAt: number };

// The control plane's word, and the only place the page takes it from. A long session names no end.
export function trustOf(session: Pick<MeResponse, 'short_session'>): Trust {
  const short = session.short_session;
  return short === undefined ? { trusted: true } : { trusted: false, endsAt: short.ends_at };
}

const ASK_KEY = 'lem.trust-ask.v1';

// This tab is on its way to a sign-in that is to end in the question. left: the session it goes from, if
// any: back in that one, the person did not sign in.
export function askOnReturn(tab: Storage | null, left = ''): void {
  try {
    tab?.setItem(ASK_KEY, left);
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

// Only in the tab that went to sign in, until it is answered.
export function toAsk(
  tab: Storage | null,
  session: Pick<MeResponse, 'session_id' | 'short_session'>,
): boolean {
  if (tab === null || trustOf(session).trusted) return false;
  try {
    const left = tab.getItem(ASK_KEY);
    return left !== null && left !== session.session_id;
  } catch {
    return false;
  }
}

const OWED_KEY = 'lem.trust-no.v1';

type Asked = Pick<MeResponse, 'session_id' | 'short_session' | 'step_up_fresh'>;

// A Not now the control plane has not been heard to take. steppedUp: whether a step-up was in force then.
interface No {
  session?: string;
  steppedUp: boolean;
}

// It is a word on the last proof of who is there, and a step-up is a new one: sent after it, the no would
// take back what the person has just signed in again for. In a short session step_up_fresh means only that.
function stands(no: No, session: Asked | null): boolean {
  if (session === null || session.session_id !== no.session) return false;
  return trustOf(session).trusted || no.steppedUp || !session.step_up_fresh;
}

export function owesNo(tab: Storage | null, session: Asked): boolean {
  try {
    const no = JSON.parse(tab?.getItem(OWED_KEY) ?? 'null') as No | null;
    return no !== null && stands(no, session);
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
  session: Asked,
  api: Pick<Api, 'me' | 'untrustBrowser'>,
  heardLate: () => void,
): Promise<void> {
  const no: No = { session: session.session_id, steppedUp: session.step_up_fresh };
  let kept = false;
  try {
    tab?.setItem(OWED_KEY, JSON.stringify(no));
    kept = tab !== null;
  } catch {
    // Sent again by this page alone.
  }
  // By a later page of this tab, where the person pressed Trust since: Back brings this one to life again.
  const dropped = () => kept && tab?.getItem(OWED_KEY) === null;
  const settled = () => api.me().then((me) => !stands(no, me));
  const send = async (): Promise<boolean> => {
    try {
      await api.untrustBrowser();
      return true;
    } catch (e) {
      if (e instanceof ProblemError && e.problem.status === 401) return settled();
      throw e;
    }
  };
  // Refused in a session that is still there: another tab's Trust came first, and changed the cookie.
  const say = async (): Promise<boolean> => {
    const heard = await send()
      .then((ok) => ok || send())
      .catch(() => false);
    if (heard) forgetNo(tab);
    return heard;
  };
  if (await say()) return;
  void (async () => {
    for (const ms of NO_RETRIES_MS) {
      await new Promise((r) => setTimeout(r, ms));
      if (dropped()) return;
      const over = await settled().catch(() => null);
      if (over === null) continue;
      if (over) return forgetNo(tab);
      if (await say()) return heardLate();
    }
  })();
}
