// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppItem, InventoryItem, MachineSummary, ShareItem, TerminalItem } from '@/api/types';
import type { Loaded } from '@/app-context';
import type { DashboardConfig } from '@/lib/config';
import { L, apane, app, machine, pid, row, shareId, terminal, tpane, wid } from '@/test-layout';
import { CAPS, IDLE_MS, SPARED_MS } from './caps';
import type { ConnectionDeps } from './connection';
import type { Layout, PaneDoc } from './layout/model';
import { RECONNECT_LIMIT, RECONNECT_WINDOW_MS, resourceKey } from './reconnect';
import { BACK_MS, NARROW_MS, TICK_MS, Workspaces, isSuspended, type InventoryState } from './workspace';

interface Fake {
  readonly d: ConnectionDeps;
  closed: boolean;
}
const { conns } = vi.hoisted(() => ({ conns: [] as Fake[] }));
vi.mock('./connection', () => ({
  ResourceConnection: class {
    readonly d: ConnectionDeps;
    closed = false;
    snapshot: { status: string; transport: string };
    constructor(d: ConnectionDeps) {
      this.d = d;
      this.snapshot = { status: 'open', transport: d.transport ?? 'auto' };
      conns.push(this);
    }
    subscribe = () => () => {};
    close = () => {
      this.closed = true;
    };
  },
}));
vi.mock('@lem/runtime/lem-label.js', () => ({
  resourceOrigin: async () => 'https://rexample.u.lem.test',
  originCore: async () => 'example',
}));

const CFG = { cpOrigin: 'https://app.lem.test', originSuffix: 'u.lem.test', originPort: '', build: 'b' };
const MIN = 60_000;
const T0 = 1_800_000_000_000;

const BOX: MachineSummary = {
  machine_id: machine(1),
  alias: 'box',
  status: 'active',
  online: true,
  key_version: 1,
};
const term = (n: number): TerminalItem => ({
  ref: { kind: 'terminal', id: terminal(n) },
  label: `t${n}`,
  created_at: 0,
  updated_at: 0,
  state: 'running',
  attached: 0,
});
const ownApp = (n: number): AppItem => ({
  ref: { kind: 'app', id: app(n) },
  label: `a${n}`,
  created_at: 0,
  updated_at: 0,
  upstream: { kind: 'loopback', port: 3000, family: 'v4' },
  published: true,
  reachability: 'reachable',
});
const inventory = (items: InventoryItem[]): InventoryState => ({
  machines: { state: 'ok', value: [BOX] },
  resources: {
    [machine(1)]: {
      state: 'ok',
      value: { machine_id: machine(1), state_id: 's', seq: 1, resources: items, unknown: [] },
    },
  },
  machinesRead: Number.MAX_SAFE_INTEGER,
  read: { [machine(1)]: Number.MAX_SAFE_INTEGER },
});
const share = (n: number, over: Partial<ShareItem> = {}): ShareItem => ({
  id: shareId(n),
  machine_id: machine(1),
  machine_alias: 'nas',
  resource: app(n),
  resource_label: `shared${n}`,
  upstream: { port: 3000, family: 'v4' },
  role: 'app.user',
  state: 'active',
  lifetime: 3600,
  created_at: 0,
  invite_expires_at: 0,
  owner_id: 'u_2',
  owner_name: 'Owner',
  owner_provider: 'github',
  ...over,
});
const listed = (...s: ShareItem[]): Loaded<ShareItem[]> => ({ state: 'ok', value: s });

const flush = async () => {
  for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(1);
};
const pass = async (ms: number) => {
  await vi.advanceTimersByTimeAsync(ms);
};
// The clock jumps with no timer run in between: a tab the browser held, a computer asleep.
const jump = (ms: number) => vi.setSystemTime(Date.now() + ms);

// The pane ids whose connection is up, in the order the connections were made.
const live = () => conns.filter((c) => !c.closed).map((c) => c.d.resource.ref.id);
const connOf = (ref: string) => {
  const c = conns.findLast((x) => x.d.resource.ref.id === ref && !x.closed);
  if (c === undefined) throw new Error(`no live connection to ${ref}`);
  return c;
};
const tabOf = (ws: Workspaces, n: number) => {
  const t = ws.snapshot.tabs.find((x) => x.id === pid(n));
  if (t === undefined) throw new Error(`no tab ${n}`);
  return t;
};
const hidden = (on: boolean) => {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: on ? 'hidden' : 'visible',
  });
  document.dispatchEvent(new Event('visibilitychange'));
};

// Terminals 1..n, `per` to a workspace, on a page that is shown but has shown none of them yet
// but the first workspace's.
async function page(n: number, per: number, extra: { panes?: PaneDoc[]; shares?: ShareItem[] } = {}) {
  const ws = new Workspaces(CFG as unknown as DashboardConfig, {} as never, {} as never, 'u_1', null, {
    panes: true,
    afterCrash: false,
  });
  const ids = Array.from({ length: n }, (_, i) => i + 1);
  const groups: number[][] = [];
  for (let i = 0; i < ids.length; i += per) groups.push(ids.slice(i, i + per));
  const more = extra.panes ?? [];
  const layout: Layout = {
    workspaces: [
      ...groups.map((g, i) => ({ id: wid(i), root: row(...g.map((x) => L(x))) })),
      ...more.map((p, i) => ({ id: wid(groups.length + i), root: row(L(Number(p.id.slice(5)))) })),
    ],
    panes: [...ids.map((i) => tpane(i)), ...more],
  };
  ws.adoptLayout(layout);
  ws.reconcile(
    inventory([
      ...ids.map(term),
      ...more.filter((p) => p.share_id === undefined).map((p) => ownApp(Number(p.id.slice(5)))),
    ]),
  );
  ws.reconcileShares(listed(...(extra.shares ?? [])));
  ws.setShown(true);
  await flush();
  return { ws, groups, extraAt: (i: number) => wid(groups.length + i) };
}

// Each workspace shown in turn, a second apart: every pane live, the first shown longest ago.
async function showAll(ws: Workspaces, count: number) {
  for (let i = 0; i < count; i++) {
    ws.switchTo(wid(i));
    await flush();
    await pass(1_000);
  }
}

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
  localStorage.clear();
  conns.length = 0;
  hidden(false);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('the live cap on a wide screen', () => {
  it('20 panes shown in the last 10 minutes are all live', async () => {
    const { ws } = await page(20, 4);
    await showAll(ws, 5);
    expect(live()).toHaveLength(20);
    expect(ws.snapshot.tabs.some(isSuspended)).toBe(false);
  });

  it('a 21st pane suspends the one shown longest ago: connection closed, frame gone, the rest untouched', async () => {
    const { ws } = await page(21, 3);
    await showAll(ws, 7);
    expect(live()).toHaveLength(CAPS.wide.hard);
    const t = tabOf(ws, 1);
    expect(t).toMatchObject({ idle: 'ready', suspended: 'cap', conn: null, host: null });
    expect(isSuspended(t)).toBe(true);
    expect(conns).toHaveLength(21);
    expect(conns.filter((c) => c.closed).map((c) => c.d.resource.ref.id)).toEqual([terminal(1)]);
  });

  it('only showing a pane resumes it: room under the cap resumes nothing', async () => {
    const { ws } = await page(21, 3);
    await showAll(ws, 7);
    ws.close(pid(21));
    ws.close(pid(20));
    await pass(5 * MIN);
    expect(live()).toHaveLength(18);
    expect(conns).toHaveLength(21);
    expect(tabOf(ws, 1).suspended).toBe('cap');
    ws.switchTo(wid(0));
    await flush();
    // As a first connection: a new one, through the start queue, with no click.
    expect(conns).toHaveLength(22);
    expect(connOf(terminal(1)).d.queue).toBeDefined();
    expect(tabOf(ws, 1)).toMatchObject({ idle: null });
    expect(tabOf(ws, 1).suspended).toBeUndefined();
  });

  it('going back and forth between panes closes and reconnects nothing', async () => {
    const { ws } = await page(20, 4);
    await showAll(ws, 5);
    for (let i = 0; i < 40; i++) {
      ws.switchTo(wid(i % 2 === 0 ? 0 : 4));
      await flush();
      await pass(3_000);
    }
    expect(conns).toHaveLength(20);
    expect(live()).toHaveLength(20);
  });

  it('past 16, the panes not shown for 10 minutes go, the longest away first, down to 16', async () => {
    const { ws } = await page(20, 4);
    await showAll(ws, 5);
    await pass(SPARED_MS - 6_000);
    expect(live()).toHaveLength(20);
    await pass(TICK_MS + 6_000);
    // The first workspace's four were left more than 10 minutes ago; the others, seconds later.
    expect(live()).toHaveLength(CAPS.wide.soft);
    expect([1, 2, 3, 4].map((n) => tabOf(ws, n).suspended)).toEqual(['cap', 'cap', 'cap', 'cap']);
  });
});

describe('when a pane was last shown', () => {
  it('is the end of its showing, not the start: the workspace just left is spared, and the longest away goes', async () => {
    const { ws } = await page(20, 4);
    await showAll(ws, 5);
    ws.switchTo(wid(0));
    await flush();
    await pass(SPARED_MS + MIN);
    // Past 16 with the others long away: the second workspace's four went, the longest away.
    expect([5, 6, 7, 8].map((n) => tabOf(ws, n).suspended)).toEqual(['cap', 'cap', 'cap', 'cap']);
    ws.switchTo(wid(1));
    await flush();
    // Its four are live again, which makes 20, four past 16. The first workspace was shown
    // first of all, but it was shown until a moment ago: the third's four go.
    const liveNow = (ns: number[]) => ns.map((n) => tabOf(ws, n).idle === null);
    expect(liveNow([5, 6, 7, 8]), 'the workspace shown').toEqual([true, true, true, true]);
    expect(liveNow([1, 2, 3, 4]), 'the workspace just left').toEqual([true, true, true, true]);
    expect([9, 10, 11, 12].map((n) => tabOf(ws, n).suspended)).toEqual(['cap', 'cap', 'cap', 'cap']);
    expect(live()).toHaveLength(CAPS.wide.soft);
  });
});

describe('the live cap on a phone', () => {
  it('a ninth pane suspends the one shown longest ago', async () => {
    const { ws } = await page(9, 1);
    ws.setNarrow(true);
    await showAll(ws, 9);
    expect(live()).toHaveLength(CAPS.phone.hard);
    expect(tabOf(ws, 1).suspended).toBe('cap');
  });
});

describe('a wide page made narrow', () => {
  async function twenty() {
    const made = await page(20, 4);
    made.ws.setNarrow(false);
    await showAll(made.ws, 5);
    expect(live()).toHaveLength(20);
    return made.ws;
  }

  it('for a moment (a window dragged, a tablet turned): nothing is suspended, then or later', async () => {
    const ws = await twenty();
    ws.setNarrow(true);
    await pass(NARROW_MS - TICK_MS);
    ws.setNarrow(false);
    await pass(2 * MIN);
    expect(live()).toHaveLength(20);
    expect(conns).toHaveLength(20);
  });

  it('narrow again for a moment, some time after the first: the two moments are not added up', async () => {
    const ws = await twenty();
    ws.setNarrow(true);
    await pass(NARROW_MS - TICK_MS);
    ws.setNarrow(false);
    await pass(MIN);
    ws.setNarrow(true);
    await pass(NARROW_MS - TICK_MS);
    expect(live()).toHaveLength(20);
  });

  it('and left narrow for 30 seconds: the phone caps apply', async () => {
    const ws = await twenty();
    expect(NARROW_MS).toBe(30_000);
    ws.setNarrow(true);
    await pass(NARROW_MS + TICK_MS);
    expect(live()).toHaveLength(CAPS.phone.hard);
  });

  it('by the clock on the wall: narrow through a sleep counts', async () => {
    const ws = await twenty();
    ws.setNarrow(true);
    jump(10 * MIN);
    await pass(TICK_MS);
    expect(live().length).toBeLessThanOrEqual(CAPS.phone.hard);
  });
});

describe('idle', () => {
  const SHARED = apane(40, 40, 1, { share_id: shareId(40) });
  const OWN = apane(41);

  it('a terminal and a shared app away for 30 minutes are suspended; an app of the user’s own, and the workspace shown, never', async () => {
    const { ws, extraAt } = await page(2, 1, { panes: [SHARED, OWN], shares: [share(40)] });
    for (const id of [wid(1), extraAt(0), extraAt(1), wid(0)]) {
      ws.switchTo(id);
      await flush();
    }
    expect(live()).toHaveLength(4);
    await pass(IDLE_MS - TICK_MS);
    expect(live()).toHaveLength(4);
    await pass(2 * TICK_MS);
    expect(live().sort()).toEqual([terminal(1), app(41)].sort());
    expect(tabOf(ws, 2).suspended).toBe('idle');
    expect(tabOf(ws, 40).suspended).toBe('idle');
  });

  it('time in a hidden tab counts, by the clock on the wall, however few timers ran', async () => {
    const { ws } = await page(2, 1);
    ws.switchTo(wid(1));
    await flush();
    ws.switchTo(wid(0));
    await flush();
    hidden(true);
    jump(IDLE_MS);
    // One late timer is all a held tab gets.
    await pass(TICK_MS);
    expect(live()).toEqual([terminal(1)]);
    expect(tabOf(ws, 2).suspended).toBe('idle');
  });
});

describe('Suspend, on a pane that stopped', () => {
  const key = resourceKey(machine(1), terminal(1));
  // Stopped is where the reloads of a silent frame end: the reconnect limit is spent.
  const spend = () => {
    const limiter = connOf(terminal(1)).d.limiter;
    while (limiter.take(key));
    return limiter;
  };

  it('stays suspended while it stays on screen, whatever else changes; Resume connects it, and takes from the reconnect limit', async () => {
    const { ws } = await page(2, 2);
    const limiter = connOf(terminal(1)).d.limiter;
    expect(live()).toHaveLength(2);
    ws.suspend(pid(1));
    expect(tabOf(ws, 1)).toMatchObject({ suspended: 'asked', conn: null, host: null });
    expect(ws.parked(tabOf(ws, 1))).toBe(true);
    ws.select(pid(2));
    ws.reconcile(inventory([term(1), term(2)]));
    await pass(5 * MIN);
    expect(conns).toHaveLength(2);
    expect(ws.resumeIn(tabOf(ws, 1))).toBe(0);
    ws.resume(pid(1));
    await flush();
    expect(conns).toHaveLength(3);
    expect(ws.parked(tabOf(ws, 1))).toBe(false);
    expect(limiter.left(key)).toBe(RECONNECT_LIMIT - 1);
  });

  it('is no way round the reconnect limit: leaving and coming back connects nothing, Resume inside the window nothing, and after it one', async () => {
    const { ws } = await page(2, 1);
    const limiter = spend();
    ws.suspend(pid(1));
    // The connections ever made for the pane.
    const mine = () => conns.filter((c) => c.d.resource.ref.id === terminal(1));
    const made = mine().length;
    ws.switchTo(wid(1));
    await flush();
    ws.switchTo(wid(0));
    await flush();
    await pass(MIN);
    expect(mine(), 'shown again, it connected with the limit spent').toHaveLength(made);
    expect(ws.parked(tabOf(ws, 1))).toBe(true);

    expect(ws.resumeIn(tabOf(ws, 1))).toBeGreaterThan(0);
    ws.resume(pid(1));
    await flush();
    await pass(MIN);
    expect(mine(), 'Resume connected with the limit spent').toHaveLength(made);
    expect(ws.parked(tabOf(ws, 1))).toBe(true);

    await pass(RECONNECT_WINDOW_MS);
    expect(mine(), 'the window passing connected it by itself').toHaveLength(made);
    expect(ws.resumeIn(tabOf(ws, 1))).toBe(0);
    ws.resume(pid(1));
    await flush();
    expect(mine()).toHaveLength(made + 1);
    expect(tabOf(ws, 1).idle).toBeNull();
    expect(limiter.left(key)).toBe(RECONNECT_LIMIT - 1);
  });

  it('a connection that was relay only by choice is relay only again', async () => {
    const { ws } = await page(1, 1);
    (connOf(terminal(1)) as unknown as { snapshot: { transport: string } }).snapshot.transport = 'relay';
    ws.suspend(pid(1));
    expect(tabOf(ws, 1).relayOnly).toBe(true);
    ws.resume(pid(1));
    await flush();
    expect(connOf(terminal(1)).d.transport).toBe('relay');
    expect(tabOf(ws, 1).relayOnly).toBeUndefined();
  });
});

describe('back from a hidden tab or from sleep', () => {
  // What a pane's connection asks before it makes a dead connection again by itself.
  const revived = (n: number) => connOf(terminal(n)).d.revive?.() ?? true;

  it('while the page is shown and was not away, a dead connection is made again wherever its pane is', async () => {
    const { ws } = await page(2, 1);
    ws.switchTo(wid(1));
    await flush();
    await pass(2 * BACK_MS);
    expect(revived(1)).toBe(true);
    expect(revived(2)).toBe(true);
    expect(live()).toHaveLength(2);
  });

  it('hidden: the workspace shown reconnects; a pane elsewhere whose connection died is suspended instead', async () => {
    const { ws } = await page(3, 2);
    ws.switchTo(wid(1));
    await flush();
    ws.switchTo(wid(0));
    await flush();
    hidden(true);
    expect(revived(1), 'on screen').toBe(true);
    expect(revived(2), 'in the workspace shown').toBe(true);
    const away = connOf(terminal(3));
    expect(away.d.revive?.()).toBe(false);
    expect(away.closed).toBe(true);
    expect(tabOf(ws, 3)).toMatchObject({ suspended: 'slept', conn: null, host: null });
    expect(conns, 'it was connected again all the same').toHaveLength(3);
  });

  it('shown again: for a minute a connection found dead still counts as lost while away, then no longer', async () => {
    const { ws } = await page(3, 1);
    await showAll(ws, 3);
    hidden(true);
    await pass(5 * MIN);
    hidden(false);
    await pass(BACK_MS - 5_000);
    expect(revived(1)).toBe(false);
    expect(tabOf(ws, 1).suspended).toBe('slept');
    await pass(10_000);
    expect(revived(2)).toBe(true);
    expect(tabOf(ws, 2).idle).toBeNull();
  });

  it('the computer slept with the page shown: the clock jumped, and the pane elsewhere is suspended', async () => {
    const { ws } = await page(2, 1);
    ws.switchTo(wid(1));
    await flush();
    // No visibility event, and the connection's own timer runs before the page's next look.
    jump(20 * MIN);
    expect(revived(1)).toBe(false);
    expect(tabOf(ws, 1).suspended).toBe('slept');
    expect(revived(2)).toBe(true);
  });

  it('suspended that way, it connects again when shown, with no click', async () => {
    const { ws } = await page(2, 1);
    ws.switchTo(wid(1));
    await flush();
    hidden(true);
    expect(revived(1)).toBe(false);
    hidden(false);
    ws.switchTo(wid(0));
    await flush();
    expect(tabOf(ws, 1).idle).toBeNull();
    expect(conns).toHaveLength(3);
  });
});

describe('sign-out', () => {
  it('with panes suspended and one resuming: no frame and no connection is made afterwards, and the queue they would wait in has ended', async () => {
    const { ws } = await page(21, 3);
    await showAll(ws, 7);
    expect(tabOf(ws, 1).suspended).toBe('cap');
    const queue = connOf(terminal(21)).d.queue;
    const made = conns.length;
    // Shown: its resume is under way, between the steps that lead to its frame.
    ws.switchTo(wid(0));
    ws.closeAll();
    await flush();
    await pass(60 * MIN);
    expect(conns, 'a pane that was resuming at sign-out was framed and connected').toHaveLength(made);
    expect(conns.every((c) => c.closed)).toBe(true);
    expect(ws.snapshot.tabs).toEqual([]);
    // Whatever asks afterwards is refused its turn, so asks for no permit.
    let turn: boolean | null = null;
    void queue
      ?.enter(
        'k',
        () => true,
        () => {},
      )
      .granted.then((g) => (turn = g));
    await flush();
    expect(turn, 'a turn in the queue was given after sign-out').toBe(false);
    ws.resume(pid(1));
    ws.show(pid(1));
    await pass(60 * MIN);
    expect(conns).toHaveLength(made);
    expect(vi.getTimerCount(), 'a timer of the page outlived the sign-in').toBe(0);
  });
});

describe('a share that ended', () => {
  const SHARED = apane(40, 40, 1, { share_id: shareId(40) });

  async function suspended() {
    const made = await page(1, 1, { panes: [SHARED], shares: [share(40)] });
    made.ws.switchTo(made.extraAt(0));
    await flush();
    made.ws.switchTo(wid(0));
    await flush();
    expect(live()).toContain(app(40));
    return made;
  }

  it('revoked while its pane was suspended: showing the pane resumes nothing', async () => {
    const { ws, extraAt } = await suspended();
    await pass(IDLE_MS + TICK_MS);
    expect(tabOf(ws, 40)).toMatchObject({ suspended: 'idle', idle: 'ready' });
    ws.reconcileShares(listed(share(40, { state: 'revoked' })));
    const made = conns.length;
    ws.switchTo(extraAt(0));
    await flush();
    await pass(5 * MIN);
    expect(conns, 'a connection was made for a revoked share').toHaveLength(made);
    expect(tabOf(ws, 40)).toMatchObject({ idle: 'ended', conn: null, host: null });
    expect(isSuspended(tabOf(ws, 40)), 'it reads as suspended, not as ended').toBe(false);
  });

  it('already revoked in the list when its pane is suspended: it is ended at once, and showing it resumes nothing', async () => {
    const { ws, extraAt } = await suspended();
    // The list says revoked while the pane is still live: a live pane is left to its connection.
    ws.reconcileShares(listed(share(40, { state: 'revoked' })));
    expect(tabOf(ws, 40).idle).toBeNull();
    await pass(IDLE_MS + TICK_MS);
    expect(tabOf(ws, 40), 'suspended, it was made ready to resume').toMatchObject({
      idle: 'ended',
      conn: null,
    });
    const made = conns.length;
    ws.switchTo(extraAt(0));
    await flush();
    await pass(5 * MIN);
    expect(conns, 'a connection was made for a revoked share').toHaveLength(made);
  });
});

describe('a shared pane suspended while what is shared could not be read', () => {
  const SHARED = apane(40, 40, 1, { share_id: shareId(40) });

  it('is not taken for shared still: shown, it is checked first and connects nothing', async () => {
    const { ws, extraAt } = await page(1, 1, { panes: [SHARED], shares: [share(40)] });
    ws.switchTo(extraAt(0));
    await flush();
    ws.switchTo(wid(0));
    await flush();
    expect(live()).toContain(app(40));
    ws.reconcileShares({ state: 'error', message: 'no answer' });
    await pass(IDLE_MS + TICK_MS);
    expect(tabOf(ws, 40)).toMatchObject({ suspended: 'idle', idle: 'unchecked', conn: null });
    const made = conns.length;
    ws.switchTo(extraAt(0));
    await flush();
    await pass(5 * MIN);
    expect(conns, 'it connected on the word of a list nobody could read').toHaveLength(made);
    expect(tabOf(ws, 40).idle).toBe('unchecked');
    // The list read again, with the share in it: now it connects.
    ws.reconcileShares(listed(share(40)));
    await flush();
    expect(conns).toHaveLength(made + 1);
  });
});

describe('showing and hiding as fast as the page can', () => {
  it('never has more live panes than the hard cap, at any update anyone is told of', async () => {
    const { ws } = await page(40, 4);
    let most = 0;
    const count = () => {
      most = Math.max(most, ws.snapshot.tabs.filter((t) => t.idle === null).length);
    };
    ws.subscribe(count);
    for (let round = 0; round < 6; round++) {
      for (let i = 0; i < 10; i++) {
        ws.switchTo(wid((i * 7 + round) % 10));
        // Some shown for no time at all, some long enough to be framed.
        if ((i + round) % 3 === 0) await flush();
      }
    }
    await flush();
    count();
    expect(most).toBeGreaterThan(CAPS.wide.soft);
    expect(most, 'more live panes than the hard cap').toBeLessThanOrEqual(CAPS.wide.hard);
    expect(live().length).toBeLessThanOrEqual(CAPS.wide.hard);
  });
});
