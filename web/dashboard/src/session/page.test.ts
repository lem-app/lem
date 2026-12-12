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
import { machine, terminal } from '@/test-layout';
import { PageSignIn, pageTeardown } from './page';
import { LOGOUT_KEY, resumeSignOut, signOut, type SignOutDeps } from './signout';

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

  /** The sign-out's deps, with the page's own teardown (as App wires it). */
  const signOutDeps = (page: PageSignIn, closed: string[]): SignOutDeps => ({
    storage: localStorage,
    logout: async () => 204,
    session: async () => ({ kind: 'session', id: 's1' }),
    broadcast: () => {},
    teardownLocal: pageTeardown(
      () => page,
      () => closed.push('workspace'),
    ),
    waitForTabs: async () => {},
    whenNoFrames: async (run) => {
      await run();
      return true;
    },
    clearOrigin: async () => true,
  });

  /** Signed out here: the socket closed (no heartbeat after), the bound API
   * sends nothing more, and the page is not told it is someone else's. */
  const signedOutHere = async (p: Awaited<ReturnType<typeof built>>, closed: string[]) => {
    expect(closed).toEqual(['workspace']);
    expect(p.page.ended).toBe(true);
    const ws = FakeWS.all[0];
    expect(ws?.readyState, '[secure] the signaling socket outlived the sign-out').toBe(3);
    const before = p.sent.length;
    await expect(p.page.api.machines()).rejects.toThrow();
    expect(p.sent, '[secure] the API sent a request after the sign-out').toHaveLength(before);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(ws?.sent, '[secure] the heartbeat outlived the sign-out').toEqual([]);
    expect(p.told()).toBe(0);
  };

  it("[secure] this tab's own sign-out ends the sign-in: signaling closed, the API sends nothing", async () => {
    localStorage.clear();
    const p = await built();
    const closed: string[] = [];
    expect(await signOut(signOutDeps(p.page, closed), 's1')).toEqual({ kind: 'done' });
    await signedOutHere(p, closed);
    localStorage.clear();
  });

  it('[secure] a resumed sign-out (the marker found on return) ends the sign-in the same way', async () => {
    localStorage.clear();
    const p = await built();
    localStorage.setItem(LOGOUT_KEY, JSON.stringify({ at: Date.now(), session: 's1', attempts: 0 }));
    const closed: string[] = [];
    expect((await resumeSignOut(signOutDeps(p.page, closed))).signedOut).toBe(true);
    await signedOutHere(p, closed);
    localStorage.clear();
  });
});

describe('PageSignIn: the Workspaces view is the tiling, whatever the deployment set (LEM_PANES retired)', () => {
  beforeEach(() => {
    FakeWS.all = [];
    vi.stubGlobal('WebSocket', FakeWS);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('a stored version 1 (a user who never had panes on) is moved to version 2 and written; the view is tiled', async () => {
    const v1 = {
      v: 1,
      tabs: [{ id: 'tab_aaaaaaaa', machine_id: machine(1), kind: 'terminal', ref: terminal(1) }],
      layout: 'single',
      panes: ['tab_aaaaaaaa', ''],
      focus: 0,
    };
    const puts: { revision: number; state: { v: number; panes: { id: string; ref: string }[] } }[] = [];
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    const cp: Fetch = async (url, init) => {
      if (url === '/v1/workspace' && init?.method === 'PUT') {
        puts.push(JSON.parse(String(init.body)) as (typeof puts)[number]);
        return json({ revision: 4 });
      }
      if (url === '/v1/workspace') return json({ user_id: 'u_1', revision: 3, state: v1 });
      return new Response(MISMATCH, { status: 403 });
    };
    const page = new PageSignIn(CFG, new HttpApi(cp), 'u_1', () => {}, null);
    expect(page.workspace.snapshot.tiles).not.toBeNull();
    page.sync.start();
    await vi.waitFor(() => expect(puts).toHaveLength(1), { timeout: 5000 });
    expect(puts[0]?.revision).toBe(3);
    expect(puts[0]?.state.v).toBe(2);
    expect(puts[0]?.state.panes.map((p) => [p.id, p.ref])).toEqual([['tab_aaaaaaaa', terminal(1)]]);
    expect(page.workspace.snapshot.tiles?.workspaces).toHaveLength(1);
    expect(page.workspace.snapshot.tabs.map((t) => t.id)).toEqual(['tab_aaaaaaaa']);
    page.end();
  });
});
