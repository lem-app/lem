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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpApi, type Fetch } from '@/api/client';
import type { DashboardConfig } from '@/lib/config';
import { PageSignIn } from './page';

/** A WebSocket the test opens and closes by hand. */
class FakeWS {
  static readonly OPEN = 1;
  static all: FakeWS[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  sent: string[] = [];
  constructor(readonly url: string) {
    FakeWS.all.push(this);
  }
  accept(): void {
    this.readyState = 1;
    this.onopen?.();
  }
  drop(code: number): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code });
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.drop(1000);
  }
}

const CFG = {
  cpOrigin: 'https://app.lem.test',
  originSuffix: 'u.lem.test',
  originPort: '',
  build: 'b',
} as unknown as DashboardConfig;

const MISMATCH = JSON.stringify({
  type: 'about:blank',
  title: 'Not this user',
  status: 403,
  code: 'user_mismatch',
});

/** The browser's session is another user's: every bound request is refused,
 * but the workspace read, which never answers (it is not under test). */
const foreignCP = (sent: string[]): Fetch => {
  return async (url) => {
    sent.push(url);
    if (url === '/v1/workspace') return new Promise<never>(() => {});
    return new Response(MISMATCH, { status: 403 });
  };
};

describe("PageSignIn: the session became another user's", () => {
  beforeEach(() => {
    FakeWS.all = [];
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeWS);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const built = async () => {
    const sent: string[] = [];
    let told = 0;
    const page = new PageSignIn(CFG, new HttpApi(foreignCP(sent)), 'u_1', () => told++, null);
    page.sync.start();
    const ready = page.signaling.ready();
    FakeWS.all[0]?.accept();
    await ready;
    return { page, sent, told: () => told };
  };

  /** Ended for good: told once; the frames, the sync and the socket (and
   * its heartbeat) stopped; nothing sent or opened again. */
  const endedForGood = async (p: Awaited<ReturnType<typeof built>>) => {
    expect(p.told(), '[secure] the page was not told').toBe(1);
    expect(p.page.ended).toBe(true);
    expect(p.page.workspace.signal.aborted, '[secure] the frames were left open').toBe(true);
    const ws = FakeWS.all[0];
    expect(ws?.readyState, '[secure] the signaling socket was left open').toBe(3);
    const before = p.sent.length;
    await expect(p.page.api.machines()).rejects.toThrow();
    await expect(p.page.signaling.ready(), '[secure] signaling opened again').rejects.toThrow();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(ws?.sent, '[secure] the heartbeat outlived the sign-in').toEqual([]);
    expect(FakeWS.all).toHaveLength(1);
    expect(p.sent).toHaveLength(before);
    p.page.end(() => {
      throw new Error('ended twice');
    });
    expect(p.told()).toBe(1);
  };

  it('[secure] a user_mismatch from any request (the inventory re-read) ends the sign-in', async () => {
    const p = await built();
    expect(FakeWS.all[0]?.url).toBe('wss://app.lem.test/v1/signaling?user=u_1');
    await expect(p.page.api.resources('m_1')).rejects.toThrow('Not this user');
    await endedForGood(p);
  });

  it('[secure] the signaling socket closed with 4003 ends the sign-in', async () => {
    const p = await built();
    FakeWS.all[0]?.drop(4003);
    await endedForGood(p);
  });

  it('ended here (unmounted, signed out): nothing is told', async () => {
    const p = await built();
    p.page.end();
    expect(p.told()).toBe(0);
    expect(FakeWS.all[0]?.readyState).toBe(3);
    expect(p.page.workspace.signal.aborted).toBe(true);
  });
});
