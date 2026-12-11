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

// The workspace kept as version 2 (LEM_PANES on; ADR-0015 §4.5, §4.6):
// a stored version 1 migrated and written, today's view unchanged on the
// model, two devices agreeing, the conflict path, the deferred take, the
// refused write and its banner, and a stored document treated as untrusted:
// normalised, never crashing, never written back as the control plane
// would refuse it.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspacePut } from '@/api/client';
import { ProblemError } from '@/api/client';
import type {
  AppItem,
  WorkspaceResponse,
  WorkspaceState,
  WorkspaceStateV1,
  WorkspaceTabDoc,
} from '@/api/types';
import type { DashboardConfig } from '@/lib/config';
import {
  L,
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
import {
  checkRule,
  decode,
  distinctPanes,
  encode,
  leaf,
  leaves,
  panesOf,
  split,
  type Layout,
} from './layout/model';
import { migrate } from './layout/migrate';
import { normalise } from './layout/normalise';
import { Workspaces } from './workspace';
import { EMPTY_DOC } from './workspace-doc';
import { V2 } from './workspace-format';
import { DEBOUNCE_MS, REFOCUS_MS, WorkspaceSync, type SyncedDoc } from './workspace-sync';

vi.mock('./connection', () => ({
  ResourceConnection: class {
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

/** A stored document is untrusted input: the wire gives whatever it holds. */
const asState = (x: unknown): WorkspaceState => x as WorkspaceState;

/** The control plane: user u_1's document, its revision, what was written. */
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

/** A workspace that is only its model. */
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

/** A device: today's Workspace on the version-2 model, and its sync. */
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

/** Passes the control plane's checks and the wire's schema. */
const takes = (st: WorkspaceState) =>
  st.v === 2 && checkRule(st) === 0 && distinctPanes(st.panes) && schemaTakes(st);

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('LEM_PANES on: a stored version 1', () => {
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
    // The tiling's edits, on the model: a pane moved below the other.
    expect(ws.movePane('tab_bbbb', { beside: 'tab_aaaa', side: 'bottom' })).toBeNull();
    await tick(DEBOUNCE_MS);
    expect(puts.map((p) => p.revision)).toEqual([3, 4]);
    expect(decode(s.state as never).workspaces[0]?.root).toEqual(
      split('column', [leaf('tab_aaaa', 5000), leaf('tab_bbbb', 5000)]),
    );
    expect(takes(s.state)).toBe(true);
  });

  it('none stored (revision 0): nothing is written until something changes', async () => {
    const { api, puts } = cp({ revision: 0, state: EMPTY_DOC });
    const { sync } = device(api);
    sync.start();
    await tick(10 * DEBOUNCE_MS);
    expect(puts).toEqual([]);
    expect(sync.status).toBe('saved');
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

  it('a second device sees the layout the first made', async () => {
    const { api, s } = cp({ revision: 1, state: V1DOC });
    const a = device(api);
    a.sync.start();
    await tick();
    // tab_cccc, in a workspace of its own, moved below tab_aaaa.
    expect(a.ws.movePane('tab_cccc', { beside: 'tab_aaaa', side: 'bottom' })).toBeNull();
    await tick(DEBOUNCE_MS);
    expect(view(a.ws)).toEqual({
      tabs: ['tab_aaaa', 'tab_bbbb', 'tab_cccc'],
      layout: 'split',
      panes: ['tab_aaaa', 'tab_cccc'],
    });
    const b = device(api);
    b.sync.start();
    await tick();
    expect(view(b.ws)).toEqual(view(a.ws));
    expect(takes(s.state)).toBe(true);
    expect(decode(s.state as never).workspaces.map((w) => panesOf(w.root))[0]).toEqual([
      'tab_aaaa',
      'tab_cccc',
      'tab_bbbb',
    ]);
  });

  it('turned off again: the version-2 document is a later version, and the page writes nothing (unsaved)', async () => {
    const { api, puts, s } = cp({ revision: 1, state: V1DOC });
    const a = device(api);
    a.sync.start();
    await tick();
    const v2 = s.state;
    const off = new Workspaces(CFG as unknown as DashboardConfig, {} as never, {} as never, U, null);
    const sync = new WorkspaceSync(off, api, U);
    sync.start();
    await tick(10 * DEBOUNCE_MS);
    expect(sync.status).toBe('unsaved');
    expect(puts).toHaveLength(1);
    expect(s.state).toBe(v2);
  });
});

describe('LEM_PANES on: the conflict path (§4.6)', () => {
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
});

describe('LEM_PANES on: the refused write (§4.6)', () => {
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
    // Try again: sent now, stored.
    sync.tryAgain();
    await tick();
    expect(api.putWorkspace).toHaveBeenCalledTimes(2);
    expect(puts.map((p) => p.revision)).toEqual([1]);
    expect(sync.refused).toBe(false);
    expect(s.revision).toBe(2);
    // Refused again; Use the saved layout: the stored one adopted, nothing sent.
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

  it('[secure] a document that fails the dashboard’s own check is never sent: the banner says so', async () => {
    const start = normalise(layoutOf(L(1))).layout;
    const { api, puts } = cp({ revision: 1, state: encode(start) });
    const ws = new FakeLayout();
    const sync = new WorkspaceSync(ws, api, U, { format: V2 });
    sync.start();
    await tick();
    // What the control plane refuses: 9 leaves; weights off; one terminal in
    // two panes; one shared app under two shares (rule 7 by resource, stricter
    // than the control plane's); past the 32 KiB cap.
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

describe('LEM_PANES on: a stored document is untrusted (§4.4)', () => {
  it('[secure] every shared vector read: normalised before it is shown, written back only as the control plane takes it', async () => {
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

  it('[secure] any state the schema takes: never throws, never writes what the control plane would refuse', async () => {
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

  it('[secure] a stored document the wire would not even give (a later contract’s, a hostile one) is not a crash', async () => {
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

describe('LEM_PANES on: the tiling’s edits on the model (step 3)', () => {
  const app = (id: string): AppItem => ({
    ref: { kind: 'app', id },
    label: id,
    created_at: 0,
    updated_at: 0,
    upstream: { kind: 'loopback', port: 8080, family: 'v4' },
    published: true,
    reachability: 'reachable',
  });

  it('open, split and close edit the model and the view follows it; every write is taken', async () => {
    const { api, puts, s } = cp({ revision: 1, state: V1DOC });
    const { ws, sync } = device(api);
    sync.start();
    await tick();
    const first = ws.currentWorkspace;
    // No empty pane here: a new workspace after this one, made current (§4.7).
    const opened = await ws.open(M, 'alpha', app('app_01JDX5Q0Z8K3M4N5P6R7S8T9VW'));
    await tick(DEBOUNCE_MS);
    expect(ws.currentWorkspace).not.toBe(first);
    expect(ws.workspaceIds.indexOf(ws.currentWorkspace)).toBe(1);
    expect(view(ws)).toEqual({
      tabs: ['tab_aaaa', 'tab_bbbb', 'tab_cccc', opened],
      layout: 'single',
      panes: [opened, null],
    });
    expect(ws.splitPane(opened, 'right')).toBeNull();
    expect(ws.snapshot.tiles?.selected).toBe('');
    ws.close('tab_aaaa');
    await tick(DEBOUNCE_MS);
    expect(view(ws)).toEqual({
      tabs: ['tab_bbbb', 'tab_cccc', opened],
      layout: 'split',
      panes: [opened, null],
    });
    expect(decode(s.state as never).workspaces.map((w) => leaves(w.root).map((x) => x.pane))).toEqual([
      ['tab_bbbb'],
      [opened, null],
      ['tab_cccc'],
    ]);
    for (const p of puts) expect(takes(p.state)).toBe(true);
    // A reload (another page of this device) shows the same.
    const again = device(api);
    again.sync.start();
    await tick();
    // The current workspace is this page's (none kept here): the model is the same.
    expect(view(again.ws).tabs).toEqual(view(ws).tabs);
    expect(again.ws.toLayout()).toEqual(ws.toLayout());
    expect(s.state.v).toBe(2);
  });
});
