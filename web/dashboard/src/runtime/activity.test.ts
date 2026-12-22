// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MachineNotice, SessionInfo } from '@/api/types';
import type { SharingSnapshot } from '@/lib/share-store';
import { fakeApi, fakeClock, hide, resetVisibility, setFocus, setVisibility } from '@/test-notify';
import { shareN } from '@/test-sharing';
import {
  ActivityStore,
  activityFor,
  memoryRecord,
  SHARING_WINDOW_MS,
  SIGNIN_TITLE,
  type ActivityItem,
} from './activity';
import { attentionCount } from './attention-count';
import { notifierFor, NOTIFY_RATE, notifyKey } from './notify';
import { SignalStore } from './terminal-signals';

const T0 = 1_800_000_000_000;
const ABOUT = { tabId: 't1', label: 'build', machine: 'alpha' };

const notice = (seq: number, over: Partial<MachineNotice> = {}): MachineNotice => ({
  seq,
  kind: 'added',
  machine_id: `m_${seq}`,
  alias: `box ${seq}`,
  at: T0 - seq * 1000,
  ...over,
});

function sharing(over: Partial<SharingSnapshot> = {}): SharingSnapshot {
  return {
    state: 'on',
    apps: false,
    owned: { state: 'ok', value: [] },
    shared: { state: 'ok', value: [] },
    sharedMore: 0,
    seenAt: 0,
    ownedFailed: false,
    ...over,
  };
}

const ids = (items: readonly ActivityItem[]) => items.map((i) => i.id);

function store() {
  const clock = { t: T0 };
  const a = new ActivityStore(() => clock.t);
  return { a, clock };
}

beforeEach(() => {
  localStorage.clear();
  setVisibility('visible');
  setFocus(true);
});
afterEach(resetVisibility);

describe('ActivityStore', () => {
  it('terminals: needs input or failed wait on the user; done and bell are recent; looking resolves and sees', () => {
    const { a, clock } = store();
    clock.t += 1000;
    a.terminal(ABOUT, 'blocked');
    clock.t += 1000;
    a.terminal({ ...ABOUT, tabId: 't2', label: 'tests' }, 'error');
    clock.t += 1000;
    a.terminal({ ...ABOUT, tabId: 't3', label: 'docs' }, 'bell');
    let s = a.snapshot();
    expect(s.needsYou.map((i) => [i.id, i.kind, i.title, i.detail])).toEqual([
      ['term-need:t2', 'failed', 'tests on alpha', 'Failed'],
      ['term-need:t1', 'needs-you', 'build on alpha', 'Needs you'],
    ]);
    expect(s.recent.map((i) => [i.id, i.kind, i.unseen])).toEqual([['term-bell:t3', 'bell', true]]);
    expect(s.unseenCount).toBe(3);
    a.attended('t1');
    a.attended('t3');
    s = a.snapshot();
    expect(ids(s.needsYou)).toEqual(['term-need:t2']);
    expect(s.recent.map((i) => i.unseen)).toEqual([false]);
    expect(s.unseenCount).toBe(1);
    // Done means the program moved on: nothing waits any more.
    clock.t += 1000;
    a.terminal({ ...ABOUT, tabId: 't2', label: 'tests' }, 'done');
    s = a.snapshot();
    expect(s.needsYou).toEqual([]);
    expect(ids(s.recent)).toEqual(['term-done:t2', 'term-bell:t3']);
  });

  it('opening the dialog sees every recent item, never what needs the user', () => {
    const { a, clock } = store();
    clock.t += 1000;
    a.terminal(ABOUT, 'blocked');
    a.terminal({ ...ABOUT, tabId: 't2' }, 'done');
    a.setNotices([notice(5, { at: clock.t })]);
    expect(a.snapshot().unseenCount).toBe(3);
    clock.t += 1000;
    a.opened();
    const s = a.snapshot();
    expect(s.recent.every((i) => !i.unseen)).toBe(true);
    expect(s.needsYou).toHaveLength(2);
    expect(s.unseenCount).toBe(2);
  });

  it('sharing: invitations and acceptances wait on the user; access given, joined and ended are recent', () => {
    const { a } = store();
    const recent = T0 - 60_000;
    a.setSharing(
      sharing({
        shared: {
          state: 'ok',
          value: [
            shareN(1, { state: 'invited', owner_name: 'Bob', created_at: recent }),
            shareN(2, { state: 'active', not_after: recent + 7 * 86400_000 }),
            shareN(3, { state: 'revoked', ended_at: recent }),
            shareN(4, { state: 'ended', ended_at: T0 - SHARING_WINDOW_MS - 1 }),
            shareN(5, { state: 'left', ended_at: recent }),
          ],
        },
        sharedMore: 2,
        owned: {
          state: 'ok',
          value: [
            shareN(6, { state: 'accepted', grantee_name: 'Cy', grantee_id: 'u_c', created_at: recent - 1 }),
            shareN(7, {
              state: 'active',
              joined_notice: true,
              grantee_name: 'Di',
              grantee_id: 'u_d',
              not_after: recent + 7 * 86400_000,
            }),
          ],
        },
      }),
    );
    const s = a.snapshot();
    expect(s.needsYou.map((i) => i.kind)).toEqual(['invited', 'accepted', 'invited-more']);
    expect(s.needsYou[0]?.title).toBe(`Bob invited you to build`);
    expect(s.recent.map((i) => i.kind).sort()).toEqual(['ended', 'given', 'joined']);
    // Too old, or the user's own act: not listed.
    for (const n of [4, 5]) expect(JSON.stringify(s)).not.toContain(shareN(n).id);
    // The page loaded after them: seen.
    expect(s.recent.every((i) => !i.unseen)).toBe(true);
    expect(s.unseenCount).toBe(3);
  });

  it("an invitation without the machine's name says whose it is", () => {
    const { a } = store();
    const invited = (n: number, owner_name: string) =>
      shareN(n, { state: 'invited', owner_name, machine_alias: undefined, created_at: T0 - n });
    const value = [invited(1, 'James'), invited(2, 'Unnamed account')];
    a.setSharing(sharing({ shared: { state: 'ok', value } }));
    expect(a.snapshot().needsYou.map((i) => i.detail)).toEqual(["James's machine", "The owner's machine"]);
  });

  it("access given after the Shared with me count's seenAt (and this page's load) is new", () => {
    const { a, clock } = store();
    clock.t += 60_000;
    const given = T0 + 1000;
    a.setSharing(
      sharing({
        seenAt: T0 - 1,
        shared: { state: 'ok', value: [shareN(2, { state: 'active', not_after: given + 7 * 86400_000 })] },
      }),
    );
    expect(a.snapshot().recent.map((i) => i.unseen)).toEqual([true]);
    a.setSharing(
      sharing({
        seenAt: given + 1,
        shared: { state: 'ok', value: [shareN(2, { state: 'active', not_after: given + 7 * 86400_000 })] },
      }),
    );
    expect(a.snapshot().recent.map((i) => i.unseen)).toEqual([false]);
  });

  it('security: each undismissed notice waits on the user until acknowledged; the first answer only primes', () => {
    const { a } = store();
    const got: ActivityItem[] = [];
    a.onNew((i) => got.push(i));
    a.setNotices([notice(2), notice(1, { kind: 'rekeyed' })]);
    expect(a.snapshot().needsYou.map((i) => [i.id, i.kind])).toEqual([
      ['machine:1', 'machine-rekeyed'],
      ['machine:2', 'machine-added'],
    ]);
    expect(got).toEqual([]);
    a.setNotices([notice(3), notice(2), notice(1, { kind: 'rekeyed' })]);
    expect(ids(got)).toEqual(['machine:3']);
    a.setNotices([]);
    expect(a.snapshot()).toMatchObject({ needsYou: [], unseenCount: 0 });
  });

  it('a new invitation after the first answer is new; one there at the load is not', () => {
    const { a } = store();
    const got: string[] = [];
    a.onNew((i) => got.push(i.id));
    a.setSharing(sharing({ shared: { state: 'ok', value: [shareN(1)] } }));
    a.setSharing(sharing({ shared: { state: 'ok', value: [shareN(1), shareN(2)] } }));
    expect(got).toEqual([`share-invited:${shareN(2).id}`]);
  });

  it('a shared terminal never makes an item; its own does, resolved when looked at or reset', () => {
    const a = activityFor('u-act');
    const h = hide();
    const guest = new SignalStore(fakeClock());
    guest.meta = { userId: 'u-act', tabId: 'g1', label: 'their shell', machine: 'their box', guest: true };
    guest.take({ v: 1, t: 'bell' });
    guest.take({ v: 1, t: 'status', s: 'blocked' });
    expect(guest.snapshot.attention).toBe(true);
    expect(a.snapshot()).toMatchObject({ needsYou: [], recent: [] });
    const own = new SignalStore(fakeClock());
    own.meta = { userId: 'u-act', tabId: 'o1', label: 'shell', machine: 'laptop', guest: false };
    own.take({ v: 1, t: 'status', s: 'blocked' });
    expect(ids(a.snapshot().needsYou)).toEqual(['term-need:o1']);
    h.restore();
    own.setShown(true);
    expect(a.snapshot().needsYou).toEqual([]);
    own.setShown(false);
    const h2 = hide();
    own.take({ v: 1, t: 'status', s: 'error' });
    expect(ids(a.snapshot().needsYou)).toEqual(['term-need:o1']);
    own.reset();
    expect(a.snapshot().needsYou).toEqual([]);
    h2.restore();
  });
});

describe('a question answered elsewhere', () => {
  it('no longer waits on the user, is not counted, and is never said late', () => {
    const shown: string[] = [];
    const timers: (() => void)[] = [];
    let now = 0;
    Object.assign(notifierFor('u-ans'), {
      api: fakeApi('granted', shown),
      now: () => now,
      later: (fn: () => void) => timers.push(fn),
    });
    localStorage.setItem(notifyKey('u-ans'), 'on');
    const a = activityFor('u-ans');
    const h = hide();
    const s = new SignalStore(fakeClock());
    s.meta = { userId: 'u-ans', tabId: 'q1', label: 'api', machine: 'box', guest: false };
    s.take({ v: 1, t: 'status', s: 'blocked' });
    expect(shown).toEqual(['Lem|api on box: Needs you']);
    expect(a.snapshot().needsYou.length).toBe(1);
    s.take({ v: 1, t: 'status', s: 'working' });
    expect(a.snapshot().needsYou).toEqual([]);
    expect(attentionCount(a.snapshot())).toBe(0);
    // Asked again within the rate, and answered again before it allows.
    now = 10_000;
    s.take({ v: 1, t: 'status', s: 'blocked' });
    expect(timers.length).toBe(1);
    s.take({ v: 1, t: 'status', s: 'working' });
    now = NOTIFY_RATE.perTab;
    timers[0]?.();
    h.restore();
    expect(shown.length).toBe(1);
    expect(attentionCount(a.snapshot())).toBe(0);
  });

  it('a failure still waits on the user when its program goes on', () => {
    const a = activityFor('u-err');
    const h = hide();
    const s = new SignalStore(fakeClock());
    s.meta = { userId: 'u-err', tabId: 'e1', label: 'api', machine: 'box', guest: false };
    s.take({ v: 1, t: 'status', s: 'error' });
    s.take({ v: 1, t: 'status', s: 'working' });
    h.restore();
    expect(a.snapshot().needsYou.map((i) => i.kind)).toEqual(['failed']);
  });
});

describe('sign-ins and the dot', () => {
  const sd = (id: string, current = false): SessionInfo => ({
    session_id: `sd_${id}`,
    signed_in_at: T0 - 60_000,
    network: '203.0.113.0/24',
    current,
  });

  it("a sign-in this browser has not listed raises the dot (and is new to the notifier); this browser's own, or one listed before, does not", () => {
    const record = memoryRecord();
    const a = new ActivityStore(() => T0, record);
    const news: ActivityItem[] = [];
    a.onNew((i) => news.push(i));
    // The first list in this browser only records what is there.
    a.setSessions([sd('ME', true), sd('OLD')]);
    expect(a.snapshot().unseenCount).toBe(0);
    // In fixed words: the network is never shown.
    a.setSessions([sd('ME', true), sd('OLD'), sd('NEW')]);
    expect(a.snapshot().unseenCount).toBe(1);
    expect(a.snapshot().signIns.map((i) => [i.id, i.title])).toEqual([['signin:sd_NEW', SIGNIN_TITLE]]);
    expect(JSON.stringify(a.snapshot().signIns)).not.toMatch(/203\.0\.113/);
    expect(news.map((i) => i.kind)).toEqual(['signed-in']);
    // Listed again: still new, but told only once.
    a.setSessions([sd('ME', true), sd('OLD'), sd('NEW')]);
    expect(a.snapshot().unseenCount).toBe(1);
    expect(news).toHaveLength(1);
    // A later page in this browser shares the record: still new.
    const b = new ActivityStore(() => T0, record);
    b.setSessions([sd('ME', true), sd('OLD'), sd('NEW')]);
    expect(b.snapshot().unseenCount).toBe(1);
    // Opening the dialog records it: no dot, here or in the next page.
    a.opened();
    expect(a.snapshot().unseenCount).toBe(0);
    const c = new ActivityStore(() => T0, record);
    c.setSessions([sd('ME', true), sd('OLD'), sd('NEW')]);
    expect(c.snapshot().unseenCount).toBe(0);
    // A new session of this browser's own (a sign-in here) never does.
    c.setSessions([sd('ME2', true), sd('OLD'), sd('NEW')]);
    expect(c.snapshot().unseenCount).toBe(0);
  });
});
