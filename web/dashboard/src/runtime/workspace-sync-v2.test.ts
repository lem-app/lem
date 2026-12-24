// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspacePut } from '@/api/client';
import { ProblemError } from '@/api/client';
import type {
  InventoryItem,
  WorkspaceResponse,
  WorkspaceState,
  WorkspaceStateV1,
  WorkspaceTabDoc,
} from '@/api/types';
import type { DashboardConfig } from '@/lib/config';
import {
  L,
  app,
  layoutOf,
  machine,
  pid,
  randomState,
  rng,
  row,
  schemaTakes,
  shareId,
  terminal,
  tpane,
  vectors,
  wid,
} from '@/test-layout';
import { checkRule, decode, encode, leaf, panesOf, split, type Layout } from './layout/model';
import { migrate } from './layout/migrate';
import { normalise } from './layout/normalise';
import { Workspaces } from './workspace';
import { EMPTY_DOC } from './workspace-doc';
import { V2 } from './workspace-format';
import { DEBOUNCE_MS, REFOCUS_MS, WorkspaceSync, type SyncedDoc } from './workspace-sync';

vi.mock('./connection', () => ({
  ResourceConnection: class {
    snapshot = {};
    subscribe = () => () => {};
    close = vi.fn();
  },
}));
vi.mock('@lem/runtime/lem-label.js', () => ({
  resourceOrigin: async () => 'https://rexample.u.lem.test',
  originCore: async () => 'example',
}));

const U = 'u_1';
const M = machine(1);
const CFG = { cpOrigin: 'https://app.lem.test', originSuffix: 'u.lem.test', originPort: '', build: 'b' };

const tab = (id: string, n: number): WorkspaceTabDoc => ({
  id,
  machine_id: M,
  kind: 'terminal',
  ref: terminal(n),
});
const V1DOC: WorkspaceStateV1 = {
  v: 1,
  tabs: [tab('tab_aaaa', 1), tab('tab_bbbb', 2), tab('tab_cccc', 3)],
  layout: 'split',
  panes: ['tab_aaaa', 'tab_bbbb'],
  focus: 1,
};

// A stored document is untrusted input: the wire gives whatever it holds.
const asState = (x: unknown): WorkspaceState => x as WorkspaceState;

function cp(start: { revision: number; state: WorkspaceState }) {
  const s = { revision: start.revision, state: start.state };
  const puts: { revision: number; state: WorkspaceState }[] = [];
  const api = {
    workspace: vi.fn(async (): Promise<WorkspaceResponse> => ({
      user_id: U,
      revision: s.revision,
      state: s.state,
    })),
    putWorkspace: vi.fn(
      async (_u: string, revision: number, state: WorkspaceState): Promise<WorkspacePut> => {
        puts.push({ revision, state });
        if (revision !== s.revision)
          return { kind: 'conflict', userId: U, revision: s.revision, state: s.state };
        s.revision++;
        s.state = state;
        return { kind: 'stored', revision: s.revision };
      },
    ),
  };
  const elsewhere = (state: WorkspaceState) => {
    s.revision++;
    s.state = state;
  };
  return { api, puts, s, elsewhere };
}

class FakeLayout implements SyncedDoc<Layout> {
  doc: Layout = V2.empty;
  adopted: Layout[] = [];
  private readonly ctl = new AbortController();
  readonly signal = this.ctl.signal;
  private readonly fns = new Set<() => void>();
  toDoc = () => this.doc;
  adopt = (d: Layout) => {
    this.adopted.push(d);
    this.set(d);
  };
  subscribe = (fn: () => void) => {
    this.fns.add(fn);
    return () => this.fns.delete(fn);
  };
  set(d: Layout) {
    this.doc = d;
    for (const fn of this.fns) fn();
  }
}

function device(api: ReturnType<typeof cp>['api']) {
  const ws = new Workspaces(CFG as unknown as DashboardConfig, {} as never, {} as never, U, null, {
    panes: true,
  });
  const sync = new WorkspaceSync(ws.asLayout(), api, U, { format: V2 });
  return { ws, sync };
}

const view = (ws: Workspaces) => {
  const v = ws.snapshot;
  return { tabs: v.tabs.map((t) => t.id), layout: v.layout, panes: v.panes };
};

// Passes the control plane's checks and the wire's schema.
const takes = (st: WorkspaceState) => st.v === 2 && checkRule(st) === 0 && schemaTakes(st);

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('a stored version 1', () => {
  it('is migrated, shown as before, and the migration written as version 2 over its revision', async () => {
    const { api, puts, s } = cp({ revision: 3, state: V1DOC });
    const { ws, sync } = device(api);
    sync.start();
    await tick();
    expect(view(ws)).toEqual({
      tabs: ['tab_aaaa', 'tab_bbbb', 'tab_cccc'],
      layout: 'split',
      panes: ['tab_aaaa', 'tab_bbbb'],
    });
    // The migration's selected pane: the focused one.
    expect(ws.snapshot.focus).toBe(1);
    expect(puts.map((p) => p.revision)).toEqual([3]);
    expect(s.state).toEqual(encode(migrate(V1DOC).layout));
    expect(takes(s.state)).toBe(true);
    expect(sync.status).toBe('saved');
    expect(ws.movePane('tab_bbbb', { beside: 'tab_aaaa', side: 'bottom' })).toBeNull();
    await tick(DEBOUNCE_MS);
    expect(puts.map((p) => p.revision)).toEqual([3, 4]);
    expect(decode(s.state as never).workspaces[0]?.root).toEqual(
      split('column', [leaf('tab_aaaa', 5000), leaf('tab_bbbb', 5000)]),
    );
    expect(takes(s.state)).toBe(true);
  });

  it('two devices migrating one revision: the second’s write conflicts, finds the same document, and writes nothing more', async () => {
    const { api, puts, s } = cp({ revision: 1, state: V1DOC });
    const a = device(api);
    const b = device(api);
    a.sync.start();
    b.sync.start();
    await tick(10 * DEBOUNCE_MS);
    expect(puts.map((p) => p.revision)).toEqual([1, 1]);
    expect(s.revision).toBe(2);
    expect(s.state).toEqual(encode(migrate(V1DOC).layout));
    expect(view(b.ws)).toEqual(view(a.ws));
    expect(b.sync.status).toBe('saved');
  });

  it('turned off again: the version-2 document is a later version, and the page writes nothing (unsaved)', async () => {
    const { api, puts, s } = cp({ revision: 1, state: V1DOC });
    const a = device(api);
    a.sync.start();
    await tick();
    const v2 = s.state;
    const off = new Workspaces(CFG as unknown as DashboardConfig, {} as never, {} as never, U, null, {
      panes: false,
    });
    const sync = new WorkspaceSync(off, api, U);
    sync.start();
    await tick(10 * DEBOUNCE_MS);
    expect(sync.status).toBe('unsaved');
    expect(puts).toHaveLength(1);
    expect(s.state).toBe(v2);
  });
});

describe('no workspaces', () => {
  const NONE: WorkspaceState = { v: 2, workspaces: [], panes: [], cells: [] };

  it('stored, they load as none, with nothing to write; the first made is written, and closing it writes none again', async () => {
    const { api, puts, s } = cp({ revision: 4, state: NONE });
    const { ws, sync } = device(api);
    sync.start();
    await tick();
    expect(ws.snapshot.tiles).toMatchObject({ workspaces: [], current: null });
    await tick(5000);
    expect(puts).toEqual([]);
    ws.newWorkspace();
    await tick(1000);
    expect(s.state).toEqual(encode(ws.toLayout()));
    expect(ws.toLayout().workspaces).toHaveLength(1);
    ws.closeLeaf('');
    await tick(1000);
    expect(s.state).toEqual(NONE);
    sync.stop();
  });

  it('a user with nothing stored has none, and nothing is written for it', async () => {
    const { api, puts } = cp({
      revision: 0,
      state: { v: 1, tabs: [], layout: 'single', panes: ['', ''], focus: 0 },
    });
    const { ws, sync } = device(api);
    sync.start();
    await tick(5000);
    expect(ws.toLayout().workspaces).toEqual([]);
    expect(puts).toEqual([]);
    sync.stop();
  });

  it('a first read that failed: one made and closed here writes nothing, and Try again brings the stored layout', async () => {
    const stored = normalise(layoutOf(row(L(1), L(2)))).layout;
    const { api, s } = cp({ revision: 4, state: encode(stored) });
    api.workspace.mockRejectedValueOnce(
      new ProblemError({ type: 'about:blank', title: 'x', status: 503, code: 'unavailable' }),
    );
    const ws = new Workspaces(CFG as unknown as DashboardConfig, {} as never, {} as never, U, null);
    const sync = new WorkspaceSync(ws.asLayout(), api, U, { format: V2 });
    sync.start();
    await tick();
    expect(sync.status).toBe('unsaved');
    expect(ws.loaded).toBe(false);
    ws.newWorkspace();
    ws.closeWorkspace(ws.workspaceIds[0] ?? '');
    window.dispatchEvent(new Event('pagehide'));
    await tick();
    expect(api.workspace).toHaveBeenCalledTimes(1);
    sync.tryAgain();
    expect(sync.status).toBe('loading');
    await tick();
    expect(ws.toLayout()).toEqual(stored);
    expect(sync.status).toBe('saved');
    await tick(10 * DEBOUNCE_MS);
    expect(api.putWorkspace).not.toHaveBeenCalled();
    expect(s.revision).toBe(4);
    sync.stop();
  });

  it('the last one closed on another device while this page is open: none here too', async () => {
    const { api, puts, elsewhere } = cp({ revision: 1, state: encode(layoutOf(L(1))) });
    const { ws, sync } = device(api);
    sync.start();
    await tick();
    expect(ws.snapshot.tabs).toHaveLength(1);
    elsewhere(NONE);
    await tick(60_000);
    window.dispatchEvent(new Event('focus'));
    await tick(1000);
    expect(ws.snapshot.tiles?.current).toBeNull();
    expect(ws.snapshot.tabs).toEqual([]);
    expect(puts).toEqual([]);
    sync.stop();
  });
});

describe('the conflict path', () => {
  it('another device wrote since: its change and this page’s both stand, written over its revision', async () => {
    const { api, puts, s, elsewhere } = cp({ revision: 1, state: V1DOC });
    const { ws, sync } = device(api);
    sync.start();
    await tick();
    // Another device opens a terminal: a workspace of its own.
    const there = decode(s.state as never);
    const opened = normalise({
      workspaces: [...there.workspaces, { id: wid(9), root: leaf(pid(9)) }],
      panes: [...there.panes, { ...tpane(9), machine_id: M }],
    }).layout;
    elsewhere(encode(opened));
    // This page closes tab_bbbb before it has read that.
    ws.close('tab_bbbb');
    await tick(10 * DEBOUNCE_MS);
    expect(puts.map((p) => p.revision)).toEqual([1, 2, 3]);
    const stored = decode(s.state as never);
    expect(stored.panes.map((p) => p.id)).toEqual(['tab_aaaa', 'tab_cccc', pid(9)]);
    expect(takes(s.state)).toBe(true);
    expect(view(ws).tabs).toEqual(['tab_aaaa', 'tab_cccc', pid(9)]);
    expect(sync.status).toBe('saved');
  });

  it('the deferred take: while the page holds, what arrives waits and the base stays; taken at the release', async () => {
    const start = normalise(layoutOf(row(L(1), L(2)))).layout;
    const { api, puts, s, elsewhere } = cp({ revision: 1, state: encode(start) });
    const ws = new FakeLayout();
    const sync = new WorkspaceSync(ws, api, U, { format: V2 });
    sync.start();
    await tick();
    // A read finds another device's change while the pointer is down.
    sync.hold(true);
    elsewhere(encode(normalise(layoutOf(row(L(1), L(2)), L(3))).layout));
    await tick(REFOCUS_MS);
    window.dispatchEvent(new Event('focus'));
    await tick(10 * DEBOUNCE_MS);
    expect(ws.adopted).toEqual([start]);
    expect(puts).toEqual([]);
    // A change here meanwhile (the drag's): not written while held.
    ws.set(normalise(layoutOf(row(L(2), L(1)))).layout);
    await tick(10 * DEBOUNCE_MS);
    expect(puts).toEqual([]);
    // Released: merged over the old base, written over the new revision.
    sync.hold(false);
    await tick(10 * DEBOUNCE_MS);
    expect(puts.map((p) => p.revision)).toEqual([2]);
    const stored = decode(s.state as never);
    expect(stored.workspaces.map((w) => panesOf(w.root))).toEqual([[pid(2), pid(1)], [pid(3)]]);
    expect(sync.status).toBe('saved');
  });

  it('a conflict while held waits too', async () => {
    const start = normalise(layoutOf(L(1))).layout;
    const { api, puts, s, elsewhere } = cp({ revision: 1, state: encode(start) });
    const ws = new FakeLayout();
    const sync = new WorkspaceSync(ws, api, U, { format: V2 });
    sync.start();
    await tick();
    elsewhere(encode(normalise(layoutOf(L(1), L(3))).layout));
    ws.set(normalise(layoutOf(L(1), L(2))).layout);
    sync.hold(true);
    await tick(DEBOUNCE_MS);
    expect(puts.map((p) => p.revision)).toEqual([1]);
    await tick(10 * DEBOUNCE_MS);
    expect(puts.map((p) => p.revision)).toEqual([1]);
    expect(ws.adopted).toEqual([start]);
    sync.hold(false);
    await tick(DEBOUNCE_MS);
    expect(puts.map((p) => p.revision)).toEqual([1, 2]);
    expect(decode(s.state as never).panes.map((p) => p.id)).toEqual([pid(1), pid(2), pid(3)]);
  });

  it('two pages open one app before either read the other: the second’s write conflicts, and the app is one pane, its frame kept on both', async () => {
    const { api, puts, s } = cp({ revision: 0, state: EMPTY_DOC });
    const APP: InventoryItem = {
      ref: { kind: 'app', id: app(1) },
      label: 'app one',
      created_at: 0,
      updated_at: 0,
      upstream: { kind: 'loopback', port: 3000, family: 'v4' },
      published: true,
      reachability: 'reachable',
    };
    const a = device(api);
    const b = device(api);
    a.sync.start();
    b.sync.start();
    await tick();
    const [ida, idb] = await Promise.all([a.ws.open(M, 'nas', APP), b.ws.open(M, 'nas', APP)]);
    const [ta, tb] = [a.ws.snapshot.tabs[0], b.ws.snapshot.tabs[0]];
    await tick(10 * DEBOUNCE_MS);
    // Both wrote over revision 0: the second was refused and merged.
    expect(puts.slice(0, 2).map((p) => p.revision)).toEqual([0, 0]);
    await tick(REFOCUS_MS);
    window.dispatchEvent(new Event('focus'));
    await tick(10 * DEBOUNCE_MS);
    const stored = decode(s.state as never);
    expect(stored.panes.map((p) => p.ref)).toEqual([app(1)]);
    expect(stored.workspaces.map((w) => panesOf(w.root))).toEqual([[ida]]);
    for (const [d, id, t] of [
      [a, ida, ta],
      [b, idb, tb],
    ] as const) {
      expect(view(d.ws).tabs).toEqual([id]);
      // The page's own frame, never one adopted without a connection.
      expect(d.ws.snapshot.tabs[0]).toBe(t);
      expect(t?.conn?.close).not.toHaveBeenCalled();
      expect(d.sync.status).toBe('saved');
    }
  });
});

describe('the refused write', () => {
  it('refused as it stands: the banner, not sent again; Try again sends it; Use the saved layout drops it', async () => {
    const start = normalise(layoutOf(L(1))).layout;
    const { api, puts, s } = cp({ revision: 1, state: encode(start) });
    const ws = new FakeLayout();
    const sync = new WorkspaceSync(ws, api, U, { format: V2 });
    sync.start();
    await tick();
    const bad = new ProblemError({ type: 'about:blank', title: 'x', status: 400, code: 'bad_request' });
    api.putWorkspace.mockRejectedValueOnce(bad);
    const changed = normalise(layoutOf(L(1), L(2))).layout;
    ws.set(changed);
    await tick(DEBOUNCE_MS);
    expect(sync.refused).toBe(true);
    expect(sync.status).toBe('unsaved');
    window.dispatchEvent(new Event('pagehide'));
    await tick(10 * DEBOUNCE_MS);
    expect(api.putWorkspace).toHaveBeenCalledTimes(1);
    sync.tryAgain();
    await tick();
    expect(api.putWorkspace).toHaveBeenCalledTimes(2);
    expect(puts.map((p) => p.revision)).toEqual([1]);
    expect(sync.refused).toBe(false);
    expect(s.revision).toBe(2);
    api.putWorkspace.mockRejectedValueOnce(bad);
    ws.set(normalise(layoutOf(L(1), L(2), L(4))).layout);
    await tick(DEBOUNCE_MS);
    expect(sync.refused).toBe(true);
    sync.useSaved();
    await tick(10 * DEBOUNCE_MS);
    expect(sync.refused).toBe(false);
    expect(ws.doc).toEqual(changed);
    expect(sync.status).toBe('saved');
    expect(api.putWorkspace).toHaveBeenCalledTimes(3);
  });

  it('a document that fails the dashboard’s own check is never sent: the banner says so', async () => {
    const start = normalise(layoutOf(L(1))).layout;
    const { api, puts } = cp({ revision: 1, state: encode(start) });
    const ws = new FakeLayout();
    const sync = new WorkspaceSync(ws, api, U, { format: V2 });
    sync.start();
    await tick();
    // What the control plane refuses: 9 leaves; weights off; one terminal in
    // two panes; one shared app under two shares; past the 32 KiB cap.
    const nine = layoutOf(
      split(
        'row',
        Array.from({ length: 9 }, (_, i) => L(i, 1111)),
      ),
    );
    const weights = layoutOf(split('row', [L(1, 5000), L(2, 4000)]));
    const twice: Layout = {
      workspaces: [{ id: wid(0), root: split('row', [L(1, 5000), L(2, 5000)]) }],
      panes: [tpane(1), { ...tpane(1), id: pid(2) }],
    };
    const shared: Layout = {
      workspaces: [{ id: wid(0), root: split('row', [L(1, 5000), L(2, 5000)]) }],
      panes: [
        {
          id: pid(1),
          machine_id: M,
          kind: 'app',
          ref: 'app_01JDX5Q0Z8K3M4N5P6R7S8T9VW',
          share_id: shareId(1),
        },
        {
          id: pid(2),
          machine_id: M,
          kind: 'app',
          ref: 'app_01JDX5Q0Z8K3M4N5P6R7S8T9VW',
          share_id: shareId(2),
        },
      ],
    };
    for (const l of [nine, weights, twice, shared]) {
      ws.set(l);
      await tick(10 * DEBOUNCE_MS);
      window.dispatchEvent(new Event('pagehide'));
      await tick();
      expect(puts).toEqual([]);
      expect(sync.refused).toBe(true);
      expect(sync.status).toBe('unsaved');
    }
    expect(V2.writable(start, 'u'.repeat(40_000), 1)).toBe(false);
  });
});

describe('a stored document is untrusted', () => {
  it('every shared vector read: normalised before it is shown, written back only as the control plane takes it', async () => {
    for (const v of vectors()) {
      const { api, puts, s } = cp({ revision: 1, state: v.state });
      const ws = new FakeLayout();
      const sync = new WorkspaceSync(ws, api, U, { format: V2 });
      sync.start();
      await tick(10 * DEBOUNCE_MS);
      expect(takes(encode(ws.doc)), v.id).toBe(true);
      expect(sync.refused, v.id).toBe(false);
      if (v.rule === 0) expect(puts, v.id).toEqual([]);
      for (const p of puts) expect(takes(p.state), v.id).toBe(true);
      expect(takes(s.state) || puts.length === 0, v.id).toBe(true);
      sync.stop();
    }
  });

  it('any state the schema takes: never throws, never writes what the control plane would refuse', async () => {
    let n = 0;
    for (let seed = 1; seed <= 120; seed++) {
      const st = randomState(rng(seed));
      if (!schemaTakes(st)) continue;
      n++;
      const { api, puts } = cp({ revision: 1, state: st });
      const ws = new FakeLayout();
      const sync = new WorkspaceSync(ws, api, U, { format: V2 });
      sync.start();
      await tick(10 * DEBOUNCE_MS);
      expect(takes(encode(ws.doc)), `seed ${seed}`).toBe(true);
      for (const p of puts) expect(takes(p.state), `seed ${seed}`).toBe(true);
      sync.stop();
    }
    expect(n).toBeGreaterThan(90);
  });

  it('a stored document the wire would not even give (a later contract’s, a hostile one) is not a crash', async () => {
    for (const junk of [
      { v: 2 },
      { v: 2, workspaces: [], panes: [], cells: [] },
      {
        v: 2,
        workspaces: [{ id: 'x' }],
        panes: [{ id: 'p' }],
        cells: [{ workspace: 7, parent: 99, weight: -1, pane: 'p' }],
      },
      { v: 3, anything: true },
    ]) {
      const { api, puts } = cp({ revision: 1, state: asState(junk) });
      const ws = new FakeLayout();
      const sync = new WorkspaceSync(ws, api, U, { format: V2 });
      sync.start();
      await tick(10 * DEBOUNCE_MS);
      for (const p of puts) expect(takes(p.state)).toBe(true);
      sync.stop();
    }
  });

  it('the largest document this build writes is within the 32 KiB cap, so a keepalive write is within its 64 KiB', () => {
    const big: Layout = normalise({
      workspaces: Array.from({ length: 20 }, (_, w) => ({
        id: `w${String(w).padStart(31, 'w')}`,
        name: 'ü'.repeat(16),
        root: split(
          'row',
          [0, 1, 2, 3, 4, 5].map((k) =>
            leaf(w * 6 + k < 50 ? `p${String(w * 6 + k).padStart(31, 'p')}` : null),
          ),
        ),
      })),
      panes: Array.from({ length: 50 }, (_, i) => ({
        id: `p${String(i).padStart(31, 'p')}`,
        machine_id: machine(i),
        kind: 'app' as const,
        ref: `app_0${String(i).padStart(25, 'Z')}`,
        share_id: shareId(i),
      })),
    }).layout;
    const st = encode(big);
    expect(st.panes).toHaveLength(50);
    expect(st.workspaces).toHaveLength(20);
    const body = JSON.stringify({ user_id: `u_${'x'.repeat(64)}`, revision: 2 ** 40, state: st });
    expect(new TextEncoder().encode(body).length).toBeLessThan(32 * 1024);
    expect(V2.writable(big, `u_${'x'.repeat(64)}`, 2 ** 40)).toBe(true);
  });
});
