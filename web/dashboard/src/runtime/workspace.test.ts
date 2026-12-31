// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppItem, ShareItem, TerminalItem } from '@/api/types';
import type { DashboardConfig } from '@/lib/config';
import type { StartQueue, Turn } from './pacing';
import { RECONNECT_LIMIT, resourceKey, type ReconnectLimiter } from './reconnect';
import { Workspaces, type Tab } from './workspace';

vi.mock('./connection', () => ({
  ResourceConnection: class {
    close = vi.fn();
    snapshot = { status: 'connecting' };
    subscribe = () => () => {};
    constructor(readonly d: unknown) {}
  },
}));
vi.mock('@lem/runtime/lem-label.js', () => ({
  resourceOrigin: async () => 'https://rexample.u.lem.test',
  originCore: async () => 'example',
}));

const CFG = {
  cpOrigin: 'https://app.lem.test',
  originSuffix: 'u.lem.test',
  originPort: '',
  build: 'b',
} as unknown as DashboardConfig;

const term = (id: string, state: TerminalItem['state'] = 'running'): TerminalItem => ({
  ref: { kind: 'terminal', id },
  label: id,
  created_at: 0,
  updated_at: 0,
  state,
  attached: 0,
});
const APP: AppItem = {
  ref: { kind: 'app', id: 'app_1' },
  label: 'web',
  created_at: 0,
  updated_at: 0,
  upstream: { kind: 'loopback', port: 8080, family: 'v4' },
  published: true,
  reachability: 'reachable',
};

beforeEach(() => {
  localStorage.clear();
});

const conn = (t: Tab | undefined) => {
  if (t?.conn == null) throw new Error('no connection');
  return t.conn;
};

async function three() {
  const ws = new Workspaces(CFG, {} as never, {} as never, 'u_1', undefined, { panes: false });
  const a = await ws.open('m_1', 'alpha', term('trm_a'));
  const b = await ws.open('m_1', 'alpha', APP);
  const c = await ws.open('m_1', 'alpha', term('trm_c'));
  return { ws, a, b, c };
}

describe('Sign-out and the panes waiting for their turn to connect', () => {
  // The connections here are stand-ins that sign-out cannot close, and the waiting is done in
  // their name: only the queue's own end can keep a turn from being granted.
  it('ends the queue every pane was given: no turn is granted afterwards', async () => {
    vi.useFakeTimers();
    try {
      const { ws, a, c } = await three();
      const queueOf = (id: string) =>
        (conn(ws.snapshot.tabs.find((t) => t.id === id)) as unknown as { d: { queue: StartQueue } }).d.queue;
      const queue = queueOf(a);
      expect(queue).toBeDefined();
      expect(queueOf(c)).toBe(queue);
      const turns: boolean[] = [];
      for (const r of ['trm_a', 'app_1', 'trm_c'])
        void queue
          .enter(
            r,
            () => true,
            () => {},
          )
          .granted.then((ok) => turns.push(ok));
      await vi.advanceTimersByTimeAsync(0);
      expect(turns).toEqual([true]);
      ws.closeAll();
      void queue
        .enter(
          'trm_late',
          () => true,
          () => {},
        )
        .granted.then((ok) => turns.push(ok));
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
      expect(turns).toEqual([true, false, false, false]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('A connection to a machine that nobody asked for', () => {
  type Deps = { limiter: ReconnectLimiter; queue?: StartQueue; list?: { load: () => Turn } };
  const depsOf = (c: unknown) => (c as { d: Deps }).d;

  it("spends none of a pane's reconnects, nor a pane any of its", async () => {
    const { ws, a } = await three();
    const made = await ws.machineConnection('m_1', term('trm_a'), () => true);
    const own = depsOf(made?.conn);
    const pane = depsOf(conn(ws.snapshot.tabs.find((t) => t.id === a)));
    const key = resourceKey('m_1', 'm_1');
    while (own.limiter.take(key));
    expect([own.limiter.left(key), pane.limiter.left(key)]).toEqual([0, RECONNECT_LIMIT]);
    pane.limiter.take(key);
    // Counted for the page, not anew for each connection made.
    const next = depsOf((await ws.machineConnection('m_1', term('trm_a'), () => true))?.conn);
    expect(next.limiter.left(key)).toBe(0);
  });

  it("is of the list, takes no turn of a pane, and its frame loads once no pane's does", async () => {
    const { ws, a } = await three();
    const own = depsOf((await ws.machineConnection('m_1', term('trm_a'), () => true))?.conn);
    const pane = depsOf(conn(ws.snapshot.tabs.find((t) => t.id === a)));
    expect([own.queue, pane.list]).toEqual([undefined, undefined]);
    const loading = pane.queue?.load(() => true);
    let granted = false;
    void own.list?.load().granted.then((ok) => (granted = ok));
    await Promise.resolve();
    expect(granted).toBe(false);
    loading?.leave();
    await Promise.resolve();
    expect(granted).toBe(true);
  });
});

describe('Workspace tabs', () => {
  it('opens each resource once, in the focused pane', async () => {
    const { ws, a, b, c } = await three();
    expect(ws.snapshot.tabs.map((t) => t.id)).toEqual([a, b, c]);
    expect(ws.snapshot.panes).toEqual([c, null]);
    expect(await ws.open('m_1', 'alpha', APP)).toBe(b);
    expect(ws.snapshot.tabs).toHaveLength(3);
    expect(ws.snapshot.panes).toEqual([b, null]);
  });

  it('a second open while the first waits is the same tab', async () => {
    const ws = new Workspaces(CFG, {} as never, {} as never, 'u_1', undefined, { panes: false });
    const [x, y] = await Promise.all([ws.open('m_1', 'alpha', APP), ws.open('m_1', 'alpha', APP)]);
    expect(x).toBe(y);
    expect(ws.snapshot.tabs).toHaveLength(1);
  });

  it('closing a tab ends its connection and empties its pane', async () => {
    const { ws, b, c } = await three();
    const tab = ws.snapshot.tabs.find((t) => t.id === c);
    ws.close(c);
    expect(conn(tab).close).toHaveBeenCalledWith('user');
    expect(ws.snapshot.tabs.map((t) => t.id)).not.toContain(c);
    expect(ws.snapshot.panes).toEqual([null, null]);
    ws.show(b);
    expect(ws.snapshot.panes).toEqual([b, null]);
  });

  it('closeAll ends every connection, and later opens are refused', async () => {
    const { ws } = await three();
    const tabs = ws.snapshot.tabs;
    ws.closeAll();
    for (const t of tabs) expect(conn(t).close).toHaveBeenCalledWith('signout');
    expect(ws.snapshot.tabs).toEqual([]);
    expect(ws.signal.aborted).toBe(true);
    await expect(ws.open('m_1', 'alpha', term('trm_z'))).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('Workspace layout', () => {
  it('two panes: the first keeps its tab, the second starts empty, tabs open in the focused one', async () => {
    const { ws, a, b, c } = await three();
    ws.setLayout('split');
    expect(ws.snapshot.panes).toEqual([c, null]);
    expect(ws.snapshot.focus).toBe(0);
    ws.setFocus(1);
    ws.show(a);
    expect(ws.snapshot.panes).toEqual([c, a]);
    ws.show(c);
    expect(ws.snapshot.panes).toEqual([a, c]);
    ws.setFocus(0);
    ws.show(b);
    expect(ws.snapshot.panes).toEqual([b, c]);
  });

  it("back to one pane keeps the focused pane's tab", async () => {
    const { ws, a, c } = await three();
    ws.setLayout('stack');
    ws.setFocus(1);
    ws.show(a);
    ws.setLayout('single');
    expect(ws.snapshot).toMatchObject({ layout: 'single', panes: [a, null], focus: 0 });

    ws.setLayout('split');
    ws.setFocus(1);
    ws.show(c);
    ws.setFocus(0);
    ws.setLayout('single');
    expect(ws.snapshot.panes).toEqual([a, null]);
  });

  it('back to one pane from an empty focused pane keeps the other tab', async () => {
    const { ws, c } = await three();
    ws.setLayout('split');
    ws.setFocus(1);
    ws.setLayout('single');
    expect(ws.snapshot.panes).toEqual([c, null]);
  });

  it('one pane has no second pane to focus', async () => {
    const { ws, a } = await three();
    ws.setFocus(1);
    expect(ws.snapshot.focus).toBe(0);
    ws.show(a);
    expect(ws.snapshot.panes).toEqual([a, null]);
  });

  it('full screen keeps its tab through a layout change', async () => {
    const { ws, a, c } = await three();
    ws.setLayout('split');
    ws.setFocus(1);
    ws.show(a);
    ws.maximize(c);
    ws.setLayout('single');
    expect(ws.snapshot).toMatchObject({ full: c, panes: [c, null] });
    ws.restore();
    expect(ws.snapshot.full).toBeNull();
    expect(ws.snapshot.layout).toBe('single');
  });

  it('closing the tab of a pane leaves the other pane as it is', async () => {
    const { ws, a, c } = await three();
    ws.setLayout('split');
    ws.setFocus(1);
    ws.show(a);
    ws.close(c);
    expect(ws.snapshot.panes).toEqual([null, a]);
    expect(ws.snapshot.focus).toBe(1);
  });
});

describe('Workspace: a terminal shared with the user', () => {
  const SHARE: ShareItem = {
    id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9VW',
    machine_id: 'm_owner',
    machine_alias: 'laptop',
    resource: 'trm_shared',
    resource_label: 'build',
    role: 'terminal.typist',
    state: 'active',
    lifetime: 3600,
    created_at: 0,
    invite_expires_at: 0,
    owner_id: 'u_owner',
    owner_name: 'Alice',
    owner_provider: 'Google',
  };
  const names = { label: 'build', machine: "Alice's laptop", owner: 'Alice' };

  it('opens once, connects through the share, without program copy', async () => {
    const ws = new Workspaces(CFG, {} as never, {} as never, 'u_1', undefined, { panes: false });
    const id = await ws.openShared(SHARE, names);
    expect(await ws.openShared(SHARE, names)).toBe(id);
    const t = ws.snapshot.tabs.find((x) => x.id === id);
    expect(t?.guest).toEqual({
      shareId: SHARE.id,
      role: 'terminal.typist',
      ownerName: 'Alice',
      ownerId: 'u_owner',
      ownerProvider: 'Google',
    });
    expect(t?.machineAlias).toBe("Alice's laptop");
    const d = (conn(t) as unknown as { d: Record<string, unknown> }).d;
    expect(d.guest).toEqual({ shareId: SHARE.id });
    expect(d.copy).toBeUndefined();
    expect(d.machineId).toBe('m_owner');
  });

  it('is never written to the stored workspace, and a stored one adopted keeps it', async () => {
    const ws = new Workspaces(CFG, {} as never, {} as never, 'u_1', undefined, { panes: false });
    const own = await ws.open('m_1', 'alpha', term('trm_a'));
    const g = await ws.openShared(SHARE, names);
    expect(ws.snapshot.panes[0]).toBe(g);
    const doc = ws.toDoc();
    expect(doc.tabs.map((t) => t.id)).toEqual([own]);
    expect(doc.panes).toEqual(['', '']);
    ws.adopt(doc);
    expect(ws.snapshot.tabs.map((t) => t.id)).toEqual([own, g]);
    expect(ws.snapshot.panes[0]).toBe(g);
  });

  it("the inventory leaves it alone: its names are the share's", async () => {
    const ws = new Workspaces(CFG, {} as never, {} as never, 'u_1', undefined, { panes: false });
    const g = await ws.openShared(SHARE, names);
    ws.reconcile({
      machines: { state: 'ok', value: [] },
      resources: {},
      machinesRead: Number.MAX_SAFE_INTEGER,
      read: {},
    });
    const t = ws.snapshot.tabs.find((x) => x.id === g);
    expect(t?.label).toBe('build');
    expect(t?.machineAlias).toBe("Alice's laptop");
  });
});

describe('the browser’s push subscription', () => {
  const SUB = {
    endpoint: 'https://web.push.apple.com/abc',
    p256dh: `B${'A'.repeat(86)}`,
    auth: 'AAECAwQFBgcICQoLDA0ODw',
    key: 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA',
  };
  const SHARE: ShareItem = {
    id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9AC',
    machine_id: 'm_owner',
    machine_alias: 'laptop',
    resource: 'trm_shared',
    resource_label: 'build',
    role: 'terminal.typist',
    state: 'active',
    lifetime: 3600,
    created_at: 0,
    invite_expires_at: 0,
    owner_id: 'u_owner',
    owner_name: 'Alice',
    owner_provider: 'Google',
  };

  // A guest's terminal, typing rights and all, and an app are planted beside the user's own
  // terminal: the key that notifies this browser goes into the own terminal's frame alone.
  it('goes into the frames of the user’s own terminals, never a guest’s or an app’s', async () => {
    const { endPush, setPush } = await import('./frame-host');
    const ws = new Workspaces(CFG, {} as never, {} as never, 'u_1', undefined, { panes: false });
    const own = await ws.open('m_1', 'alpha', term('trm_own'));
    const app = await ws.open('m_1', 'alpha', APP);
    const shared = await ws.openShared(SHARE, { label: 'build', machine: 'Alice’s laptop', owner: 'Alice' });
    const sent = new Map<string, unknown[]>();
    const hosts: { post(m: unknown): void }[] = [];
    const parents: HTMLElement[] = [];
    for (const [name, id] of [
      ['own', own],
      ['app', app],
      ['shared', shared],
    ] as const) {
      const host = ws.snapshot.tabs.find((t) => t.id === id)?.host;
      if (host == null) throw new Error(`no host for ${name}`);
      const parent = document.createElement('div');
      document.body.appendChild(parent);
      parents.push(parent);
      host.mount(parent);
      hosts.push(host as unknown as { post(m: unknown): void });
      const list: unknown[] = [];
      sent.set(name, list);
      vi.spyOn(host.el.contentWindow as Window, 'postMessage').mockImplementation(
        (m: unknown) => void list.push(m),
      );
      host.post({ v: 1, t: 'ping' });
      // Stands for init: only then is anything else sent.
      (host as unknown as { inited: boolean }).inited = true;
    }
    setPush(SUB);
    // A frame loaded again is told again as its init goes: the same frames, and no others.
    for (const h of hosts) h.post({ v: 1, t: 'init' });
    endPush(SUB.endpoint);
    const kinds = (name: string) => (sent.get(name) ?? []).map((m) => (m as { t: string }).t);
    expect(kinds('own')).toEqual(['ping', 'agent_push', 'init', 'agent_push', 'agent_panes', 'agent_unpush']);
    expect(sent.get('own')?.[1]).toEqual({ v: 1, t: 'agent_push', ...SUB });
    expect(kinds('shared')).toEqual(['ping', 'init']);
    expect(kinds('app')).toEqual(['ping', 'init']);
    ws.closeAll();
    for (const p of parents) p.remove();
  });
});
