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
import type { AppItem, TerminalItem, WorkspaceResponse, WorkspaceStateV2 } from '@/api/types';
import type { DashboardConfig } from '@/lib/config';
import { stamp } from '@/lib/stamp';
import { Workspaces, type InventoryState } from './workspace';
import { EMPTY_DOC, MAX_TABS, mergeDocs, sanitize, type WorkspaceDoc } from './workspace-doc';
import { DEBOUNCE_MS, MAX_CONFLICTS, REFOCUS_MS, RETRY_MS, WorkspaceSync } from './workspace-sync';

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
  told: string[] = [];
  tell = (s: string) => void this.told.push(s);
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

const U = 'u_1';

/** The control plane: user u_1's document, its revision, and what was asked.
 * `answered` holds every revision it told the page (a read, a stored write,
 * a conflict); each write records whether its revision was one of them. */
function cp(start: { revision: number; state: WorkspaceDoc } = { revision: 0, state: EMPTY_DOC }) {
  const s = { revision: start.revision, state: start.state };
  const puts: { revision: number; state: WorkspaceDoc }[] = [];
  const answered = new Set<number>();
  const guessed: number[] = [];
  const users: string[] = [];
  const api = {
    workspace: vi.fn(async (): Promise<WorkspaceResponse> => {
      answered.add(s.revision);
      return { user_id: U, revision: s.revision, state: s.state };
    }),
    putWorkspace: vi.fn(
      async (userId: string, revision: number, state: WorkspaceDoc): Promise<WorkspacePut> => {
        users.push(userId);
        puts.push({ revision, state });
        if (!answered.has(revision)) guessed.push(revision);
        if (revision !== s.revision) {
          answered.add(s.revision);
          return { kind: 'conflict', userId: U, revision: s.revision, state: s.state };
        }
        s.revision++;
        s.state = state;
        answered.add(s.revision);
        return { kind: 'stored', revision: s.revision };
      },
    ),
  };
  /** Another device writes. */
  const elsewhere = (state: WorkspaceDoc) => {
    s.revision++;
    s.state = state;
  };
  return { api, puts, users, s, elsewhere, guessed };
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
    const sync = new WorkspaceSync(ws, api, U);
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
    new WorkspaceSync(ws, api, U).start();
    // A change before the read answers (a tab opened from Home), then
    // closing it again: the page's document is empty.
    ws.set(doc(['tab_cccc']));
    ws.set(EMPTY_DOC);
    await tick(10 * DEBOUNCE_MS);
    expect(puts).toEqual([]);
    expect(s.state.tabs.map((x) => x.id)).toEqual(['tab_aaaa', 'tab_bbbb']);
    answer({ user_id: U, revision: 7, state: doc(['tab_aaaa', 'tab_bbbb']) });
    await tick(10 * DEBOUNCE_MS);
    expect(ws.doc.tabs.map((x) => x.id)).toEqual(['tab_aaaa', 'tab_bbbb']);
    expect(puts).toEqual([]);
  });

  it('a tab opened before the read answered is added to what is stored, not written over it', async () => {
    const { api, puts, s } = cp({ revision: 7, state: doc(['tab_aaaa']) });
    let answer: (r: WorkspaceResponse) => void = () => {};
    api.workspace.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    const ws = new FakeWs();
    new WorkspaceSync(ws, api, U).start();
    ws.set(doc(['tab_cccc']));
    answer({ user_id: U, revision: 7, state: s.state });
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
    const sync = new WorkspaceSync(ws, api, U);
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
    const sync = new WorkspaceSync(new FakeWs(), api, U);
    sync.start();
    await tick(10 * 60_000);
    expect(api.workspace).toHaveBeenCalledTimes(1);
  });

  it('changes are written once, DEBOUNCE_MS after the last, over the revision last known', async () => {
    const { api, puts } = cp({ revision: 2, state: EMPTY_DOC });
    const ws = new FakeWs();
    const sync = new WorkspaceSync(ws, api, U);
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
    expect(puts[0]).toMatchObject({ revision: 2, state: { layout: 'split' } });
    expect(sync.status).toBe('saved');
    ws.set(doc(['tab_aaaa']));
    await tick(DEBOUNCE_MS);
    expect(puts.map((p) => p.revision)).toEqual([2, 3]);
  });

  it('the page going away sends what waits at once', async () => {
    const { api, puts } = cp();
    const ws = new FakeWs();
    new WorkspaceSync(ws, api, U).start();
    await tick();
    ws.set(doc(['tab_aaaa']));
    window.dispatchEvent(new Event('pagehide'));
    await tick();
    expect(puts).toEqual([{ revision: 0, state: doc(['tab_aaaa']) }]);
    await tick(DEBOUNCE_MS);
    expect(puts).toHaveLength(1);
  });

  it('a stale revision: what is stored is adopted, this change made again on it, and written', async () => {
    const { api, puts, s, elsewhere } = cp({ revision: 1, state: doc(['tab_aaaa', 'tab_bbbb']) });
    const ws = new FakeWs();
    new WorkspaceSync(ws, api, U).start();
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
    new WorkspaceSync(ws, api, U).start();
    await tick();
    // Another device writes before each of this one's writes lands.
    api.putWorkspace.mockImplementation(async (_u: string, revision: number) => {
      puts.push({ revision, state: EMPTY_DOC });
      s.revision++;
      s.state = doc(['tab_aaaa', `tab_x${s.revision}xx`]);
      return { kind: 'conflict', userId: U, revision: s.revision, state: s.state };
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
    new WorkspaceSync(ws, api, U).start();
    await tick();
    elsewhere(doc(['tab_aaaa', 'tab_bbbb']));
    // Focus is read on at most every REFOCUS_MS (as the inventory).
    await tick(REFOCUS_MS);
    window.dispatchEvent(new Event('focus'));
    await tick();
    expect(ws.doc.tabs.map((x) => x.id)).toEqual(['tab_aaaa', 'tab_bbbb']);
    expect(puts).toEqual([]);
    // Unchanged: nothing adopted again.
    const n = ws.adopted.length;
    await tick(REFOCUS_MS);
    window.dispatchEvent(new Event('focus'));
    await tick();
    expect(ws.adopted).toHaveLength(n);
    // A change of this page's waits: no read; the write carries it.
    await tick(REFOCUS_MS);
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
    new WorkspaceSync(ws, api, U).start();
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

  it('every write names the user', async () => {
    const { api, users } = cp();
    const ws = new FakeWs();
    new WorkspaceSync(ws, api, U).start();
    await tick();
    ws.set(doc(['tab_aaaa']));
    await tick(DEBOUNCE_MS);
    expect(users).toEqual([U]);
  });

  it('focus coming back from frames again and again reads the document at most every REFOCUS_MS', async () => {
    const { api } = cp();
    new WorkspaceSync(new FakeWs(), api, U).start();
    await tick();
    expect(api.workspace).toHaveBeenCalledTimes(1);
    // A click into a pane's frame and back, many times over.
    for (let i = 0; i < 20; i++) {
      window.dispatchEvent(new Event('focus'));
      await tick(500);
    }
    expect(api.workspace).toHaveBeenCalledTimes(1);
    await tick(REFOCUS_MS);
    for (let i = 0; i < 5; i++) window.dispatchEvent(new Event('focus'));
    await tick();
    expect(api.workspace).toHaveBeenCalledTimes(2);
  });

  it('a write refused as it stands (400) is not sent again until the workspace changes', async () => {
    const { api } = cp();
    const ws = new FakeWs();
    const sync = new WorkspaceSync(ws, api, U);
    sync.start();
    await tick();
    api.putWorkspace.mockRejectedValueOnce(
      new ProblemError({ type: 'about:blank', title: 'x', status: 400, code: 'bad_request' }),
    );
    ws.set(doc(['tab_aaaa']));
    await tick(DEBOUNCE_MS);
    expect(api.putWorkspace).toHaveBeenCalledTimes(1);
    expect(sync.status).toBe('unsaved');
    await tick(10 * 60_000);
    window.dispatchEvent(new Event('pagehide'));
    await tick();
    expect(api.putWorkspace).toHaveBeenCalledTimes(1);
    ws.set(doc(['tab_aaaa', 'tab_bbbb']));
    await tick(DEBOUNCE_MS);
    expect(api.putWorkspace).toHaveBeenCalledTimes(2);
    expect(sync.status).toBe('saved');
  });

  // ADR-0015 §4.5: this build's contract accepts a version-2 document, but
  // this build keeps version 1. Given one (a later build wrote it), the
  // page checks the version first (WorkspaceSync's `later`): it adopts and
  // merges nothing, writes nothing, and says "not saved" until a read finds
  // version 1 again.
  it('[secure] a version-2 document is never adopted, merged into or written over', async () => {
    const v2: WorkspaceStateV2 = {
      v: 2,
      workspaces: [{ id: 'ws_main_01' }],
      panes: [
        { id: 'pn_term_01', machine_id: 'm_01JDX5Q0Z8K3M4N5P6R7S8T9MC', kind: 'terminal', ref: 'trm_x' },
      ],
      cells: [{ workspace: 0, weight: 10000, pane: 'pn_term_01' }],
    };
    // The fake control plane holds this build's type: what it stores is
    // given as the wire would give it.
    const stored = v2 as unknown as WorkspaceDoc;
    // The first read finds it: nothing adopted or written, however long.
    {
      const { api, puts, s } = cp({ revision: 5, state: stored });
      const ws = new FakeWs();
      const sync = new WorkspaceSync(ws, api, U);
      sync.start();
      await tick();
      ws.set(doc(['tab_cccc']));
      await tick(10 * 60_000);
      expect(puts).toEqual([]);
      expect(ws.adopted).toEqual([]);
      expect(sync.status).toBe('unsaved');
      expect(s).toEqual({ revision: 5, state: v2 });
      sync.stop();
    }
    // Another device stores it after this page's read; a later read (focus)
    // finds it: "not saved", and this page's changes are not written.
    {
      const { api, puts, s, elsewhere } = cp({ revision: 1, state: doc(['tab_aaaa']) });
      const ws = new FakeWs();
      const sync = new WorkspaceSync(ws, api, U);
      sync.start();
      await tick();
      elsewhere(stored);
      await tick(REFOCUS_MS);
      window.dispatchEvent(new Event('focus'));
      await tick();
      expect(sync.status).toBe('unsaved');
      ws.set(doc(['tab_aaaa', 'tab_cccc']));
      await tick(10 * 60_000);
      expect(puts).toEqual([]);
      expect(ws.adopted).toEqual([doc(['tab_aaaa'])]);
      expect(s).toEqual({ revision: 2, state: v2 });
      // Back to version 1 (written by an older build): merged and written.
      elsewhere(doc(['tab_dddd']));
      window.dispatchEvent(new Event('focus'));
      await tick(DEBOUNCE_MS);
      expect(puts.map((p) => p.revision)).toEqual([3]);
      expect(sync.status).toBe('saved');
      sync.stop();
    }
    // A write conflicts with it: written once, never again.
    {
      const { api, puts, s, elsewhere } = cp({ revision: 1, state: doc(['tab_aaaa']) });
      const ws = new FakeWs();
      const sync = new WorkspaceSync(ws, api, U);
      sync.start();
      await tick();
      elsewhere(stored);
      ws.set(doc(['tab_aaaa', 'tab_cccc']));
      await tick(10 * 60_000);
      expect(puts.map((p) => p.revision)).toEqual([1]);
      expect(ws.adopted).toEqual([doc(['tab_aaaa'])]);
      expect(sync.status).toBe('unsaved');
      expect(s).toEqual({ revision: 2, state: v2 });
      sync.stop();
    }
  });

  it('a write refused as signed out (401) stops: nothing is read or written after', async () => {
    const { api } = cp();
    const ws = new FakeWs();
    new WorkspaceSync(ws, api, U).start();
    await tick();
    api.putWorkspace.mockRejectedValueOnce(
      new ProblemError({ type: 'about:blank', title: 'x', status: 401, code: 'unauthenticated' }),
    );
    ws.set(doc(['tab_aaaa']));
    await tick(DEBOUNCE_MS);
    ws.set(doc(['tab_bbbb']));
    await tick(10 * 60_000);
    window.dispatchEvent(new Event('focus'));
    await tick();
    expect(api.putWorkspace).toHaveBeenCalledTimes(1);
    expect(api.workspace).toHaveBeenCalledTimes(1);
  });

  describe('[secure] no write is ever sent over a revision the control plane did not answer', () => {
    afterEach(() => {
      Reflect.deleteProperty(document, 'visibilityState');
    });

    /** The next write waits on the network until `release()`. */
    function hold(api: ReturnType<typeof cp>['api']) {
      const h = { release: () => {} };
      const real = api.putWorkspace.getMockImplementation();
      api.putWorkspace.mockImplementationOnce(async (...a: Parameters<typeof api.putWorkspace>) => {
        await new Promise<void>((r) => (h.release = r));
        if (real === undefined) throw new Error('no implementation');
        return real(...a);
      });
      return h;
    }

    it("hidden while a write is under way that then conflicts: another device's tab is merged, never written over", async () => {
      const { api, puts, s, guessed, elsewhere } = cp({ revision: 3, state: doc(['tab_aaaa']) });
      const ws = new FakeWs();
      new WorkspaceSync(ws, api, U).start();
      await tick();
      const w = hold(api);
      ws.set(doc(['tab_aaaa', 'tab_bbbb']));
      await tick(DEBOUNCE_MS); // the write over 3 is under way
      // Another device opens x (revision 4) before that write lands.
      elsewhere(doc(['tab_aaaa', 'tab_xxxx']));
      // A change here, then the page is hidden.
      ws.set(doc(['tab_aaaa', 'tab_bbbb', 'tab_cccc']));
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      await tick();
      expect(puts).toEqual([]); // nothing is sent while the write is under way
      w.release(); // it answers 409 with revision 4
      await tick();
      expect(guessed).toEqual([]);
      expect(puts.map((p) => p.revision)).toEqual([3, 4]);
      // x is kept, and so is everything opened here.
      expect(s.state.tabs.map((x) => x.id).sort()).toEqual(['tab_aaaa', 'tab_bbbb', 'tab_cccc', 'tab_xxxx']);
      expect(ws.doc).toEqual(s.state);
    });

    it('hidden while a write is under way: what changed meanwhile is written the moment it answers, if the page lives on', async () => {
      const { api, puts, s, guessed } = cp({ revision: 3, state: EMPTY_DOC });
      const ws = new FakeWs();
      const sync = new WorkspaceSync(ws, api, U);
      sync.start();
      await tick();
      const w = hold(api);
      ws.set(doc(['tab_aaaa']));
      await tick(DEBOUNCE_MS);
      ws.set(doc(['tab_aaaa', 'tab_bbbb']));
      window.dispatchEvent(new Event('pagehide'));
      await tick();
      expect(puts).toEqual([]);
      w.release(); // stored as 4
      await tick(); // not a debounce later
      expect(guessed).toEqual([]);
      expect(puts).toEqual([
        { revision: 3, state: doc(['tab_aaaa']) },
        { revision: 4, state: doc(['tab_aaaa', 'tab_bbbb']) },
      ]);
      expect(s).toMatchObject({ revision: 5, state: doc(['tab_aaaa', 'tab_bbbb']) });
      expect(sync.status).toBe('saved');
    });

    it('hidden while the document is being read: what waits is written over the revision that read answers', async () => {
      const { api, puts, guessed, elsewhere } = cp({ revision: 1, state: doc(['tab_aaaa']) });
      const ws = new FakeWs();
      new WorkspaceSync(ws, api, U).start();
      await tick();
      // Another device writes; focus reads again, and that read is slow.
      elsewhere(doc(['tab_aaaa', 'tab_xxxx']));
      let answer: () => void = () => {};
      const real = api.workspace.getMockImplementation();
      api.workspace.mockImplementationOnce(async () => {
        await new Promise<void>((r) => (answer = r));
        if (real === undefined) throw new Error('no implementation');
        return real();
      });
      await tick(REFOCUS_MS);
      window.dispatchEvent(new Event('focus'));
      await tick();
      ws.set(doc(['tab_aaaa', 'tab_cccc']));
      window.dispatchEvent(new Event('pagehide'));
      await tick();
      expect(puts).toEqual([]);
      answer();
      await tick();
      expect(guessed).toEqual([]);
      expect(puts.map((p) => p.revision)).toEqual([2]);
      expect(puts[0]?.state.tabs.map((x) => x.id).sort()).toEqual(['tab_aaaa', 'tab_cccc', 'tab_xxxx']);
    });
  });

  it('a merge that cannot fit a tab opened here says so', async () => {
    const many = Array.from({ length: MAX_TABS }, (_, i) => `tab_${String(i).padStart(4, '0')}`);
    const { api, elsewhere } = cp({ revision: 1, state: EMPTY_DOC });
    const ws = new FakeWs();
    new WorkspaceSync(ws, api, U).start();
    await tick();
    elsewhere(doc(many));
    ws.set(doc(['tab_here']));
    await tick(3 * DEBOUNCE_MS);
    expect(ws.doc.tabs).toHaveLength(MAX_TABS);
    expect(ws.told).toHaveLength(1);
    expect(ws.told[0]).toContain('did not fit');
  });
});

describe('[secure] The document is bound to this page’s user', () => {
  it('[secure] a read answered for another user is never adopted, nothing is written, and the page is told', async () => {
    const { api, puts } = cp({ revision: 2, state: doc(['tab_aaaa']) });
    api.workspace.mockResolvedValueOnce({ user_id: 'u_2', revision: 9, state: doc(['tab_bbbb']) });
    const ws = new FakeWs();
    const ended = vi.fn();
    new WorkspaceSync(ws, api, U, { onForeign: ended }).start();
    await tick();
    expect(ws.adopted).toEqual([]);
    expect(ended).toHaveBeenCalledTimes(1);
    ws.set(doc(['tab_cccc']));
    await tick(10 * DEBOUNCE_MS);
    window.dispatchEvent(new Event('pagehide'));
    await tick(REFOCUS_MS);
    window.dispatchEvent(new Event('focus'));
    await tick();
    expect(puts).toEqual([]);
    expect(api.workspace).toHaveBeenCalledTimes(1);
  });

  it('[secure] a later read for another user (the session changed hands) is not adopted', async () => {
    const { api, puts } = cp({ revision: 2, state: doc(['tab_aaaa']) });
    const ws = new FakeWs();
    const ended = vi.fn();
    new WorkspaceSync(ws, api, U, { onForeign: ended }).start();
    await tick();
    const n = ws.adopted.length;
    api.workspace.mockResolvedValueOnce({ user_id: 'u_2', revision: 9, state: doc(['tab_bbbb']) });
    await tick(REFOCUS_MS);
    window.dispatchEvent(new Event('focus'));
    await tick();
    expect(ws.adopted).toHaveLength(n);
    expect(ws.doc.tabs.map((x) => x.id)).toEqual(['tab_aaaa']);
    expect(ended).toHaveBeenCalledTimes(1);
    ws.set(doc([]));
    await tick(10 * DEBOUNCE_MS);
    expect(puts).toEqual([]);
  });

  it('[secure] a conflict answered for another user is not adopted or merged into', async () => {
    const { api, puts, elsewhere } = cp({ revision: 2, state: doc(['tab_aaaa']) });
    const ws = new FakeWs();
    const ended = vi.fn();
    new WorkspaceSync(ws, api, U, { onForeign: ended }).start();
    await tick();
    const n = ws.adopted.length;
    elsewhere(doc(['tab_bbbb']));
    api.putWorkspace.mockResolvedValueOnce({
      kind: 'conflict',
      userId: 'u_2',
      revision: 3,
      state: doc(['tab_bbbb']),
    });
    ws.set(doc(['tab_aaaa', 'tab_cccc']));
    await tick(10 * DEBOUNCE_MS);
    expect(ws.adopted).toHaveLength(n);
    expect(ended).toHaveBeenCalledTimes(1);
    expect(puts).toEqual([]);
  });

  it('[secure] a write refused as for another user (user_mismatch) ends it here', async () => {
    const { api } = cp();
    const ws = new FakeWs();
    const ended = vi.fn();
    new WorkspaceSync(ws, api, U, { onForeign: ended }).start();
    await tick();
    api.putWorkspace.mockRejectedValueOnce(
      new ProblemError({ type: 'about:blank', title: 'x', status: 403, code: 'user_mismatch' }),
    );
    ws.set(doc(['tab_aaaa']));
    await tick(DEBOUNCE_MS);
    expect(ended).toHaveBeenCalledTimes(1);
    ws.set(doc(['tab_bbbb']));
    await tick(10 * 60_000);
    expect(api.putWorkspace).toHaveBeenCalledTimes(1);
  });
});

describe('A tab another device opened is never dropped on an older inventory read', () => {
  const CFG = { cpOrigin: 'https://app.lem.test', originSuffix: 'u.lem.test', originPort: '', build: 'b' };
  const term = (id: string): TerminalItem => ({
    ref: { kind: 'terminal', id },
    label: id,
    created_at: 0,
    updated_at: 0,
    state: 'running',
    attached: 0,
  });
  const ALPHA = {
    machine_id: 'm_1',
    alias: 'alpha',
    status: 'active',
    online: true,
    key_version: 1,
  } as const;
  /** The inventory, read now: m_1 listing these terminals. */
  const read = (ids: string[]): InventoryState => ({
    machines: { state: 'ok', value: [ALPHA] },
    resources: {
      m_1: {
        state: 'ok',
        value: { machine_id: 'm_1', state_id: 's', seq: 1, resources: ids.map(term), unknown: [] },
      },
    },
    machinesRead: stamp(),
    read: { m_1: stamp() },
  });

  it('adopted on focus after the last read: kept, not written away; a fresh read without it drops it and that is written', async () => {
    const { api, puts, s, elsewhere } = cp({
      revision: 1,
      state: doc(['tab_aaaa'], { tabs: [t('tab_aaaa', 'trm_a')] }),
    });
    const ws = new Workspaces(CFG as unknown as DashboardConfig, {} as never, {} as never, U, null, {
      panes: false,
    });
    const asked: (string | null)[] = [];
    ws.setRefetch((m) => asked.push(m));
    ws.reconcile(read(['trm_a'])); // read before trm_t existed
    new WorkspaceSync(ws, api, U).start();
    await tick();
    // Another device opens a new terminal trm_t and writes.
    elsewhere({ ...s.state, tabs: [t('tab_aaaa', 'trm_a'), t('tab_tttt', 'trm_t')] });
    await tick(REFOCUS_MS);
    window.dispatchEvent(new Event('focus'));
    await tick(10 * DEBOUNCE_MS);
    expect(ws.snapshot.tabs.map((x) => x.ref.id)).toEqual(['trm_a', 'trm_t']);
    expect(puts).toEqual([]);
    expect(asked).toEqual(['m_1']);
    // The read asked for lists it: confirmed, nothing written.
    ws.reconcile(read(['trm_a', 'trm_t']));
    await tick(10 * DEBOUNCE_MS);
    expect(puts).toEqual([]);
    // Ended later (a fresh read without it): dropped, and that is written.
    ws.reconcile(read(['trm_a']));
    await tick(DEBOUNCE_MS);
    expect(s.state.tabs.map((x) => x.ref)).toEqual(['trm_a']);
  });

  it('on the conflict path too: merged in, kept on the older read, written with it', async () => {
    const { api, puts, s, elsewhere } = cp({
      revision: 1,
      state: { ...EMPTY_DOC, tabs: [t('tab_aaaa', 'trm_a')] },
    });
    const ws = new Workspaces(CFG as unknown as DashboardConfig, {} as never, {} as never, U, null, {
      panes: false,
    });
    ws.setRefetch(() => {});
    ws.reconcile(read(['trm_a']));
    new WorkspaceSync(ws, api, U).start();
    await tick();
    // Another device adds trm_t; this one, not having read that, changes the layout.
    elsewhere({ ...s.state, tabs: [t('tab_aaaa', 'trm_a'), t('tab_tttt', 'trm_t')] });
    ws.setLayout('split');
    await tick(10 * DEBOUNCE_MS);
    expect(puts.map((p) => p.revision)).toEqual([1, 2]);
    expect(s.state.tabs.map((x) => x.ref)).toEqual(['trm_a', 'trm_t']);
    expect(s.state.layout).toBe('split');
    expect(ws.snapshot.tabs.map((x) => x.ref.id)).toEqual(['trm_a', 'trm_t']);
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
    const ws = new Workspaces(CFG as unknown as DashboardConfig, {} as never, {} as never, 'u_1', null, {
      panes: false,
    });
    ws.setNarrow(true);
    new WorkspaceSync(ws, api, U).start();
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
