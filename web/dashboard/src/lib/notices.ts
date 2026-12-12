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

/**
 * The machine notices (ADR-0007 §3.4) as one store per signed-in shell, so
 * the banner (MachineNotices) and the top bar's Security activity dot read
 * the same list: dismissing the banner clears the dot with it.
 *
 * It starts from the session's notices (GET /v1/me at boot). Dismissing
 * acknowledges, on the CP and for the user on every device, the notices
 * shown up to the newest (by seq, which tells two confirmations in one
 * second apart); a machine added or re-keyed after that shows again.
 *
 * While anything reads it, the notices are read again (GET /v1/me) when the
 * tab becomes visible or gains focus, at most every REFRESH_MS, so a
 * dismissal in another tab, or a machine added meanwhile, shows without a
 * reload. While the page is hidden, the shell's Activity reads them slowly
 * too (read; lib/hidden-poll.ts), for its notifications.
 */

import { useSyncExternalStore } from 'react';
import type { Api } from '@/api/client';
import type { MachineNotice } from '@/api/types';
import { useLem } from '@/app-context';

/** At most one refetch of the notices per this long, on focus or visibility. */
export const REFRESH_MS = 30_000;

export interface NoticesSnapshot {
  /** Undismissed notices, newest first. */
  notices: MachineNotice[];
  /** The CP gave only the newest: there were more. */
  more: boolean;
}

export class NoticesStore {
  private snap: NoticesSnapshot;
  private readonly listeners = new Set<() => void>();
  private readonly api: Pick<Api, 'me' | 'ackNotices'>;
  /** When the notices were last read; the session's were just read. */
  private last = Date.now();
  private stop: (() => void) | null = null;

  constructor(api: Pick<Api, 'me' | 'ackNotices'>, initial: NoticesSnapshot) {
    this.api = api;
    this.snap = initial;
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    if (this.stop === null) this.stop = this.listen();
    return () => {
      this.listeners.delete(fn);
      if (this.listeners.size === 0 && this.stop !== null) {
        this.stop();
        this.stop = null;
      }
    };
  };

  getSnapshot = (): NoticesSnapshot => this.snap;

  private set(next: NoticesSnapshot): void {
    this.snap = next;
    for (const fn of this.listeners) fn();
  }

  /**
   * Acknowledges every notice shown, through the newest; resolves once the
   * CP recorded it, and rejects (the notices stay) when it did not.
   */
  dismiss = async (): Promise<void> => {
    const shown = this.snap.notices;
    if (shown.length === 0) return;
    await this.ackThrough(Math.max(...shown.map((n) => n.seq)));
  };

  /**
   * Acknowledges the notices through `seq` (the Activity dialog's Got it on
   * one of them: it and every older one, as the cursor has it), by the same
   * request as dismiss; resolves once the CP recorded it.
   */
  ackThrough = async (seq: number): Promise<void> => {
    await this.api.ackNotices(seq);
    const newest = Math.max(0, ...this.snap.notices.map((n) => n.seq));
    this.set({ notices: this.snap.notices.filter((n) => n.seq > seq), more: this.snap.more && seq < newest });
  };

  private refresh = (): void => {
    if (document.visibilityState !== 'visible' || Date.now() - this.last < REFRESH_MS) return;
    this.last = Date.now();
    this.read().catch(() => {});
  };

  /** Reads the notices now (and, hidden, lib/hidden-poll.ts): 'stop' when
   * the user is signed out. Rejects when the read failed. */
  read = async (): Promise<'ok' | 'stop'> => {
    const me = await this.api.me();
    if (me === null) return 'stop';
    this.set({ notices: me.notices ?? [], more: me.notices_more === true });
    return 'ok';
  };

  private listen(): () => void {
    const refresh = this.refresh;
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', refresh);
    };
  }
}

/** The undismissed machine notices; re-renders when they change. */
export function useNotices(): NoticesSnapshot & {
  dismiss: () => Promise<void>;
  ackThrough: (seq: number) => Promise<void>;
} {
  const store = useLem().machineNotices;
  const snap = useSyncExternalStore(store.subscribe, store.getSnapshot);
  return { ...snap, dismiss: store.dismiss, ackThrough: store.ackThrough };
}
