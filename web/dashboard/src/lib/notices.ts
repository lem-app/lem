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

// Dismissing acknowledges on the CP, for every device, through the newest by seq (which tells two
// in one second apart).

import { useSyncExternalStore } from 'react';
import type { Api } from '@/api/client';
import type { MachineNotice } from '@/api/types';
import { useLem } from '@/app-context';

export const REFRESH_MS = 30_000;

export interface NoticesSnapshot {
  notices: MachineNotice[];
  more: boolean;
}

export class NoticesStore {
  private snap: NoticesSnapshot;
  private readonly listeners = new Set<() => void>();
  private readonly api: Pick<Api, 'me' | 'ackNotices'>;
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

  dismiss = async (): Promise<void> => {
    const shown = this.snap.notices;
    if (shown.length === 0) return;
    await this.ackThrough(Math.max(...shown.map((n) => n.seq)));
  };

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

export function useNotices(): NoticesSnapshot & {
  dismiss: () => Promise<void>;
  ackThrough: (seq: number) => Promise<void>;
} {
  const store = useLem().machineNotices;
  const snap = useSyncExternalStore(store.subscribe, store.getSnapshot);
  return { ...snap, dismiss: store.dismiss, ackThrough: store.ackThrough };
}
