// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { ProblemError, type Api } from '@/api/client';
import type { MeResponse } from '@/api/types';
import { owesUntrust, untrustHeard } from '@/lock/trust';
import { forget, keep, read } from './waiting';

// When the sign-in here is over at the latest, in Unix milliseconds; null in a browser that is trusted. The
// control plane's word, and the only place the page takes it from: a long session names no end.
export function endOf(session: Pick<MeResponse, 'short_session'>): number | null {
  const short = session.short_session;
  return short === undefined ? null : short.ends_at;
}

// This tab is on its way to a sign-in that is to end in the question. left: the session it goes from, if
// any: back in that one, the person did not sign in. Not kept, it is not asked, and the session stays short.
export function askOnReturn(tab: Storage | null, left = ''): void {
  keep(tab, 'ask', left);
}

// Only in the tab that went to sign in, until it is answered.
export function toAsk(
  tab: Storage | null,
  session: Pick<MeResponse, 'session_id' | 'short_session'>,
): boolean {
  const left = read(tab, 'ask');
  return endOf(session) !== null && left !== null && left !== session.session_id;
}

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
  return endOf(session) === null || no.steppedUp || !session.step_up_fresh;
}

export function owesNo(tab: Storage | null, session: Asked): boolean {
  try {
    const no = JSON.parse(read(tab, 'no') ?? 'null') as No | null;
    return no !== null && stands(no, session);
  } catch {
    return false;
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
  // Else it is sent again by this page alone.
  const kept = keep(tab, 'no', JSON.stringify(no));
  // By a later page of this tab, where the person pressed Trust since: Back brings this one to life again.
  const dropped = () => kept && read(tab, 'no') === null;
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
    if (heard) forget(tab, 'no');
    return heard;
  };
  if (await say()) return;
  void (async () => {
    for (const ms of NO_RETRIES_MS) {
      await new Promise((r) => setTimeout(r, ms));
      if (dropped()) return;
      const over = await settled().catch(() => null);
      if (over === null) continue;
      if (over) return forget(tab, 'no');
      if (await say()) return heardLate();
    }
  })();
}

const UNTRUST_RETRIES_MS = [1_000, 4_000, 15_000, MINUTE];

// Stop trusting, once it is owed: sent until it is heard, by this page or by the next to load.
export async function sendUntrust(
  session: string,
  api: Pick<Api, 'me' | 'untrustBrowser'>,
  isOver: () => boolean,
): Promise<void> {
  // Its answer may have been lost, or the session be over.
  const settled = () =>
    api.me().then((me) => me === null || (me.session_id ?? session) !== session || endOf(me) !== null);
  const kept = owesUntrust(session);
  for (let n = 0; !isOver() && (!kept || owesUntrust(session)); n++) {
    const heard = await api
      .untrustBrowser()
      .then(() => true)
      .catch(settled)
      .catch(() => false);
    if (heard) return untrustHeard(session);
    const ms = UNTRUST_RETRIES_MS[Math.min(n, UNTRUST_RETRIES_MS.length - 1)];
    await new Promise((r) => setTimeout(r, ms));
  }
}
