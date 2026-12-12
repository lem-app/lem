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

// Activity while the page is hidden (ActivitySources, lib/hidden-poll.ts):
// what feeds the notifier is read slowly, so a notification is raised while
// the user is away, not only once they come back.

import { act, cleanup, fireEvent } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProblemError, type Api } from '@/api/client';
import type { MachineNotice, MeResponse, SessionInfo, SessionListResponse, ShareItem } from '@/api/types';
import { NoticesStore } from '@/lib/notices';
import { HIDDEN_JITTER_MS, HIDDEN_MAX_MS, HIDDEN_POLL_MS } from '@/lib/hidden-poll';
import { SharingStore } from '@/lib/share-store';
import { notifyKey } from '@/runtime/notify';
import { fakeApi, resetVisibility, setFocus, setVisibility } from '@/test-notify';
import { shareN } from '@/test-sharing';
import { renderSignedIn } from '@/test-utils';
import { ActivitySources } from './ActivityDialog';

/** Past one hidden read, whatever its jitter. */
const TICK = HIDDEN_POLL_MS + HIDDEN_JITTER_MS + 1;

const session = (i: number, current = false): SessionInfo => ({
  session_id: `sd_${String(i).padStart(20, '0')}`,
  signed_in_at: Date.now() - i * 60_000,
  network: `198.51.100.${i}`,
  current,
});
const change = (seq: number): MachineNotice => ({
  seq,
  kind: 'added',
  machine_id: `m_${seq}`,
  alias: `box ${seq}`,
  at: Date.now(),
});
const unauthenticated = () =>
  new ProblemError({
    type: 'about:blank',
    title: 'Unauthenticated',
    status: 401,
    code: 'unauthenticated',
  } as never);

let users = 0;

/** The shell's activity, with notifications on and the browser's stand-in
 * recording what it shows. */
function setup(
  over: { sessions?: () => Promise<SessionListResponse>; me?: () => Promise<MeResponse | null> } = {},
) {
  const userId = `u_hidden_${++users}`;
  localStorage.setItem(notifyKey(userId), 'on');
  const state = { sessions: [session(1, true)], notices: [] as MachineNotice[], shared: [] as ShareItem[] };
  const me = vi.fn(
    over.me ??
      (async () =>
        ({ user: { id: userId }, notices: state.notices, notices_more: false }) as unknown as MeResponse),
  );
  const sessions = vi.fn(over.sessions ?? (async () => ({ provider: 'GitHub', sessions: state.sessions })));
  const shares = vi.fn(async () => ({ shares: [] as ShareItem[] }));
  const shared = vi.fn(async () => ({ shares: state.shared, invitations_total: state.shared.length }));
  const api: Partial<Api> = {
    machines: async () => ({ machines: [] }),
    me,
    sessions,
    shares,
    shared,
    ackNotices: async () => {},
  };
  const sharing = new SharingStore(api as Api, { on: true });
  const stops = [sharing.poll('owned'), sharing.poll('shared')];
  const machineNotices = new NoticesStore(api as Api, { notices: [], more: false });
  const r = renderSignedIn(<ActivitySources />, {
    api,
    sharing,
    lem: {
      machineNotices,
      session: { user: { id: userId, issuer: 'https://id.example', name: 'Ada' }, notices: [] },
    } as never,
  });
  const calls = () => ({
    me: me.mock.calls.length,
    sessions: sessions.mock.calls.length,
    shares: shares.mock.calls.length,
    shared: shared.mock.calls.length,
  });
  return {
    ...r,
    state,
    me,
    sessions,
    calls,
    close: () => {
      for (const s of stops) s();
      sharing.close();
    },
  };
}

const flush = () => act(async () => {});
const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
const hide = () =>
  act(async () => {
    setVisibility('hidden');
    setFocus(false);
    fireEvent(document, new Event('visibilitychange'));
  });
const show = () =>
  act(async () => {
    setVisibility('visible');
    setFocus(true);
    fireEvent(document, new Event('visibilitychange'));
  });

let shown: string[];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  localStorage.clear();
  shown = [];
  Object.assign(window, { Notification: fakeApi('granted', shown) });
  setVisibility('visible');
  setFocus(true);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  resetVisibility();
});

describe('hidden, what feeds the notifier is still read', () => {
  it('a sign-in made while the page is hidden is notified without the page shown', async () => {
    const s = setup();
    await flush();
    await hide();
    s.state.sessions = [session(1, true), session(2)];
    await advance(TICK);
    expect(shown).toEqual(['Lem|New sign-in to your account']);
    s.close();
  });

  it('a machine approved while the page is hidden is notified', async () => {
    const s = setup();
    await flush();
    await hide();
    s.state.notices = [change(7)];
    await advance(TICK);
    expect(shown).toEqual(['Lem|A machine was approved on your account']);
    s.close();
  });

  it('an invitation arriving while the page is hidden is notified', async () => {
    const s = setup();
    await flush();
    await hide();
    s.state.shared = [shareN(1, { state: 'invited', created_at: Date.now() })];
    await advance(TICK);
    expect(shown).toEqual(['Lem|You have a new invitation']);
    s.close();
  });
});

describe('how often, and when not', () => {
  it('one round a minute or more, every source in it, none before HIDDEN_POLL_MS', async () => {
    const s = setup();
    await flush();
    const start = s.calls();
    await hide();
    await advance(HIDDEN_POLL_MS - 1);
    expect(s.calls()).toEqual(start);
    await advance(HIDDEN_JITTER_MS + 1);
    expect(s.calls()).toEqual({
      me: start.me + 1,
      sessions: start.sessions + 1,
      shares: start.shares + 1,
      shared: start.shared + 1,
    });
    // An hour hidden: at most one round a minute.
    await advance(60 * 60_000);
    const hour = s.calls().me - start.me;
    expect(hour).toBeGreaterThanOrEqual(55);
    expect(hour).toBeLessThanOrEqual(61);
    s.close();
  });

  it('while the page is visible, nothing more than before: the share polls only', async () => {
    const s = setup();
    await flush();
    const start = s.calls();
    await advance(10 * 60_000);
    const now = s.calls();
    expect(now.me).toBe(start.me);
    expect(now.sessions).toBe(start.sessions);
    s.close();
  });

  it('shown again: the slow reads stop, and the shown page reads as it did', async () => {
    const s = setup();
    await flush();
    await hide();
    await advance(TICK);
    await show();
    const after = s.calls();
    await advance(10 * 60_000);
    expect(s.calls().me).toBe(after.me);
    expect(s.calls().sessions).toBe(after.sessions);
    s.close();
  });

  it('a failure backs off, doubling, and a success resets it', async () => {
    let fail = true;
    const s = setup({
      sessions: async () => {
        if (fail) throw new Error('offline');
        return { provider: 'GitHub', sessions: [session(1, true)] };
      },
    });
    await flush();
    await hide();
    await advance(TICK);
    const first = s.sessions.mock.calls.length;
    // Next wait: two minutes, not one.
    await advance(TICK);
    expect(s.sessions.mock.calls.length).toBe(first);
    await advance(HIDDEN_POLL_MS + HIDDEN_JITTER_MS);
    expect(s.sessions.mock.calls.length).toBe(first + 1);
    fail = false;
    // Then four minutes; after a success, one again.
    await advance(4 * HIDDEN_POLL_MS + HIDDEN_JITTER_MS);
    expect(s.sessions.mock.calls.length).toBe(first + 2);
    await advance(TICK);
    expect(s.sessions.mock.calls.length).toBe(first + 3);
    s.close();
  });

  it('the next round is set only when one ends: a late or slow round never stacks', async () => {
    const pending: { answer: (() => void) | null } = { answer: null };
    const reply = (): void => pending.answer?.();
    const s = setup({
      sessions: () =>
        new Promise((resolve) => {
          pending.answer = () => resolve({ provider: 'GitHub', sessions: [session(1, true)] });
        }),
    });
    await flush();
    reply();
    await flush();
    await hide();
    const start = s.calls();
    await advance(TICK);
    // A round waiting on its answer: no other round meanwhile.
    expect(s.calls().me).toBe(start.me + 1);
    await advance(10 * TICK);
    expect(s.calls().me).toBe(start.me + 1);
    expect(s.sessions.mock.calls.length).toBe(start.sessions + 1);
    reply();
    await flush();
    await advance(TICK);
    expect(s.calls().me).toBe(start.me + 2);
    s.close();
  });

  it('signed out (the shell gone): no more reads', async () => {
    const s = setup();
    await flush();
    await hide();
    s.unmount();
    s.close();
    const after = s.calls();
    await advance(10 * TICK);
    expect(s.calls()).toEqual(after);
  });
});

describe('[secure] a signed-out or disabled user', () => {
  it('[secure] the first 401 while hidden stops every read until the page is shown', async () => {
    let out = false;
    const s = setup({
      sessions: async () => {
        if (out) throw unauthenticated();
        return { provider: 'GitHub', sessions: [session(1, true)] };
      },
    });
    await flush();
    await hide();
    out = true;
    const before = s.calls();
    await advance(TICK);
    const after = s.calls();
    expect(after.sessions, '[secure] the 401 read').toBe(before.sessions + 1);
    // Not the reads after it in that round, and none in the next hour.
    expect(after.shares, '[secure] a read after the 401').toBe(before.shares);
    await advance(60 * 60_000);
    expect(s.calls(), '[secure] reads after a 401 while hidden').toEqual(after);
    // Shown again: the page's own reads, as before.
    out = false;
    await show();
    await hide();
    await advance(TICK);
    expect(s.calls().sessions).toBeGreaterThan(after.sessions);
    s.close();
  });

  it('[secure] GET /v1/me finding the user signed out stops every read while hidden', async () => {
    let out = false;
    const s = setup({
      me: async () => (out ? null : ({ notices: [], notices_more: false } as unknown as MeResponse)),
    });
    await flush();
    await hide();
    out = true;
    const before = s.calls();
    await advance(TICK);
    const after = s.calls();
    expect(after.me).toBe(before.me + 1);
    expect(after.sessions, '[secure] a read after signed out').toBe(before.sessions);
    await advance(60 * 60_000);
    expect(s.calls(), '[secure] reads after signed out while hidden').toEqual(after);
    s.close();
  });

  it('[secure] a 403 stops them too', async () => {
    const s = setup();
    await flush();
    await hide();
    s.me.mockImplementation(async () => {
      throw new ProblemError({
        type: 'about:blank',
        title: 'Forbidden',
        status: 403,
        code: 'forbidden',
      } as never);
    });
    await advance(TICK);
    const after = s.calls();
    await advance(60 * 60_000);
    expect(s.calls(), '[secure] reads after a 403 while hidden').toEqual(after);
    s.close();
  });

  it('[secure] hidden for HIDDEN_MAX_MS: no more reads of any source until shown (the idle clock)', async () => {
    const s = setup();
    await flush();
    await hide();
    await advance(HIDDEN_MAX_MS + TICK);
    const after = s.calls();
    await advance(6 * 60 * 60_000);
    expect(s.calls(), '[secure] reads after a day hidden').toEqual(after);
    // Shown and hidden again: the count starts over.
    await show();
    await hide();
    const again = s.calls();
    await advance(TICK);
    expect(s.calls().me).toBe(again.me + 1);
    s.close();
  });

  it('nothing new is kept: the reads write no storage of their own', async () => {
    const s = setup();
    await flush();
    const keys = () => Object.keys(localStorage).sort();
    const before = keys();
    await hide();
    await advance(5 * TICK);
    expect(keys()).toEqual(before);
    s.close();
  });
});
