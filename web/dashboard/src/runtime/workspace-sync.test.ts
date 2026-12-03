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

// The workspace kept on the control plane (runtime/workspace-sync.ts):
// nothing written before the first read, writes debounced and sent at
// pagehide, a stale revision merged and written again, another device's
// changes adopted on focus, a failed read retried without overwriting, and
// a narrow screen leaving the layout as it is.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspacePut } from '@/api/client';
import { ProblemError } from '@/api/client';
import type { AppItem, WorkspaceResponse } from '@/api/types';
import type { DashboardConfig } from '@/lib/config';
import { Workspace } from './workspace';
import { EMPTY_DOC, mergeDocs, sanitize, type WorkspaceDoc } from './workspace-doc';
import { DEBOUNCE_MS, MAX_CONFLICTS, RETRY_MS, WorkspaceSync } from './workspace-sync';

vi.mock('./connection', () => ({
  ResourceConnection: class {
    close = vi.fn();
  },
}));
vi.mock('@lem/runtime/lem-label.js', () => ({
  resourceOrigin: async () => 'https://rexample.u.lem.test',
  originCore: async () => 'example',
}));

const t = (id: string, ref = `trm_${id}`) => ({ id, machine_id: 'm_1', kind: 'terminal' as const, ref });
const doc = (ids: string[], over: Partial<WorkspaceDoc> = {}): WorkspaceDoc => ({
  ...EMPTY_DOC,
  tabs: ids.map((i) => t(i)),
  panes: [ids[0] ?? '', ''],
  ...over,
});

/** A workspace that is only its document. */
class FakeWs {
  doc: WorkspaceDoc = EMPTY_DOC;
  adopted: WorkspaceDoc[] = [];
  private readonly ctl = new AbortController();
  readonly signal = this.ctl.signal;
  private readonly fns = new Set<() => void>();
  toDoc = () => this.doc;
  adopt = (d: WorkspaceDoc) => {
    this.adopted.push(d);
    this.set(sanitize(d));
  };
  subscribe = (fn: () => void) => {
    this.fns.add(fn);
    return () => this.fns.delete(fn);
  };
  set(d: WorkspaceDoc) {
    this.doc = d;
    for (const fn of this.fns) fn();
  }
  close() {
    this.ctl.abort();
  }
}

/** The control plane: one document, its revision, and what was asked. */
function cp(start: WorkspaceResponse = { revision: 0, state: EMPTY_DOC }) {
  const s = { revision: start.revision, state: start.state };
  const puts: { revision: number; state: WorkspaceDoc; keepalive: boolean }[] = [];
  const api = {
    workspace: vi.fn(async (): Promise<WorkspaceResponse> => ({ revision: s.revision, state: s.state })),
    putWorkspace: vi.fn(
      async (
        revision: number,
        state: WorkspaceDoc,
        opts: { keepalive?: boolean } = {},
      ): Promise<WorkspacePut> => {
        puts.push({ revision, state, keepalive: opts.keepalive === true });
        if (revision !== s.revision) return { kind: 'conflict', revision: s.revision, state: s.state };
        s.revision++;
        s.state = state;
        return { kind: 'stored', revision: s.revision };
      },
    ),
  };
  /** Another device writes. */
  const elsewhere = (state: WorkspaceDoc) => {
    s.revision++;
    s.state = state;
  };
  return { api, puts, s, elsewhere };
}

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('WorkspaceSync', () => {
  it('reads the document and adopts it; nothing is written for that', async () => {
    const { api, puts } = cp({ revision: 4, state: doc(['tab_aaaa']) });
    const ws = new FakeWs();
    const sync = new WorkspaceSync(ws, api);
    expect(sync.status).toBe('loading');
    sync.start();
    await tick();
    expect(ws.doc).toEqual(doc(['tab_aaaa']));
    expect(sync.status).toBe('saved');
    await tick(5 * DEBOUNCE_MS);
    expect(puts).toEqual([]);
  });

  it('[secure] writes nothing before the first read succeeded, so an empty page never wipes the document', async () => {
    const { api, puts, s } = cp({ revision: 7, state: doc(['tab_aaaa', 'tab_bbbb']) });
    let answer: (r: WorkspaceResponse) => void = () => {};
    api.workspace.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    const ws = new FakeWs();
    new WorkspaceSync(ws, api).start();
    // A change before the read answers (a tab opened from Home), then
    // closing it again: the page's document is empty.
    ws.set(doc(['tab_cccc']));
    ws.set(EMPTY_DOC);
    await tick(10 * DEBOUNCE_MS);
    expect(puts).toEqual([]);
    expect(s.state.tabs.map((x) => x.id)).toEqual(['tab_aaaa', 'tab_bbbb']);
    answer({ revision: 7, state: doc(['tab_aaaa', 'tab_bbbb']) });
    await tick(10 * DEBOUNCE_MS);
    expect(ws.doc.tabs.map((x) => x.id)).toEqual(['tab_aaaa', 'tab_bbbb']);
    expect(puts).toEqual([]);
  });

  it('a tab opened before the read answered is added to what is stored, not written over it', async () => {
    const { api, puts, s } = cp({ revision: 7, state: doc(['tab_aaaa']) });
    let answer: (r: WorkspaceResponse) => void = () => {};
    api.workspace.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    const ws = new FakeWs();
    new WorkspaceSync(ws, api).start();
    ws.set(doc(['tab_cccc']));
    answer({ revision: 7, state: s.state });
    await tick();
    expect(ws.doc.tabs.map((x) => x.id)).toEqual(['tab_cccc', 'tab_aaaa']);
    await tick(DEBOUNCE_MS);
    expect(puts.map((p) => [p.revision, p.state.tabs.map((x) => x.id)])).toEqual([
      [7, ['tab_cccc', 'tab_aaaa']],
    ]);
  });

  it('a read that fails: the workspace works here, unsaved, nothing is written; retried, it merges, then writes', async () => {
    const { api, puts, s } = cp({ revision: 3, state: doc(['tab_aaaa']) });
    api.workspace.mockRejectedValueOnce(new Error('offline'));
    api.workspace.mockRejectedValueOnce(
      new ProblemError({ type: 'about:blank', title: 'x', status: 503, code: 'unavailable' }),
    );
    const ws = new FakeWs();
    const sync = new WorkspaceSync(ws, api);
    sync.start();
    await tick();
    expect(sync.status).toBe('unsaved');
    ws.set(doc(['tab_cccc']));
    await tick(DEBOUNCE_MS);
    expect(puts).toEqual([]);
    await tick(RETRY_MS[0]);
    expect(api.workspace).toHaveBeenCalledTimes(2);
    expect(sync.status).toBe('unsaved');
    await tick(RETRY_MS[1]);
    expect(api.workspace).toHaveBeenCalledTimes(3);
    expect(ws.doc.tabs.map((x) => x.id)).toEqual(['tab_cccc', 'tab_aaaa']);
    await tick();
    expect(puts).toHaveLength(1);
    expect(puts[0]?.revision).toBe(3);
    expect(s.state.tabs.map((x) => x.id)).toEqual(['tab_cccc', 'tab_aaaa']);
    expect(sync.status).toBe('saved');
  });

  it('a signed-out read is not retried', async () => {
    const { api } = cp();
    api.workspace.mockRejectedValue(
      new ProblemError({ type: 'about:blank', title: 'x', status: 401, code: 'unauthenticated' }),
    );
    const sync = new WorkspaceSync(new FakeWs(), api);
    sync.start();
    await tick(10 * 60_000);
    expect(api.workspace).toHaveBeenCalledTimes(1);
  });

  it('changes are written once, DEBOUNCE_MS after the last, over the revision last known', async () => {
    const { api, puts } = cp({ revision: 2, state: EMPTY_DOC });
    const ws = new FakeWs();
    const sync = new WorkspaceSync(ws, api);
    sync.start();
    await tick();
    ws.set(doc(['tab_aaaa']));
    expect(sync.status).toBe('saving');
    await tick(DEBOUNCE_MS / 2);
    ws.set(doc(['tab_aaaa', 'tab_bbbb']));
    await tick(DEBOUNCE_MS / 2);
    ws.set(doc(['tab_aaaa', 'tab_bbbb'], { layout: 'split', panes: ['tab_aaaa', 'tab_bbbb'] }));
    await tick(DEBOUNCE_MS - 1);
    expect(puts).toEqual([]);
    await tick(1);
    expect(puts).toHaveLength(1);
    expect(puts[0]).toMatchObject({ revision: 2, keepalive: false, state: { layout: 'split' } });
    expect(sync.status).toBe('saved');
    ws.set(doc(['tab_aaaa']));
    await tick(DEBOUNCE_MS);
    expect(puts.map((p) => p.revision)).toEqual([2, 3]);
  });

  it('the page going away sends what waits at once, with keepalive', async () => {
    const { api, puts } = cp();
    const ws = new FakeWs();
    new WorkspaceSync(ws, api).start();
    await tick();
    ws.set(doc(['tab_aaaa']));
    window.dispatchEvent(new Event('pagehide'));
    await tick();
    expect(puts).toEqual([{ revision: 0, state: doc(['tab_aaaa']), keepalive: true }]);
    await tick(DEBOUNCE_MS);
    expect(puts).toHaveLength(1);
  });

  it('a stale revision: what is stored is adopted, this change made again on it, and written', async () => {
    const { api, puts, s, elsewhere } = cp({ revision: 1, state: doc(['tab_aaaa', 'tab_bbbb']) });
    const ws = new FakeWs();
    new WorkspaceSync(ws, api).start();
    await tick();
    // Another device closes b and opens d; this one opens c and closes a.
    elsewhere(doc(['tab_aaaa', 'tab_dddd']));
    ws.set(doc(['tab_bbbb', 'tab_cccc'], { layout: 'split', panes: ['tab_bbbb', 'tab_cccc'] }));
    await tick(3 * DEBOUNCE_MS);
    expect(puts.map((p) => p.revision)).toEqual([1, 2]);
    // c follows no tab that is left: it goes first.
    expect(s.state.tabs.map((x) => x.id)).toEqual(['tab_cccc', 'tab_dddd']);
    // The arrangement was this device's change: kept, less the tab gone.
    expect(s.state).toMatchObject({ layout: 'split', panes: ['', 'tab_cccc'] });
    expect(ws.doc).toEqual(s.state);
  });

  it(`conflicting more than ${MAX_CONFLICTS} times in a row, the stored document is taken as it is`, async () => {
    const { api, puts, s } = cp({ revision: 1, state: doc(['tab_aaaa']) });
    const ws = new FakeWs();
    new WorkspaceSync(ws, api).start();
    await tick();
    // Another device writes before each of this one's writes lands.
    api.putWorkspace.mockImplementation(async (revision: number) => {
      puts.push({ revision, state: EMPTY_DOC, keepalive: false });
      s.revision++;
      s.state = doc(['tab_aaaa', `tab_x${s.revision}xx`]);
      return { kind: 'conflict', revision: s.revision, state: s.state };
    });
    ws.set(doc(['tab_aaaa', 'tab_cccc']));
    await tick(10 * DEBOUNCE_MS);
    expect(puts).toHaveLength(MAX_CONFLICTS + 1);
    expect(ws.doc).toEqual(s.state);
    expect(ws.doc.tabs.map((x) => x.id)).not.toContain('tab_cccc');
  });

  it("another device's change is adopted when the window gets focus, unless a change of this page's waits", async () => {
    const { api, puts, elsewhere } = cp({ revision: 1, state: doc(['tab_aaaa']) });
    const ws = new FakeWs();
    new WorkspaceSync(ws, api).start();
    await tick();
    elsewhere(doc(['tab_aaaa', 'tab_bbbb']));
    window.dispatchEvent(new Event('focus'));
    await tick();
    expect(ws.doc.tabs.map((x) => x.id)).toEqual(['tab_aaaa', 'tab_bbbb']);
    expect(puts).toEqual([]);
    // Unchanged: nothing adopted again.
    const n = ws.adopted.length;
    window.dispatchEvent(new Event('focus'));
    await tick();
    expect(ws.adopted).toHaveLength(n);
    // A change of this page's waits: no read; the write carries it.
    elsewhere(doc(['tab_bbbb']));
    ws.set(doc(['tab_aaaa', 'tab_bbbb', 'tab_cccc']));
    const reads = api.workspace.mock.calls.length;
    window.dispatchEvent(new Event('focus'));
    await tick();
    expect(api.workspace.mock.calls.length).toBe(reads);
    await tick(DEBOUNCE_MS);
    expect(ws.doc.tabs.map((x) => x.id)).toEqual(['tab_bbbb', 'tab_cccc']);
  });

  it('stops at sign-out: nothing is read or written after', async () => {
    const { api, puts } = cp();
    const ws = new FakeWs();
    new WorkspaceSync(ws, api).start();
    await tick();
    ws.set(doc(['tab_aaaa']));
    ws.close();
    await tick(10 * DEBOUNCE_MS);
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('pagehide'));
    await tick();
    expect(puts).toEqual([]);
    expect(api.workspace).toHaveBeenCalledTimes(1);
  });
});

describe('A narrow screen writes the tabs and the focus, never the layout it cannot show', () => {
  const CFG = { cpOrigin: 'https://app.lem.test', originSuffix: 'u.lem.test', originPort: '', build: 'b' };
  const app = (id: string): AppItem => ({
    ref: { kind: 'app', id },
    label: id,
    created_at: 0,
    updated_at: 0,
    upstream: { kind: 'loopback', port: 8080, family: 'v4' },
    published: true,
    reachability: 'reachable',
  });

  it('the stored split stays split while a phone opens, shows and closes tabs', async () => {
    const stored: WorkspaceDoc = {
      v: 1,
      tabs: [t('tab_left', 'trm_l'), t('tab_rght', 'trm_r')],
      layout: 'split',
      panes: ['tab_left', 'tab_rght'],
      focus: 0,
    };
    const { api, s } = cp({ revision: 1, state: stored });
    const ws = new Workspace(CFG as unknown as DashboardConfig, {} as never, {} as never, 'u_1', null);
    ws.setNarrow(true);
    new WorkspaceSync(ws, api).start();
    await tick();
    expect(ws.snapshot.layout).toBe('split');
    // The right one, shown: the focus moves, the panes stay.
    ws.show('tab_rght');
    await tick(DEBOUNCE_MS);
    expect(s.state).toMatchObject({ layout: 'split', panes: ['tab_left', 'tab_rght'], focus: 1 });
    // A new tab goes into the focused pane; the arrangement is still split.
    await ws.open('m_1', 'alpha', app('app_n'));
    await tick(DEBOUNCE_MS);
    expect(s.state.layout).toBe('split');
    expect(s.state.tabs.map((x) => x.ref)).toEqual(['trm_l', 'trm_r', 'app_n']);
    expect(s.state.panes[0]).toBe('tab_left');
    expect(s.state.focus).toBe(1);
    ws.close(s.state.panes[1]);
    await tick(DEBOUNCE_MS);
    expect(s.state).toMatchObject({ layout: 'split', panes: ['tab_left', ''] });
  });
});

describe('mergeDocs', () => {
  it('keeps what is stored, adds the tabs opened here after the tab they follow, drops the ones closed here', () => {
    const base = doc(['tab_aaaa', 'tab_bbbb']);
    const local = doc(['tab_aaaa', 'tab_eeee', 'tab_bbbb', 'tab_ffff']);
    const remote = doc(['tab_dddd', 'tab_aaaa', 'tab_bbbb']);
    expect(mergeDocs(base, local, remote).tabs.map((x) => x.id)).toEqual([
      'tab_dddd',
      'tab_aaaa',
      'tab_eeee',
      'tab_bbbb',
      'tab_ffff',
    ]);
    expect(mergeDocs(base, doc(['tab_bbbb']), remote).tabs.map((x) => x.id)).toEqual([
      'tab_dddd',
      'tab_bbbb',
    ]);
  });

  it("takes this device's arrangement if it changed it, else the stored one", () => {
    const base = doc(['tab_aaaa', 'tab_bbbb']);
    const remote = doc(['tab_aaaa', 'tab_bbbb'], {
      layout: 'stack',
      panes: ['tab_bbbb', 'tab_aaaa'],
      focus: 1,
    });
    expect(mergeDocs(base, base, remote)).toMatchObject({ layout: 'stack', panes: ['tab_bbbb', 'tab_aaaa'] });
    const local = doc(['tab_aaaa', 'tab_bbbb'], { layout: 'split', panes: ['tab_aaaa', 'tab_bbbb'] });
    expect(mergeDocs(base, local, remote)).toMatchObject({
      layout: 'split',
      panes: ['tab_aaaa', 'tab_bbbb'],
      focus: 0,
    });
  });

  it('never more than 50 tabs', () => {
    const many = Array.from({ length: 50 }, (_, i) => `tab_${String(i).padStart(4, '0')}`);
    const merged = mergeDocs(EMPTY_DOC, doc(['tab_here']), doc(many));
    expect(merged.tabs).toHaveLength(50);
  });
});
