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

import { BrowsersIcon, CopyIcon, PlusIcon, TerminalIcon } from '@phosphor-icons/react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppItem, InventoryItem, MachineSummary, TerminalItem } from '@/api/types';
import { useDialogs } from '@/components/dialogs/controller';
import { useLem } from '@/app-context';
import { useChromeAway, WorkspaceView } from '@/components/WorkspaceView';
import type { DashboardConfig } from '@/lib/config';
import type { CreateOutcome } from '@/components/dialogs/create';
import type { ConnSnapshot } from '@/runtime/connection';
import { railKey } from '@/runtime/persist';
import type { WorkspaceDoc } from '@/runtime/workspace-doc';
import { FULL_NOTICE, Workspaces, WorkspaceFull, type Tab } from '@/runtime/workspace';
import { SharingStore } from '@/lib/share-store';
import { ToastStore } from '@/lib/toasts';
import { GIVE_MS, HUSH_MS, LAND_MS, POLL_MS, SWALLOW_MS } from '@/runtime/focus-guard';
import { leaf, split, type Layout } from '@/runtime/layout/model';
import { L, layoutOf, machine as mid, pid, row, col, wid } from '@/test-layout';
import { navigate, WORKSPACES_PATH } from '@/lib/router';
import { viewKey } from '@/runtime/persist';
import { WorkspaceList } from './WorkspaceList';
import { ARM_MS as STILL_ARM_MS } from './StillLoading';
import { FrameHost } from '@/runtime/frame-host';
import { COMPACT_QUERY, resetKeyboardState } from '@/lib/viewport';
import { list, machine, renderSignedIn } from '@/test-utils';
import { share } from '@/test-sharing';
import type { Api } from '@/api/client';
import { useSyncExternalStore, type ReactNode } from 'react';

// The connection is faked: it mounts its frame where it is started, and its
// state is set by the test. `made` lists the resource of each one made.
const { FakeConn, made, create } = vi.hoisted(() => {
  const made: string[] = [];
  class FakeConn {
    snapshot: ConnSnapshot = {
      status: 'open',
      path: 'direct',
      transport: 'auto',
      reconnectsLeft: 3,
      detail: '',
    };
    private readonly fns = new Set<() => void>();
    private readonly host: {
      el: HTMLElement;
      post?: (m: { v: 1; t: 'init' } & Record<string, unknown>) => void;
      reload?: () => void;
    };
    constructor(d: {
      host: {
        el: HTMLElement;
        post?: (m: { v: 1; t: 'init' } & Record<string, unknown>) => void;
        reload?: () => void;
      };
      resource: { ref: { id: string } };
    }) {
      this.host = d.host;
      made.push(d.resource.ref.id);
    }
    subscribe(fn: () => void) {
      this.fns.add(fn);
      return () => this.fns.delete(fn);
    }
    set(p: Partial<ConnSnapshot>) {
      this.snapshot = { ...this.snapshot, ...p };
      for (const fn of this.fns) fn();
    }
    start = vi.fn(async (parent: HTMLElement) => {
      parent.appendChild(this.host.el);
      // The frame's init, as the connection sends it once the frame is up: a
      // give waits for it (FrameHost.focus).
      this.host.post?.({
        v: 1,
        t: 'init',
        kind: 'terminal',
        user_id: 'u_1',
        machine_id: 'm',
        resource_id: 'r',
      });
    });
    close = vi.fn();
    reconnect = vi.fn(async () => {});
    // The "Still loading" Reload (ResourceConnection.reloadFrame): the frame
    // in a new element (FrameHost.reload), and its init once up.
    reloadFrame = vi.fn(async () => {
      this.host.reload?.();
      this.host.post?.({ v: 1, t: 'init', kind: 'app', user_id: 'u_1', machine_id: 'm', resource_id: 'r' });
    });
  }
  // terminal.create, as the dialogs' create path runs it.
  const create = vi.fn<(machineId: string, doc: { kind: string; args: unknown }) => Promise<CreateOutcome>>();
  return { FakeConn, made, create };
});
vi.mock('@/runtime/connection', () => ({ ResourceConnection: FakeConn }));
vi.mock('@/components/dialogs/create', () => ({ useCreateResource: () => create }));
vi.mock('@lem/runtime/lem-label.js', () => ({
  resourceOrigin: async () => 'https://rexample.u.lem.test',
  originCore: async () => 'example',
}));

const CFG = { cpOrigin: 'https://app.lem.test', originSuffix: 'u.lem.test', originPort: '', build: 'b' };

const ALPHA = machine('m_a', 'alpha');
/** alpha under a machine ID of the minted form, as version 2 keeps. */
const MINTED = machine('m_01JDX5Q0Z8K3M4N5P6R7S8T9MA', 'alpha');
const term = (id: string, label: string, state: TerminalItem['state'] = 'running'): TerminalItem => ({
  ref: { kind: 'terminal', id },
  label,
  created_at: 0,
  updated_at: 0,
  state,
  attached: 0,
});
const SHELL = term('trm_1', 'shell');
const BUILD = term('trm_2', 'build');
const OLD = term('trm_3', 'old', 'exited');
const NEXT = term('trm_4', 'next');
const WEB: AppItem = {
  ref: { kind: 'app', id: 'app_1' },
  label: 'web',
  created_at: 0,
  updated_at: 0,
  upstream: { kind: 'loopback', port: 8080, family: 'v4' },
  published: true,
  reachability: 'reachable',
};

/** What the dialog controller has open, as JSON. */
function Current() {
  const { current } = useDialogs();
  return <output data-testid="dialog">{JSON.stringify(current)}</output>;
}
const current = (): unknown => JSON.parse(screen.getByTestId('dialog').textContent ?? 'null');

/** The workspace over `machines()` (read at each reload), each listing
 * `items` unless `lists` has its own. */
function setup(
  items: InventoryItem[] = [SHELL, BUILD, OLD, WEB],
  machines: () => MachineSummary[] = () => [ALPHA],
  lists: Record<string, InventoryItem[]> = {},
) {
  const ws = new Workspaces(CFG as unknown as DashboardConfig, {} as never, {} as never, 'u_1');
  if (stored !== null) ws.adopt(stored);
  const r = renderSignedIn(
    <>
      <WorkspaceView visible />
      <Current />
    </>,
    {
      api: {
        machines: async () => ({ machines: machines() }),
        resources: async (id: string) => list(id, lists[id] ?? items),
      },
      lem: { workspace: ws },
    },
  );
  return { ...r, ws };
}

async function open(ws: Workspaces, item: InventoryItem, m: MachineSummary = ALPHA): Promise<Tab> {
  let id = '';
  await act(async () => {
    id = await ws.open(m.machine_id, m.alias, item);
  });
  const tab = ws.snapshot.tabs.find((t) => t.id === id);
  if (tab === undefined) throw new Error('no tab');
  return tab;
}

const fake = (tab: Tab | undefined) => tab?.conn as unknown as InstanceType<typeof FakeConn>;
/** The tab's frame element. */
const el = (t: Tab): HTMLIFrameElement => {
  if (t.host === null) throw new Error('no frame');
  return t.host.el;
};
const slots = () => screen.getAllByTestId(/^slot-/);
const classes = (el: Element) => el.className.split(/\s+/);
/** Where an element is in the panes' grid (runtime/layout/place.ts): row, column. */
const area = (el: HTMLElement) => [el.style.gridRow, el.style.gridColumn];

/** The document the control plane has for u_1, adopted by the next setup. */
let stored: WorkspaceDoc | null = null;

beforeEach(() => {
  stored = null;
  localStorage.clear();
  made.length = 0;
  create.mockReset();
  history.replaceState(null, '', '/workspace');
});

/** The workspace u_1 has on the control plane (tab i's ID is `tab_000i`),
 * on ALPHA unless said; panes by tab index. */
function keep(
  tabs: { item: InventoryItem; machine?: MachineSummary }[],
  rest: { layout?: WorkspaceDoc['layout']; panes?: [number | null, number | null]; focus?: 0 | 1 } = {},
): void {
  const id = (i: number | null) => (i === null ? '' : `tab_000${i}`);
  const [p0, p1] = rest.panes ?? [0, null];
  stored = {
    v: 1,
    tabs: tabs.map(({ item, machine: m = ALPHA }, i) =>
      item.ref.kind === 'app'
        ? { id: id(i), machine_id: m.machine_id, kind: 'app', ref: item.ref.id }
        : { id: id(i), machine_id: m.machine_id, kind: 'terminal', ref: item.ref.id },
    ),
    layout: rest.layout ?? 'single',
    panes: [id(p0), id(p1)],
    focus: rest.focus ?? 0,
  };
}
const status = (id: string) => screen.getByTestId(`tab-${id}`).getAttribute('data-status');
afterEach(cleanup);

describe('Workspace', () => {
  it('empty: says so and offers a terminal, an app and the picker', async () => {
    setup();
    await screen.findByRole('list', { name: 'alpha' });
    const region = screen.getByRole('region', { name: 'Workspace' });
    expect(within(region).getByText('Nothing open yet')).toBeTruthy();
    expect(screen.getByTestId('workspace-status').className).toContain('hidden');
    fireEvent.click(within(region).getAllByRole('button', { name: 'New terminal' })[0] as HTMLElement);
    expect(current()).toEqual({ kind: 'terminal' });
    fireEvent.click(within(region).getAllByRole('button', { name: 'Connect app' })[0] as HTMLElement);
    expect(current()).toEqual({ kind: 'app' });
    fireEvent.click(screen.getByRole('button', { name: 'Add to workspace' }));
    expect(current()).toEqual({ kind: 'add' });
  });

  it('cycles the layout by placing the slots, never moving them', async () => {
    const { ws } = setup();
    const a = await open(ws, SHELL);
    const b = await open(ws, WEB);
    const before = slots();
    expect(before.map((s) => s.dataset.testid)).toEqual(['slot-trm_1', 'slot-app_1']);
    for (const t of [a, b])
      expect(el(t).parentElement?.parentElement).toBe(before[ws.snapshot.tabs.indexOf(t)]);
    const grid = screen.getByTestId('panes');
    const removed: Node[] = [];
    const watch = new MutationObserver((rs) => rs.forEach((r) => removed.push(...r.removedNodes)));
    watch.observe(grid, { childList: true, subtree: true });
    const [sa, sb] = before as [HTMLElement, HTMLElement];

    // One pane: the tab shown last; the other is hidden.
    // Today's grids, drawn from the tree: one pane a column of head and body.
    expect(grid.style.gridTemplateColumns).toBe('minmax(0, 10000fr)');
    expect(grid.style.gridTemplateRows).toBe('auto minmax(0, 10000fr)');
    expect(area(sb)).toEqual(['2 / 3', '1 / 2']);
    expect(classes(sa)).toContain('hidden');

    fireEvent.click(screen.getByRole('button', { name: /^Split/ }));
    expect(ws.snapshot.layout).toBe('split');
    expect(grid.style.gridTemplateColumns).toBe('minmax(0, 5000fr) minmax(0, 5000fr)');
    expect(classes(grid)).toContain('gap-x-3');
    fireEvent.click(screen.getByRole('button', { name: 'Right pane: choose to open tabs here' }));
    expect(
      screen.getByRole('button', { name: 'Right pane (tabs open here)' }).getAttribute('aria-pressed'),
    ).toBe('true');
    fireEvent.click(within(screen.getByTestId('tab-trm_1')).getAllByRole('button')[0] as HTMLElement);
    expect(ws.snapshot.panes).toEqual([b.id, a.id]);
    expect(area(sb)).toEqual(['2 / 3', '1 / 2']);
    expect(area(sa)).toEqual(['2 / 3', '2 / 3']);

    fireEvent.click(screen.getByRole('button', { name: /^Stack/ }));
    expect(ws.snapshot.layout).toBe('stack');
    expect(grid.style.gridTemplateColumns).toBe('minmax(0, 10000fr)');
    expect(grid.style.gridTemplateRows).toBe('auto minmax(0, 5000fr) auto minmax(0, 5000fr)');
    expect(screen.getByRole('button', { name: 'Bottom pane (tabs open here)' })).toBeTruthy();
    expect(area(sb)).toEqual(['2 / 3', '1 / 2']);
    expect(area(sa)).toEqual(['4 / 5', '1 / 2']);
    // The lower head keeps today's gap above it.
    const heads = [screen.getByTestId('pane-top-0'), screen.getByTestId('pane-top-1')];
    expect(heads.map((h) => h.style.gridRow)).toEqual(['1', '3']);
    expect(classes(heads[0] as HTMLElement)).not.toContain('mt-3');
    expect(classes(heads[1] as HTMLElement)).toContain('mt-3');

    // Back to one pane: the focused (bottom) pane's tab stays.
    fireEvent.click(screen.getByRole('button', { name: /^Single pane \(layout now/ }));
    expect(ws.snapshot).toMatchObject({ layout: 'single', panes: [a.id, null] });
    expect(area(sa)).toEqual(['2 / 3', '1 / 2']);
    expect(classes(sb)).toContain('hidden');

    // Full screen: the tab alone, then back.
    fireEvent.click(screen.getByRole('button', { name: 'Full screen: shell' }));
    const region = screen.getByRole('region', { name: 'Workspace' });
    expect(region.dataset.full).toBe('page');
    expect(screen.getByTestId('workspace-status').className).toContain('hidden');
    fireEvent.click(screen.getByRole('button', { name: 'Exit full screen: shell on alpha' }));
    expect(region.dataset.full).toBeUndefined();

    await act(async () => {});
    watch.disconnect();
    expect(removed.filter((n) => n === sa || n === sb || n === el(a) || n === el(b))).toEqual([]);
    expect(slots()).toEqual([sa, sb]);
    expect(el(a).parentElement?.parentElement).toBe(sa);
    expect(el(b).parentElement?.parentElement).toBe(sb);
    expect(fake(a).start).toHaveBeenCalledTimes(1);
    expect(fake(b).start).toHaveBeenCalledTimes(1);
  });

  it("the pane head's buttons open the connection, rename and resource dialogs", async () => {
    const { ws } = setup();
    const a = await open(ws, SHELL);
    const chip = screen.getByRole('button', { name: 'Connection: shell' });
    expect(chip.textContent).toBe('Connected · direct');
    // More is a menu: Rename… and Details, the first focused; Escape closes
    // it back to its button.
    const more = screen.getByRole('button', { name: 'More: shell' });
    expect(more.getAttribute('aria-haspopup')).toBe('menu');
    fireEvent.click(more);
    expect(more.getAttribute('aria-expanded')).toBe('true');
    const menu = screen.getByRole('menu', { name: 'More: shell' });
    const items = within(menu).getAllByRole('menuitem');
    expect(items.map((i) => i.textContent)).toEqual(['Rename…', 'Details']);
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(more);
    expect(current()).toBeNull();
    fireEvent.click(more);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename…' }));
    expect(current()).toEqual({ kind: 'rename', machineId: 'm_a', ref: SHELL.ref });
    fireEvent.click(more);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Details' }));
    expect(current()).toEqual({ kind: 'resource', machineId: 'm_a', ref: SHELL.ref });
    fireEvent.click(chip);
    expect(current()).toEqual({ kind: 'connection', tabId: a.id });
    const dialog = await screen.findByRole('dialog', { name: 'Connection' });
    expect(within(dialog).getByRole('button', { name: 'Relay only' })).toBeTruthy();
    // The pane head itself no longer carries them.
    expect(screen.getAllByRole('button', { name: 'Relay only' })).toHaveLength(1);
  });

  it('the status bar says how the focused pane is connected, and opens its connection', async () => {
    const { ws } = setup();
    const a = await open(ws, SHELL);
    const bar = screen.getByTestId('workspace-status');
    expect(bar.className).not.toContain('hidden');
    expect(bar.textContent).toContain('shell on alpha: Connected directly');
    expect(bar.textContent).toContain('Closing a tab does not stop what runs in it.');
    act(() => fake(a).set({ path: 'relay', transport: 'relay', detail: 'Direct only: no.' }));
    expect(bar.textContent).toContain(
      'shell on alpha: Connected through the relay (relay only) · Direct only: no.',
    );
    fireEvent.click(within(bar).getByRole('button', { name: /^shell on alpha/ }));
    expect(current()).toEqual({ kind: 'connection', tabId: a.id });
  });

  it('the rail lists what can be opened by machine, marks the open ones, and opens one here', async () => {
    const { ws } = setup();
    const rail = screen.getByRole('complementary', { name: 'Resources' });
    const group = await within(rail).findByRole('list', { name: 'alpha' });
    // The exited terminal is not listed: nothing of it can be opened.
    expect(
      within(group)
        .getAllByRole('button')
        .map((b) => b.textContent?.split(',')[0]?.trim()),
    ).toEqual([
      expect.stringContaining('shell'),
      expect.stringContaining('build'),
      expect.stringContaining('web'),
    ]);
    expect(within(rail).queryByRole('button', { name: /^old/ })).toBeNull();
    expect(
      within(group)
        .getAllByRole('button')
        .every((b) => !(b as HTMLButtonElement).disabled),
    ).toBe(true);

    await act(async () => {
      fireEvent.click(within(group).getByRole('button', { name: /^web/ }));
    });
    await waitFor(() => expect(ws.snapshot.tabs.map((t) => t.ref.id)).toEqual(['app_1']));
    expect(within(group).getByRole('button', { name: /^web/ }).textContent).toContain('open in a tab');
    expect(within(group).getByRole('button', { name: /^shell/ }).textContent).not.toContain('open in a tab');
    expect(location.pathname).toBe('/workspace');
  });

  it("the rail: an offline machine's resources, and a machine with nothing to open, are not listed", async () => {
    const DOWN = machine('m_d', 'down', { online: false });
    const IDLE = machine('m_i', 'idle');
    const { store } = setup([SHELL], () => [DOWN, ALPHA, IDLE], {
      m_d: [term('trm_9', 'stale'), { ...WEB, ref: { kind: 'app', id: 'app_9' }, label: 'old web' }],
      m_i: [term('trm_8', 'done', 'exited'), { ...WEB, ref: { kind: 'app', id: 'app_8' }, published: false }],
    });
    const rail = screen.getByRole('complementary', { name: 'Resources' });
    await within(rail).findByRole('list', { name: 'alpha' });
    await waitFor(() => expect(store.getSnapshot().loading).toBe(false));
    expect(
      within(rail)
        .getAllByRole('list')
        .map((l) => l.getAttribute('aria-label')),
    ).toEqual(['alpha']);
    expect(within(rail).getAllByRole('listitem')).toHaveLength(1);
    expect(within(rail).queryByText(/stale|old web|done/)).toBeNull();
  });

  it('the rail with nothing that can be opened says so, apart from having nothing at all', async () => {
    const DOWN = machine('m_d', 'down', { online: false });
    setup([OLD], () => [ALPHA, DOWN], { m_d: [term('trm_9', 'stale')] });
    const rail = screen.getByRole('complementary', { name: 'Resources' });
    expect(await within(rail).findByText('Nothing running to open.')).toBeTruthy();
    expect(within(rail).queryByRole('list')).toBeNull();
    cleanup();
    setup([], () => [ALPHA]);
    const empty = screen.getByRole('complementary', { name: 'Resources' });
    expect(await within(empty).findByText('No terminals or apps yet.')).toBeTruthy();
  });

  it('an open tab is left as it is when its machine reports offline', async () => {
    let online = true;
    const { ws, store } = setup([SHELL], () => [{ ...ALPHA, online }]);
    const a = await open(ws, SHELL);
    const rail = screen.getByRole('complementary', { name: 'Resources' });
    await within(rail).findByRole('list', { name: 'alpha' });
    online = false;
    await act(async () => {
      await store.reload();
    });
    // The rail follows the machine: nothing on it can be opened now, its
    // open terminal included (its tab says what there is to say)…
    await waitFor(() => expect(within(rail).queryByRole('button', { name: /^shell/ })).toBeNull());
    expect(within(rail).getByText('Nothing running to open.')).toBeTruthy();
    // … the tab, its pane and its connection do not: a direct connection
    // outlives the machine's control channel.
    expect(ws.snapshot.tabs.map((t) => t.id)).toEqual([a.id]);
    expect(fake(a).close).not.toHaveBeenCalled();
    const tab = screen.getByTestId('tab-trm_1');
    expect(tab.getAttribute('data-status')).toBe('open');
    expect(tab.querySelector('.bg-green-600')).not.toBeNull();
    expect(screen.getByTestId('slot-trm_1').contains(el(a))).toBe(true);
    expect(screen.getByRole('button', { name: 'Connection: shell' }).textContent).toBe('Connected · direct');
  });

  it('the rail toggle hides the rail and is remembered, with the workspace', async () => {
    setup();
    await screen.findByRole('list', { name: 'alpha' });
    const toggle = screen.getByRole('button', { name: 'Resources' });
    const rail = screen.getByRole('complementary', { name: 'Resources' });
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(classes(rail)).not.toContain('hidden');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(classes(rail)).toContain('hidden');
    expect(localStorage.getItem(railKey('u_1'))).toBe('hidden');
    cleanup();
    setup();
    await screen.findByRole('list', { name: 'alpha' });
    expect(screen.getByRole('button', { name: 'Resources' }).getAttribute('aria-pressed')).toBe('false');
  });

  it('a storage that throws leaves the rail shown', async () => {
    const spy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError');
    });
    setup();
    await screen.findByRole('list', { name: 'alpha' });
    expect(screen.getByRole('button', { name: 'Resources' }).getAttribute('aria-pressed')).toBe('true');
    spy.mockRestore();
  });
});

describe('Workspace from the control plane', () => {
  it('comes back as it was left: its tabs not connected yet, and only the ones shown connect, once confirmed', async () => {
    keep([{ item: SHELL }, { item: WEB }, { item: BUILD }], { layout: 'split', panes: [0, 2], focus: 1 });
    const { ws } = setup();
    // First paint, before the inventory: every tab, none connected.
    expect(['trm_1', 'app_1', 'trm_2'].map(status)).toEqual(['idle', 'idle', 'idle']);
    expect(screen.getByTestId('tab-trm_1').textContent).toContain('not connected yet');
    expect(screen.getByRole('region', { name: 'Workspace' }).dataset.layout).toBe('split');
    expect(screen.getByRole('button', { name: 'Right pane (tabs open here)' })).toBeTruthy();
    // No names before the inventory says them.
    expect(screen.getAllByRole('status').map((s) => s.textContent)).toContain('Checking this tab…');
    expect(screen.getByTestId('tab-trm_1').textContent).toContain('Terminal');
    expect(made).toEqual([]);
    // The inventory confirms them: the two shown connect, the third waits.
    await waitFor(() => expect(status('trm_1')).toBe('open'));
    await waitFor(() => expect(status('trm_2')).toBe('open'));
    expect(status('app_1')).toBe('idle');
    expect([...made].sort()).toEqual(['trm_1', 'trm_2']);
    expect(screen.getByTestId('slot-app_1').querySelector('iframe')).toBeNull();
    const before = slots();
    expect(before.map((s) => s.dataset.testid)).toEqual(['slot-trm_1', 'slot-app_1', 'slot-trm_2']);
    // Shown, it connects in its own slot; no slot moves.
    fireEvent.click(within(screen.getByTestId('tab-app_1')).getAllByRole('button')[0] as HTMLElement);
    await waitFor(() => expect(status('app_1')).toBe('open'));
    expect(made).toHaveLength(3);
    expect(slots()).toEqual(before);
    const app = ws.snapshot.tabs.find((t) => t.ref.id === 'app_1');
    if (app === undefined) throw new Error('no tab');
    expect(screen.getByTestId('slot-app_1').contains(el(app))).toBe(true);
  });

  it('a tab whose resource is gone or ended is dropped', async () => {
    keep([{ item: SHELL }, { item: OLD }, { item: term('trm_9', 'gone') }], { panes: [2, null] });
    const { ws } = setup();
    expect(screen.getAllByTestId(/^tab-/)).toHaveLength(3);
    await waitFor(() => expect(screen.getAllByTestId(/^tab-/)).toHaveLength(1));
    expect(ws.snapshot.tabs.map((t) => t.ref.id)).toEqual(['trm_1']);
    expect(screen.getAllByText('Empty pane: choose a tab.').length).toBeGreaterThan(0);
    expect(made).toEqual([]);
  });

  it('a tab on an offline machine says so, connects nothing, and connects once the machine is back', async () => {
    let online = false;
    keep([{ item: SHELL }]);
    setup([SHELL], () => [{ ...ALPHA, online, last_seen: Date.now() - 60_000 }]);
    await waitFor(() => expect(status('trm_1')).toBe('offline'));
    expect(screen.getByTestId('tab-trm_1').textContent).toContain('machine offline');
    expect(screen.getByText('alpha is offline. shell connects once it is back.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Connection: shell' }).textContent).toBe('Machine offline');
    expect(made).toEqual([]);
    expect(
      (screen.getByRole('button', { name: 'New terminal on alpha' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    online = true;
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(status('trm_1')).toBe('open'));
    expect(made).toEqual(['trm_1']);
  });

  it('a tab still being checked offers to check again, which reads the inventory again', async () => {
    let up = false;
    let reads = 0;
    keep([{ item: SHELL }]);
    setup([SHELL], () => {
      reads++;
      if (!up) throw new Error('down');
      return [ALPHA];
    });
    await waitFor(() => expect(reads).toBe(1));
    const pill = await screen.findByText('Checking this tab…');
    const card = pill.parentElement;
    if (card === null) throw new Error('no card');
    expect(status('trm_1')).toBe('idle');
    expect(made).toEqual([]);
    up = true;
    fireEvent.click(within(card).getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(status('trm_1')).toBe('open'));
    expect(reads).toBe(2);
    expect(made).toEqual(['trm_1']);
  });

  it('a tab not shown connects when it is shown', async () => {
    keep([{ item: SHELL }, { item: BUILD }]);
    setup();
    await waitFor(() => expect(status('trm_1')).toBe('open'));
    expect(status('trm_2')).toBe('idle');
    fireEvent.click(within(screen.getByTestId('tab-trm_2')).getAllByRole('button')[0] as HTMLElement);
    await waitFor(() => expect(status('trm_2')).toBe('open'));
    expect(made).toEqual(['trm_1', 'trm_2']);
  });

  it('a refused write (version 2): a banner with Use the saved layout and Try again, gone once it is not', () => {
    const fns = new Set<() => void>();
    const sync = {
      status: 'unsaved' as const,
      refused: true,
      subscribe: (fn: () => void) => {
        fns.add(fn);
        return () => fns.delete(fn);
      },
      start: vi.fn(),
      stop: vi.fn(),
      useSaved: vi.fn(),
      tryAgain: vi.fn(),
    };
    const ws = new Workspaces(CFG as unknown as DashboardConfig, {} as never, {} as never, 'u_1');
    renderSignedIn(<WorkspaceView visible />, {
      api: { machines: async () => ({ machines: [ALPHA] }), resources: async (id: string) => list(id, []) },
      lem: { workspace: ws, workspaceSync: sync },
    });
    const banner = screen.getByTestId('workspace-refused');
    expect(banner.textContent).toContain('Your layout could not be saved');
    fireEvent.click(within(banner).getByRole('button', { name: 'Use the saved layout' }));
    fireEvent.click(within(banner).getByRole('button', { name: 'Try again' }));
    expect(sync.useSaved).toHaveBeenCalledTimes(1);
    expect(sync.tryAgain).toHaveBeenCalledTimes(1);
    act(() => {
      sync.refused = false;
      for (const fn of fns) fn();
    });
    expect(screen.queryByTestId('workspace-refused')).toBeNull();
  });
});

describe('A full workspace', () => {
  it('refuses another tab, says why, and the notice can be dismissed', async () => {
    keep(Array.from({ length: 50 }, () => ({ item: SHELL })));
    const { ws } = setup();
    await waitFor(() => expect(screen.getAllByTestId('tab-trm_1')).toHaveLength(50));
    let refused: unknown = null;
    await act(async () => {
      await ws.open(ALPHA.machine_id, ALPHA.alias, WEB).catch((e: unknown) => (refused = e));
    });
    expect(refused).toBeInstanceOf(WorkspaceFull);
    expect(screen.getByTestId('workspace-notice').textContent).toContain(FULL_NOTICE);
    expect(screen.queryByTestId('tab-app_1')).toBeNull();
    fireEvent.click(within(screen.getByTestId('workspace-notice')).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByTestId('workspace-notice')).toBeNull();
  });
});

describe('Add to workspace', () => {
  const DOWN = machine('m_d', 'down', { online: false });

  async function picker() {
    fireEvent.click(screen.getByRole('button', { name: 'Add to workspace' }));
    const dialog = await screen.findByRole('dialog', { name: 'Add to workspace' });
    await within(dialog).findByRole('list', { name: 'alpha' });
    return dialog;
  }

  it('lists what can be opened, by machine, and opens the one chosen', async () => {
    const { ws, store } = setup([SHELL, BUILD, OLD, WEB], () => [DOWN, ALPHA], {
      m_d: [term('trm_9', 'stale')],
    });
    const dialog = await picker();
    await waitFor(() => expect(store.getSnapshot().loading).toBe(false));
    // Not the offline machine's terminal, nor the exited one: neither can be opened.
    expect(
      within(dialog)
        .getAllByRole('list')
        .map((l) => l.getAttribute('aria-label')),
    ).toEqual(['alpha']);
    expect(
      within(dialog)
        .getAllByRole('listitem')
        .map((li) => li.textContent?.split(',')[0]),
    ).toEqual(['shell', 'build', 'web']);
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: /^web/ }));
    });
    await waitFor(() => expect(ws.snapshot.tabs.map((t) => t.ref.id)).toEqual(['app_1']));
    expect(current()).toBeNull();
    expect(location.pathname).toBe('/workspace');
  });

  it('filters as you type; Enter opens the first', async () => {
    const { ws } = setup();
    const dialog = await picker();
    const field = within(dialog).getByRole('searchbox', { name: 'Find a terminal or app' });
    fireEvent.change(field, { target: { value: 'sh' } });
    expect(
      within(dialog)
        .getAllByRole('listitem')
        .map((b) => b.textContent),
    ).toEqual([expect.stringContaining('shell')]);
    // Only the exited terminal is named so, and it is not listed: Enter does nothing.
    fireEvent.change(field, { target: { value: 'ol' } });
    expect(within(dialog).getByText('Nothing matches “ol”.')).toBeTruthy();
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(ws.snapshot.tabs).toHaveLength(0);
    fireEvent.change(field, { target: { value: 'nothing like it' } });
    expect(within(dialog).getByText('Nothing matches “nothing like it”.')).toBeTruthy();
    fireEvent.change(field, { target: { value: 'alpha bui' } });
    await act(async () => {
      fireEvent.keyDown(field, { key: 'Enter' });
    });
    await waitFor(() => expect(ws.snapshot.tabs.map((t) => t.ref.id)).toEqual(['trm_2']));
  });

  it('one open is marked, and choosing it shows its tab: no second tab', async () => {
    const { ws } = setup();
    const a = await open(ws, SHELL);
    await open(ws, WEB);
    const dialog = await picker();
    const shell = within(dialog).getByRole('button', { name: /^shell/ });
    expect(shell.textContent).toContain('open in a tab');
    await act(async () => {
      fireEvent.click(shell);
    });
    expect(ws.snapshot.tabs).toHaveLength(2);
    expect(ws.snapshot.panes[0]).toBe(a.id);
  });

  it('with nothing running it says so, whatever is typed, and still offers New terminal and Connect app', async () => {
    const { store } = setup([OLD], () => [ALPHA, DOWN], { m_d: [term('trm_9', 'stale')] });
    fireEvent.click(screen.getByRole('button', { name: 'Add to workspace' }));
    const dialog = await screen.findByRole('dialog', { name: 'Add to workspace' });
    await waitFor(() => expect(store.getSnapshot().loading).toBe(false));
    expect(within(dialog).getByText('Nothing running to open.')).toBeTruthy();
    expect(within(dialog).queryByRole('list')).toBeNull();
    fireEvent.change(within(dialog).getByRole('searchbox', { name: 'Find a terminal or app' }), {
      target: { value: 'stale' },
    });
    expect(within(dialog).getByText('Nothing running to open.')).toBeTruthy();
    expect(within(dialog).queryByText(/Nothing matches/)).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Connect app' })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'New terminal' }));
    expect(current()).toEqual({ kind: 'terminal' });
  });

  it('New terminal and Connect app lead to their dialogs', async () => {
    setup();
    let dialog = await picker();
    fireEvent.click(within(dialog).getByRole('button', { name: 'New terminal' }));
    expect(current()).toEqual({ kind: 'terminal' });
    dialog = await picker();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Connect app' }));
    expect(current()).toEqual({ kind: 'app' });
  });
});

describe("A pane's another-one-beside button", () => {
  /** Presses a pane head's another-one-beside button, once the inventory says its machine is online. */
  async function plus(name: string) {
    const button = screen.getByRole('button', { name }) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    await act(async () => {
      fireEvent.click(button);
    });
  }

  it('is never a plus (the tab strip’s Add is the only one) nor the clipboard’s Copy: an app’s draws two windows, a terminal’s a prompt', async () => {
    // Each icon as Phosphor draws it, to compare the buttons' with.
    const drawn = (icon: ReactNode) => {
      const r = render(<>{icon}</>);
      const svg = r.container.innerHTML;
      r.unmount();
      return svg;
    };
    const PLUS = drawn(<PlusIcon aria-hidden="true" />);
    const COPY = drawn(<CopyIcon aria-hidden="true" />);
    const WINDOWS = drawn(<BrowsersIcon aria-hidden="true" />);
    const PROMPT = drawn(<TerminalIcon aria-hidden="true" />);
    const pluses = () =>
      screen
        .getAllByRole('button')
        .filter((b) => b.innerHTML === PLUS)
        .map((b) => b.getAttribute('aria-label'));
    const { ws } = setup();
    await open(ws, WEB);
    expect(screen.getByRole('button', { name: 'Open web in another tab' }).innerHTML).toBe(WINDOWS);
    expect(screen.getAllByRole('button').filter((b) => b.innerHTML === COPY)).toEqual([]);
    expect(pluses()).toEqual(['Add to workspace']);
    await open(ws, SHELL);
    expect(screen.getByRole('button', { name: 'New terminal on alpha' }).innerHTML).toBe(PROMPT);
    expect(pluses()).toEqual(['Add to workspace']);
  });

  it('an app: another tab onto it, with its own frame and connection; lists still show the one there is', async () => {
    const { ws } = setup();
    const a = await open(ws, WEB);
    await plus('Open web in another tab');
    await waitFor(() => expect(screen.getAllByTestId('tab-app_1')).toHaveLength(2));
    const [first, second] = ws.snapshot.tabs;
    if (first === undefined || second === undefined) throw new Error('two tabs');
    expect(first.id).toBe(a.id);
    expect(second.id).not.toBe(a.id);
    expect(ws.snapshot.panes[0]).toBe(second.id);
    expect(made).toEqual(['app_1', 'app_1']);
    expect(screen.getAllByTestId('tab-app_1').map((t) => t.dataset.tab)).toEqual([first.id, second.id]);
    expect(screen.getAllByTestId('slot-app_1').map((s) => s.dataset.tab)).toEqual([first.id, second.id]);
    await waitFor(() => expect(fake(second).start).toHaveBeenCalledTimes(1));
    expect(el(first)).not.toBe(el(second));
    // The rail shows the tab there is; it makes no third.
    const rail = screen.getByRole('complementary', { name: 'Resources' });
    await act(async () => {
      fireEvent.click(within(rail).getByRole('button', { name: /^web/ }));
    });
    expect(ws.snapshot.tabs).toHaveLength(2);
  });

  it("a terminal: a new terminal on its machine, named after the tab's with the next free number, next to it", async () => {
    const NEW = term('trm_5', 'shell 2');
    create.mockResolvedValue({ kind: 'created', item: NEW });
    const { ws, store } = setup();
    const a = await open(ws, SHELL);
    await open(ws, WEB);
    act(() => ws.show(a.id));
    await waitFor(() => expect(store.getSnapshot().loading).toBe(false));
    await plus('New terminal on alpha');
    await waitFor(() => expect(ws.snapshot.tabs.map((t) => t.ref.id)).toEqual(['trm_1', 'trm_5', 'app_1']));
    expect(create).toHaveBeenCalledTimes(1);
    const [machineId, doc] = create.mock.calls[0] ?? [];
    expect(machineId).toBe('m_a');
    expect(doc).toMatchObject({ kind: 'terminal.create', args: { label: 'shell 2' } });
    expect(ws.snapshot.panes[0]).toBe(ws.snapshot.tabs[1]?.id);
  });

  it("the name skips the machine's taken numbers, a stopped terminal's included; other machines' do not count", async () => {
    const BETA = machine('m_b', 'beta');
    const THREE = term('trm_3', 'Shell 3');
    create.mockResolvedValue({ kind: 'created', item: term('trm_6', 'Shell 4') });
    const { ws, store } = setup(
      [SHELL, term('trm_4', 'shell 2', 'exited'), THREE, term('trm_7', ' shell 5 ')],
      () => [ALPHA, BETA],
      { m_b: [term('trm_b4', 'shell 4')] },
    );
    await open(ws, THREE);
    await waitFor(() => expect(store.getSnapshot().loading).toBe(false));
    await plus('New terminal on alpha');
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(create.mock.calls[0]?.[1]).toMatchObject({ args: { label: 'Shell 4' } });
  });

  it('the machine offline (the tab still connected): neither + can be pressed, as no create can', async () => {
    let online = true;
    const { ws, store } = setup([SHELL, WEB], () => [{ ...ALPHA, online }]);
    await open(ws, SHELL);
    const term = screen.getByRole('button', { name: 'New terminal on alpha' }) as HTMLButtonElement;
    await waitFor(() => expect(term.disabled).toBe(false));
    online = false;
    await act(async () => {
      await store.reload();
    });
    await waitFor(() => expect(term.disabled).toBe(true));
    expect(ws.snapshot.tabs[0]?.idle).toBeNull();
    await open(ws, WEB);
    expect(
      (screen.getByRole('button', { name: 'Open web in another tab' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(create).not.toHaveBeenCalled();
  });

  it('a terminal not made: the terminal dialog, preset to the machine', async () => {
    create.mockResolvedValue({ kind: 'error', message: 'no' });
    const { ws } = setup();
    await open(ws, SHELL);
    await plus('New terminal on alpha');
    await waitFor(() => expect(current()).toEqual({ kind: 'terminal', machineId: 'm_a' }));
    expect(ws.snapshot.tabs).toHaveLength(1);
  });

  const taken = (label: string): CreateOutcome => ({
    kind: 'error',
    code: 'name_taken',
    message: `This machine already has a terminal named ${label}.`,
  });
  const labelOf = (i: number): unknown =>
    (create.mock.calls[i]?.[1] as { args: { label: string } } | undefined)?.args.label;
  const keyOf = (i: number): unknown => (create.mock.calls[i]?.[1] as { key?: string } | undefined)?.key;

  it('the engine says the name is taken (another device took it): the list is read again and the next free name tried once, under a new key', async () => {
    const NEW = term('trm_8', 'shell 3');
    create.mockResolvedValueOnce(taken('shell 2')).mockResolvedValueOnce({ kind: 'created', item: NEW });
    const lists: Record<string, InventoryItem[]> = { m_a: [SHELL] };
    const { ws, store } = setup([], () => [ALPHA], lists);
    await open(ws, SHELL);
    await waitFor(() => expect(store.getSnapshot().loading).toBe(false));
    // Made from another device after the list was read.
    lists.m_a = [SHELL, term('trm_9', 'shell 2')];
    await plus('New terminal on alpha');
    await waitFor(() => expect(ws.snapshot.tabs.map((t) => t.ref.id)).toEqual(['trm_1', 'trm_8']));
    expect(create).toHaveBeenCalledTimes(2);
    expect([labelOf(0), labelOf(1)]).toEqual(['shell 2', 'shell 3']);
    expect(keyOf(0)).toBeTruthy();
    expect(keyOf(1)).not.toBe(keyOf(0));
    expect(current()).toBeNull();
  });

  it('the name is still taken on the retry: the terminal dialog, preset to the machine; no third try', async () => {
    create.mockResolvedValueOnce(taken('shell 2')).mockResolvedValueOnce(taken('shell 3'));
    const { ws } = setup();
    await open(ws, SHELL);
    await plus('New terminal on alpha');
    await waitFor(() => expect(current()).toEqual({ kind: 'terminal', machineId: 'm_a' }));
    expect(create).toHaveBeenCalledTimes(2);
    expect(ws.snapshot.tabs).toHaveLength(1);
  });

  it('another refusal is not retried: the terminal dialog at once', async () => {
    create.mockResolvedValue({ kind: 'error', code: 'unavailable', message: 'engine is reconciling' });
    const { ws } = setup();
    await open(ws, SHELL);
    await plus('New terminal on alpha');
    await waitFor(() => expect(current()).toEqual({ kind: 'terminal', machineId: 'm_a' }));
    expect(create).toHaveBeenCalledTimes(1);
  });
});

describe('Connection dialog', () => {
  async function dialogFor(snapshot: Partial<ConnSnapshot> = {}) {
    const r = setup();
    const tab = await open(r.ws, SHELL);
    act(() => fake(tab).set(snapshot));
    fireEvent.click(screen.getByRole('button', { name: 'Connection: shell' }));
    const dialog = await screen.findByRole('dialog', { name: 'Connection' });
    return { ...r, tab, dialog };
  }

  it('shows the state, path, detail and reconnects left, live', async () => {
    const { tab, dialog } = await dialogFor({ detail: 'Direct only: the relay is unavailable right now.' });
    expect(within(dialog).getByText('shell on alpha')).toBeTruthy();
    expect(within(dialog).getByTestId('connection-state').textContent).toBe('Connected · direct');
    expect(within(dialog).getByTestId('connection-path').textContent).toBe('Direct');
    expect(within(dialog).getByText('Direct only: the relay is unavailable right now.')).toBeTruthy();
    expect(dialog.textContent).toContain('end-to-end encrypted');
    act(() => fake(tab).set({ path: 'relay' }));
    expect(within(dialog).getByTestId('connection-path').textContent).toBe('Relayed');
    act(() => fake(tab).set({ status: 'connecting', path: null, transport: 'relay' }));
    expect(within(dialog).getByTestId('connection-state').textContent).toBe('Connecting…');
    expect(within(dialog).getByTestId('connection-path').textContent).toBe('Relay only; not connected');
  });

  // Relay only: web/tests-runtime's baseline.spec.ts, the path then the relay.

  it('Allow direct reconnects with auto', async () => {
    const { tab, dialog } = await dialogFor({ path: 'relay', transport: 'relay' });
    expect(within(dialog).getByTestId('connection-path').textContent).toBe('Relay only');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Allow direct' }));
    expect(fake(tab).reconnect).toHaveBeenCalledWith('auto');
  });

  it('Reconnect (n) reconnects with the transport chosen', async () => {
    const { tab, dialog } = await dialogFor();
    const b = within(dialog).getByRole('button', { name: /^Reconnect \(/ });
    expect(b.textContent).toBe('Reconnect (3)');
    fireEvent.click(b);
    expect(fake(tab).reconnect).toHaveBeenCalledWith();
    expect(current()).toBeNull();
  });

  it('with no reconnect left, both are disabled', async () => {
    const { dialog } = await dialogFor({ reconnectsLeft: 0 });
    expect(
      (within(dialog).getByRole('button', { name: 'Reconnect (0)' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect((within(dialog).getByRole('button', { name: 'Relay only' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it('closes when its tab closes', async () => {
    const { ws, tab } = await dialogFor();
    act(() => ws.close(tab.id));
    await waitFor(() => expect(current()).toBeNull());
    expect(screen.queryByRole('dialog', { name: 'Connection' })).toBeNull();
  });
});

describe('The tab strip', () => {
  it('scrolls the focused tab into view, sideways only, and follows the focus', () => {
    // jsdom lays nothing out: the strip is 0-390 wide, the tab in the pane
    // (the fourth) sits at 400-480, the first at -100 to -20; writes to
    // scrollLeft are recorded.
    keep([{ item: SHELL }, { item: WEB }, { item: BUILD }, { item: OLD }], { panes: [3, null] });
    const rect = (left: number, right: number) => ({
      left,
      right,
      top: 0,
      bottom: 36,
      width: right - left,
      height: 36,
      x: left,
      y: 0,
      toJSON: () => ({}),
    });
    const rects = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.dataset.tab === 'tab_0003') return rect(400, 480);
      if (this.dataset.tab === 'tab_0000') return rect(-100, -20);
      return this.querySelector(':scope > [data-tab]') !== null ? rect(0, 390) : rect(0, 0);
    });
    const writes: number[] = [];
    const before = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollLeft');
    Object.defineProperty(Element.prototype, 'scrollLeft', {
      configurable: true,
      get: () => 0,
      set: (v: number) => void writes.push(v),
    });
    try {
      const { ws } = setup();
      expect(writes).toEqual([90]);
      act(() => ws.show('tab_0000'));
      expect(writes).toEqual([90, -100]);
    } finally {
      rects.mockRestore();
      if (before !== undefined) Object.defineProperty(Element.prototype, 'scrollLeft', before);
      else delete (Element.prototype as { scrollLeft?: number }).scrollLeft;
    }
  });
});

/** The workspace as the shell lays it out: the chrome steps aside as
 * useChromeAway says (AppShell). */
function Shell() {
  const { workspace } = useLem();
  const full = useSyncExternalStore(workspace.subscribe, () => workspace.snapshot.full !== null);
  const away = useChromeAway(true, full);
  return <WorkspaceView visible typing={away} />;
}

describe('Typing on a phone', () => {
  /** A phone's width (or not), its page 390 x 844, as Android's Chrome sizes it. */
  const phone = (compact = true) => {
    vi.stubGlobal(
      'matchMedia',
      (query: string) =>
        ({
          matches: compact && query === COMPACT_QUERY,
          media: query,
          addEventListener: () => {},
          removeEventListener: () => {},
        }) as unknown as MediaQueryList,
    );
    const vv = Object.assign(new EventTarget(), { width: 390, height: 844, offsetTop: 0, scale: 1 });
    vi.stubGlobal('visualViewport', vv);
    vi.stubGlobal('innerWidth', 390);
    vi.stubGlobal('innerHeight', 844);
    /** The keyboard up (or down): the page shrinks by it. */
    return (up: boolean) =>
      act(() => {
        const h = up ? 544 : 844;
        vv.height = h;
        vi.stubGlobal('innerHeight', h);
        vv.dispatchEvent(new Event('resize'));
      });
  };

  async function shell(compact = true) {
    const keyboard = phone(compact);
    const api = {
      machines: async () => ({ machines: [ALPHA] }),
      resources: async (id: string) => list(id, [SHELL, WEB]),
      shares: async () => ({ shares: [] }),
    };
    const sharing = new SharingStore(api as unknown as Api, { on: true });
    await sharing.refresh('owned');
    const ws = new Workspaces(CFG as unknown as DashboardConfig, {} as never, {} as never, 'u_1');
    const r = renderSignedIn(<Shell />, { api, lem: { workspace: ws }, sharing });
    await screen.findByRole('region', { name: 'Workspace' });
    return { ...r, ws, keyboard };
  }

  const region = () => screen.getByRole('region', { name: 'Workspace' });
  const hidden = (el: HTMLElement) => classes(el).includes('hidden');
  /** The chrome over the pane: shown, or stepped aside. */
  const chrome = () => ({
    away: region().getAttribute('data-typing') === 'true',
    strip: !hidden(screen.getByTestId('workspace-tabs')),
    status: !hidden(screen.getByTestId('workspace-status')),
  });

  beforeEach(() => resetKeyboardState());
  afterEach(() => vi.unstubAllGlobals());

  it('a terminal focused, the keyboard up: no tab strip or status bar; the pane head stays; all back with the keyboard', async () => {
    const { ws, keyboard } = await shell();
    const t = await open(ws, SHELL);
    expect(chrome()).toEqual({ away: false, strip: true, status: true });
    act(() => el(t).focus());
    expect(document.activeElement).toBe(el(t));
    keyboard(true);
    await waitFor(() => expect(chrome()).toEqual({ away: true, strip: false, status: false }));
    // What is in the pane, its connection and Full screen stay.
    expect(within(region()).getByRole('button', { name: 'Full screen: shell' })).toBeTruthy();
    expect(within(region()).getByRole('button', { name: 'Connection: shell' })).toBeTruthy();
    keyboard(false);
    expect(chrome()).toEqual({ away: false, strip: true, status: true });
  });

  it('comes back at once when the focus leaves the terminal, the keyboard still up', async () => {
    const { ws, keyboard } = await shell();
    const t = await open(ws, SHELL);
    act(() => el(t).focus());
    keyboard(true);
    await waitFor(() => expect(chrome().away).toBe(true));
    act(() => el(t).blur());
    await waitFor(() => expect(chrome()).toEqual({ away: false, strip: true, status: true }));
  });

  it('not on a phone, the keyboard down, or an app focused: the chrome stays', async () => {
    const wide = await shell(false);
    const t = await open(wide.ws, SHELL);
    act(() => el(t).focus());
    wide.keyboard(true);
    await new Promise((r) => setTimeout(r, 400));
    expect(chrome()).toEqual({ away: false, strip: true, status: true });
    cleanup();
    vi.unstubAllGlobals();
    resetKeyboardState();

    const down = await shell();
    const t2 = await open(down.ws, SHELL);
    act(() => el(t2).focus());
    await new Promise((r) => setTimeout(r, 400));
    expect(chrome()).toEqual({ away: false, strip: true, status: true });
    cleanup();
    vi.unstubAllGlobals();
    resetKeyboardState();

    const app = await shell();
    const a = await open(app.ws, WEB);
    act(() => el(a).focus());
    app.keyboard(true);
    await new Promise((r) => setTimeout(r, 400));
    expect(chrome()).toEqual({ away: false, strip: true, status: true });
  });

  it('full screen keeps its own layout', async () => {
    const { ws, keyboard } = await shell();
    const t = await open(ws, SHELL);
    act(() => ws.maximize(t.id));
    act(() => el(t).focus());
    keyboard(true);
    await new Promise((r) => setTimeout(r, 400));
    expect(region().getAttribute('data-typing')).toBeNull();
    expect(region().getAttribute('data-full')).toBe('page');
  });

  it("[secure] a guest's terminal: the line saying whose it is stays over the pane", async () => {
    const { ws, keyboard } = await shell();
    let id = '';
    await act(async () => {
      id = await ws.openShared(
        share({
          id: 'shr_g',
          machine_id: 'm_o',
          resource: 'trm_g',
          role: 'terminal.typist',
          state: 'active',
          owner_id: 'u_o',
          owner_name: 'Alice',
        }),
        {
          label: 'theirs',
          machine: 'their-laptop',
          owner: 'Alice',
        },
      );
    });
    const t = ws.snapshot.tabs.find((x) => x.id === id);
    if (t === undefined) throw new Error('no tab');
    act(() => el(t).focus());
    keyboard(true);
    await waitFor(() => expect(chrome()).toEqual({ away: true, strip: false, status: false }));
    const line = within(region()).getByTestId('shared-line');
    expect(line.getAttribute('data-compact')).toBe('true');
    expect(within(line).getByTestId('guest-marker').textContent).toBe('Shared with you');
    expect(within(line).getByTestId('share-owner').textContent).toBe('Shared by Alice');
    expect(within(line).getByTestId('can-type')).toBeTruthy();
    // Nothing over the line is hidden: no hidden ancestor up to the region.
    for (let n: HTMLElement | null = line; n !== null && n !== region(); n = n.parentElement) {
      expect(hidden(n), n.className).toBe(false);
    }
  });
});

describe('The focus guard (runtime/focus-guard.ts) in the workspace', () => {
  /** Frames' inits held back while set (a frame up seconds after its open). */
  let held: (() => void)[] | null = null;
  // The frame's answer to D's focus (term.js, app-frame.js onFocus): it
  // takes the keys itself, in a task of its own.
  beforeEach(() => {
    held = null;
    const post = FrameHost.prototype.post;
    vi.spyOn(FrameHost.prototype, 'post').mockImplementation(function (this: FrameHost, msg) {
      if (msg.t === 'init' && held !== null) {
        held.push(() => post.call(this, msg));
        return;
      }
      post.call(this, msg);
      if (msg.t === 'focus') setTimeout(() => this.el.focus(), 0);
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  const wait = (ms: number) => act(() => new Promise((r) => setTimeout(r, ms)));
  const down = (target: Element) =>
    act(() => {
      target.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
    });
  const up = (target: Element) =>
    act(() => {
      target.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, button: 0 }));
    });
  const press = (target: Element) => {
    down(target);
    up(target);
  };

  /** shell in the left pane, web in the right, build in a tab not shown;
   * the keys in shell by a press on its pane. panes: LEM_PANES on. */
  async function typing(panes = false) {
    const toasts = new ToastStore();
    const ws = new Workspaces(CFG as unknown as DashboardConfig, {} as never, {} as never, 'u_1', undefined, {
      panes,
    });
    // Version 2 keeps only panes on a machine ID of the minted form.
    const m = panes ? MINTED : ALPHA;
    renderSignedIn(<WorkspaceView visible />, {
      api: {
        machines: async () => ({ machines: [m] }),
        resources: async (id: string) => list(id, [SHELL, BUILD, WEB, NEXT]),
      },
      lem: { workspace: ws },
      toasts,
    });
    const shell = await open(ws, SHELL, m);
    const build = await open(ws, BUILD, m);
    act(() => ws.show(shell.id));
    if (panes) {
      // Version 2: build opened in a workspace of its own (no empty pane
      // where shell is); an empty pane beside shell takes web.
      act(() => {
        ws.splitPane(shell.id, 'right');
      });
    } else {
      act(() => ws.setLayout('split'));
      act(() => ws.setFocus(1));
    }
    const web = await open(ws, WEB, m);
    await wait(POLL_MS * 3);
    press(cover(shell));
    await wait(POLL_MS * 3);
    return { ws, shell, build, web, toasts };
  }
  const slotOf = (t: Tab) => screen.getByTestId(`slot-${t.ref.id}`);
  const cover = (t: Tab) => screen.getByTestId(`cover-${t.ref.id}`);
  const region = () => screen.getByRole('region', { name: 'Workspace' });

  it('[secure] only the frame the dashboard gave the keys is uncovered; a press on a cover gives them', async () => {
    const { shell, web } = await typing();
    expect(document.activeElement).toBe(el(shell));
    expect(slotOf(shell).getAttribute('data-keys'), '[secure] the ring is not where the keys are').toBe(
      'true',
    );
    expect(screen.queryByTestId(`cover-${shell.ref.id}`), 'the frame with the keys is covered').toBeNull();
    // [secure] every other frame is under a cover, and takes no pointer.
    expect(cover(web)).toBeTruthy();
    expect(classes(el(web).parentElement as Element), '[secure] a covered frame takes the pointer').toContain(
      'pointer-events-none',
    );
    expect(classes(el(shell).parentElement as Element)).not.toContain('pointer-events-none');
    press(cover(web));
    await wait(POLL_MS * 3);
    expect(document.activeElement).toBe(el(web));
    expect(slotOf(web).getAttribute('data-keys')).toBe('true');
    expect(cover(shell)).toBeTruthy();
    expect(screen.queryByTestId('toast')).toBeNull();
  });

  it('[secure] a covered frame is out of the accessibility tree until given the keys; its Type in is the way in', async () => {
    const { shell, web } = await typing();
    const hidden = (t: Tab) => (el(t).parentElement as Element).getAttribute('aria-hidden');
    // A screen reader's activation inside a covered frame would be the frame
    // taking the keys: a strike, the third closing the app.
    expect(hidden(web), '[secure] a covered frame is in the accessibility tree').toBe('true');
    expect(hidden(shell), 'the frame with the keys is out of the accessibility tree').toBeNull();
    act(() =>
      within(slotOf(web))
        .getByRole('button', { name: /^Type in / })
        .click(),
    );
    await wait(POLL_MS * 3);
    expect(document.activeElement).toBe(el(web));
    expect(hidden(web), 'the frame given the keys stayed out of the accessibility tree').toBeNull();
    expect(hidden(shell), '[secure] a covered frame is in the accessibility tree').toBe('true');
  });

  it('[secure] the cover stays for the rest of a press: its mousedown cannot give the Workspace the keys', async () => {
    const { shell, web } = await typing();
    down(cover(web));
    await wait(POLL_MS * 3);
    expect(document.activeElement).toBe(el(web));
    expect(screen.queryByTestId(`cover-${web.ref.id}`), '[secure] the cover went mid-press').not.toBeNull();
    up(screen.getByTestId(`cover-${web.ref.id}`));
    await wait(POLL_MS);
    expect(screen.queryByTestId(`cover-${web.ref.id}`)).toBeNull();
    expect(cover(shell)).toBeTruthy();
  });

  it('a press on a cover has no mouse events: a tap’s, after its pointerup, cannot give the Workspace the keys', async () => {
    const { web } = await typing();
    const e = new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 });
    act(() => {
      cover(web).dispatchEvent(e);
    });
    expect(e.defaultPrevented).toBe(true);
    up(screen.getByTestId(`cover-${web.ref.id}`));
    await wait(POLL_MS * 3);
  });

  /** A touch's pointer event at (x, y) on `target` (jsdom has no PointerEvent). */
  const touch = (target: Element, type: string, x: number, y: number, { id = 7, primary = true } = {}) =>
    act(() => {
      const e = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y });
      Object.defineProperty(e, 'pointerType', { value: 'touch' });
      Object.defineProperty(e, 'pointerId', { value: id });
      Object.defineProperty(e, 'isPrimary', { value: primary });
      target.dispatchEvent(e);
    });
  /** The two covers side by side: web's 0-100, shell's 100-200 (jsdom lays nothing out). */
  const placeCovers = (web: Tab, shell: Tab) => {
    const at = (left: number) => ({
      left,
      right: left + 100,
      top: 0,
      bottom: 100,
      x: left,
      y: 0,
      width: 100,
      height: 100,
    });
    for (const [t, left] of [
      [web, 0],
      [shell, 100],
    ] as const) {
      const c = screen.queryByTestId(`cover-${t.ref.id}`);
      if (c !== null) vi.spyOn(c, 'getBoundingClientRect').mockReturnValue(at(left) as DOMRect);
    }
  };

  it('a touch on a cover gives the keys on its lift, the user activation (iOS moves none at the press)', async () => {
    const { shell, web } = await typing();
    placeCovers(web, shell);
    touch(cover(web), 'pointerdown', 50, 50);
    await wait(POLL_MS * 3);
    expect(document.activeElement, 'given at the press, before any user activation').toBe(el(shell));
    expect(cover(web)).toBeTruthy();
    touch(cover(web), 'pointerup', 52, 51);
    await wait(POLL_MS * 3);
    expect(document.activeElement).toBe(el(web));
    expect(screen.queryByTestId(`cover-${web.ref.id}`)).toBeNull();
  });

  it('[secure] a touch gives only the pane it began and ended on, as a tap: not across, off, by a second finger, cancelled or dragged', async () => {
    const { shell, web } = await typing();
    // The keys home: both panes covered.
    act(() => region().focus());
    await wait(POLL_MS * 3);
    placeCovers(web, shell);
    const none = async (what: string) => {
      await wait(POLL_MS * 3);
      expect(document.activeElement, `[secure] ${what} gave a pane the keys`).toBe(region());
    };
    // Begun on web's cover, lifted on shell's (a real touch's lift goes to
    // the element it began on; its point is over shell).
    touch(cover(web), 'pointerdown', 50, 50);
    touch(cover(shell), 'pointerup', 150, 50);
    await none('a touch begun on one cover and lifted on another');
    touch(cover(web), 'pointerdown', 50, 50);
    touch(cover(web), 'pointerup', 50, 140);
    await none('a lift outside the cover');
    touch(cover(web), 'pointerdown', 50, 50, { id: 8, primary: false });
    touch(cover(web), 'pointerup', 50, 50, { id: 8, primary: false });
    await none('a second finger');
    touch(cover(web), 'pointerdown', 50, 50);
    touch(cover(web), 'pointercancel', 50, 50);
    touch(cover(web), 'pointerup', 50, 50);
    await none('a cancelled touch (a scroll, a pinch)');
    touch(cover(web), 'pointerdown', 10, 50);
    touch(cover(web), 'pointerup', 80, 50);
    await none('a drag across the cover');
    touch(cover(web), 'pointerup', 50, 50, { id: 9 });
    await none('a lift alone');
    // And a tap still gives.
    touch(cover(web), 'pointerdown', 50, 50);
    touch(cover(web), 'pointerup', 50, 50);
    await wait(POLL_MS * 3);
    expect(document.activeElement).toBe(el(web));
  });

  it('the tab the user opens or picks gets the keys', async () => {
    const { ws, web } = await typing();
    act(() => ws.show(web.id));
    await wait(POLL_MS * 3);
    expect(document.activeElement).toBe(el(web));
    expect(screen.queryByTestId('toast')).toBeNull();
  });

  it('[secure] a shown app that takes the keys loses them to the Workspace, and is named in a note that stays', async () => {
    const { shell, web, toasts } = await typing();
    act(() => el(web).focus());
    await wait(POLL_MS * 3);
    expect(document.activeElement, '[secure] the keys stayed in the app').toBe(region());
    expect(toasts.getSnapshot()[0]?.sticky, '[secure] the note goes before the user has read it').toBe(true);
    // The ring is where the keys are: on no pane; every pane covered.
    expect(slotOf(shell).getAttribute('data-keys')).toBeNull();
    expect(cover(shell)).toBeTruthy();
    const note = screen.getByTestId('toast');
    expect(note.textContent).toContain(
      'The keyboard went to your app "web" on "alpha" without a click from you. Lem took it back. Click "shell" to type there again.',
    );
    // One note per pane while it is up.
    act(() => el(web).focus());
    await wait(POLL_MS * 3);
    expect(screen.getAllByTestId('toast')).toHaveLength(1);
    // Its Close tab closes that pane's tab, and no other.
    fireEvent.click(within(note).getByRole('button', { name: 'Close tab' }));
    expect(screen.queryByTestId(`tab-${web.ref.id}`)).toBeNull();
    expect(screen.getByTestId(`tab-${shell.ref.id}`)).toBeTruthy();
  });

  it('[secure] a pane not shown that takes the keys loses them at once', async () => {
    const { build } = await typing();
    // Past a late landing's time from its hide (LAND_MS).
    await wait(LAND_MS);
    act(() => el(build).focus());
    await wait(POLL_MS * 3);
    expect(document.activeElement, '[secure] the hidden terminal kept the keys').toBe(region());
  });

  it('[secure] a terminal the keys are pushed into is not blamed, closed or paused', async () => {
    const { ws, shell, web } = await typing();
    press(cover(web));
    await wait(POLL_MS * 3);
    for (let i = 0; i < 4; i++) {
      act(() => el(shell).focus());
      await wait(POLL_MS * 3);
      expect(document.activeElement).toBe(region());
      press(cover(web));
      await wait(POLL_MS * 3);
    }
    expect(
      ws.snapshot.tabs.some((t) => t.id === shell.id),
      '[secure] the terminal was closed',
    ).toBe(true);
    expect(screen.getAllByTestId('toast').map((t) => t.querySelector('p')?.textContent)).toEqual([
      'The keyboard was moved to your terminal "shell" on "alpha" without a click from you. Lem took it back. Click "web" to type there again.',
    ]);
  });

  it('[secure] an app’s third time in 10 minutes closes its tab, with a note that says it received the keys', async () => {
    const { ws, web } = await typing();
    for (let i = 0; i < 3; i++) {
      act(() => el(web).focus());
      await wait(POLL_MS * 3);
      expect(document.activeElement).toBe(region());
    }
    expect(
      ws.snapshot.tabs.some((t) => t.id === web.id),
      '[secure] the app that kept receiving the keys is still open',
    ).toBe(false);
    expect(screen.getAllByTestId('toast').map((t) => t.querySelector('p')?.textContent)).toEqual([
      'Lem closed your app "web" on "alpha": it kept receiving the keyboard without a click from you.',
    ]);
  });

  it('[secure] the user’s own give ends the one an open was waiting to make', async () => {
    const { ws, shell, web } = await typing();
    const gave = vi.spyOn(ws, 'gaveKeys');
    press(cover(web));
    expect(gave, '[secure] a press left an open’s give waiting').toHaveBeenCalled();
    await wait(POLL_MS * 3);
    gave.mockClear();
    press(cover(shell));
    await wait(POLL_MS * 3);
    fireEvent.click(screen.getByRole('button', { name: 'Type in web on alpha' }));
    expect(gave, '[secure] Type in left an open’s give waiting').toHaveBeenCalled();
  });

  it('[secure] a new tab’s frame up late does not pull the keys out of a field of the dashboard’s the user went to meanwhile (review of f30f65a9, R3-S2-2)', async () => {
    const { ws } = await typing();
    const dropped = vi.spyOn(ws, 'dropKeys');
    held = [];
    const next = await open(ws, NEXT);
    await wait(POLL_MS * 3);
    // The user opens search, or a rename, and types while the frame comes up.
    const field = document.createElement('input');
    document.body.append(field);
    act(() => field.focus());
    expect(dropped, '[secure] the open’s give still waits for the tab to be drawn').toHaveBeenCalled();
    const up = held;
    held = null;
    for (const go of up) act(go);
    await wait(POLL_MS * 3);
    expect(document.activeElement, '[secure] the frame up late took the keys from the field').toBe(field);
    expect(el(next)).not.toBe(document.activeElement);
  });

  it('a menu handing the keys back to its button meanwhile: the new tab’s frame, up late, still gets them', async () => {
    const { ws } = await typing();
    held = [];
    const next = await open(ws, NEXT);
    await wait(POLL_MS * 3);
    const trigger = document.createElement('button');
    document.body.append(trigger);
    act(() => trigger.focus());
    const up = held;
    held = null;
    for (const go of up) act(go);
    await wait(POLL_MS * 3);
    expect(document.activeElement).toBe(el(next));
  });

  it('[secure] an app pane reloaded by its "Still loading" Reload: the Reload is outside its cover and neither gives nor strikes; a press on the cover then gives the new frame the keys, and it keeps them', async () => {
    const { web, toasts } = await typing();
    const before = el(web);
    // The app has shown nothing: the hint, with its Reload, over the pane.
    act(() => fake(web).set({ content: 'failed' }));
    const hint = screen.getByTestId('still-loading');
    const reload = within(hint).getByRole('button', { name: 'Reload' });
    expect(cover(web).contains(reload), '[secure] Reload under the cover').toBe(false);
    expect(slotOf(web).contains(reload), '[secure] Reload in the covered slot').toBe(false);
    expect(reload.closest('.pointer-events-auto'), 'Reload takes no press').not.toBeNull();
    // Past its arming (StillLoading ARM_MS).
    await wait(STILL_ARM_MS + 50);
    press(reload);
    act(() => reload.focus());
    act(() => reload.click());
    await wait(POLL_MS * 3);
    expect(fake(web).reloadFrame).toHaveBeenCalledTimes(1);
    expect(el(web), 'the frame did not come back in a new element').not.toBe(before);
    expect(document.activeElement, 'the Reload gave the keys').toBe(reload);
    expect(toasts.getSnapshot(), 'the Reload was struck').toEqual([]);
    expect(cover(web)).toBeTruthy();
    // The app is up: the user presses its pane.
    act(() => fake(web).set({ content: 'loaded' }));
    press(cover(web));
    await wait(POLL_MS * 6);
    expect(document.activeElement, '[secure] the reloaded frame lost the keys the user gave it').toBe(
      el(web),
    );
    expect(screen.queryByTestId(`cover-${web.ref.id}`)).toBeNull();
    expect(toasts.getSnapshot(), 'the frame given the keys was struck').toEqual([]);
  });

  it('[secure] a terminal reloaded in a new element (a build mismatch at its open): a press on its cover gives it the keys, and it keeps them', async () => {
    const { shell, web, toasts } = await typing();
    press(cover(web));
    await wait(POLL_MS * 3);
    const before = el(shell);
    act(() => shell.host?.reload());
    expect(el(shell)).not.toBe(before);
    act(() =>
      shell.host?.post({
        v: 1,
        t: 'init',
        kind: 'terminal',
        user_id: 'u_1',
        machine_id: 'm',
        resource_id: 'r',
      } as never),
    );
    press(cover(shell));
    await wait(POLL_MS * 6);
    expect(document.activeElement, '[secure] the reloaded terminal lost the keys the user gave it').toBe(
      el(shell),
    );
    expect(screen.queryByTestId(`cover-${shell.ref.id}`)).toBeNull();
    expect(toasts.getSnapshot()).toEqual([]);
  });

  it('[secure] the Connection dialog opened from the pane with the keys gives them back as it closes; not from the keyboard, nor out of a field the user is in', async () => {
    const { shell } = await typing();
    const chip = () => screen.getByRole('button', { name: 'Connection: shell' });
    const closeDialog = () => {
      const d = screen.getByRole('dialog', { name: 'Connection' });
      fireEvent.click(within(d).getByRole('button', { name: 'Close' }));
    };
    expect(document.activeElement).toBe(el(shell));
    act(() => {
      fireEvent.pointerDown(chip());
      chip().focus();
      fireEvent.click(chip(), { detail: 1 });
    });
    await wait(POLL_MS * 3);
    expect(screen.getByRole('dialog', { name: 'Connection' })).toBeTruthy();
    expect(document.activeElement).not.toBe(el(shell));
    act(() => closeDialog());
    await wait(POLL_MS * 3);
    expect(document.activeElement, 'typing does not go on in the pane after the dialog').toBe(el(shell));
    expect(screen.queryByTestId(`cover-${shell.ref.id}`)).toBeNull();
    // From the keyboard: nothing given back, even after a press that found
    // the keys in the pane (so the detail alone decides).
    act(() => {
      fireEvent.pointerDown(chip());
      chip().focus();
      fireEvent.click(chip(), { detail: 0 });
    });
    await wait(POLL_MS * 3);
    act(() => closeDialog());
    await wait(POLL_MS * 3);
    expect(document.activeElement).not.toBe(el(shell));
    // The user in a field as it closes: the keys stay there.
    press(cover(shell));
    await wait(POLL_MS * 3);
    expect(document.activeElement).toBe(el(shell));
    act(() => {
      fireEvent.pointerDown(chip());
      chip().focus();
      fireEvent.click(chip(), { detail: 1 });
    });
    await wait(POLL_MS * 3);
    const field = document.createElement('input');
    document.body.append(field);
    act(() => {
      closeDialog();
      field.focus();
    });
    await wait(POLL_MS * 3);
    expect(document.activeElement, 'the keys left the field the user went to').toBe(field);
    field.remove();
  });

  it('[secure] the Connection dialog gives the keys back only to a frame that had them by the dashboard’s give: one merely holding them at the press gets nothing (review of 48c7f94b, V5-S3-1)', async () => {
    const { web } = await typing();
    const chip = screen.getByRole('button', { name: 'Connection: web' });
    // The app takes the keys itself, and the press on its status lands
    // before the guard's next read.
    act(() => {
      el(web).focus();
      fireEvent.pointerDown(chip);
      chip.focus();
      fireEvent.click(chip, { detail: 1 });
    });
    await wait(POLL_MS * 3);
    act(() => {
      const d = screen.getByRole('dialog', { name: 'Connection' });
      fireEvent.click(within(d).getByRole('button', { name: 'Close' }));
    });
    await wait(POLL_MS * 3);
    expect(document.activeElement, '[secure] a frame that took the keys itself was given them').not.toBe(
      el(web),
    );
    expect(cover(web)).toBeTruthy();
  });

  it('[secure] a frame struck while its Connection dialog is open gets nothing back when it closes (V5-S3-1)', async () => {
    const { web } = await typing();
    press(cover(web));
    await wait(POLL_MS * 3);
    expect(document.activeElement).toBe(el(web));
    const chip = screen.getByRole('button', { name: 'Connection: web' });
    act(() => {
      fireEvent.pointerDown(chip);
      chip.focus();
      fireEvent.click(chip, { detail: 1 });
    });
    await wait(POLL_MS * 3);
    // The app grabs the keys while the dialog is open, past its own give's
    // late answer (GIVE_MS): struck.
    await wait(GIVE_MS);
    act(() => el(web).focus());
    await wait(POLL_MS * 3);
    expect(screen.getAllByTestId('toast')).toHaveLength(1);
    // Past its hide (HIDE_MS).
    await wait(350);
    act(() => {
      const d = screen.getByRole('dialog', { name: 'Connection' });
      fireEvent.click(within(d).getByRole('button', { name: 'Close' }));
    });
    await wait(POLL_MS * 3);
    expect(
      document.activeElement,
      '[secure] a frame struck since the dialog opened was given the keys',
    ).not.toBe(el(web));
    expect(cover(web)).toBeTruthy();
  });

  it('[secure] a pane’s Type in gives its frame the keys', async () => {
    const { web } = await typing();
    fireEvent.click(screen.getByRole('button', { name: 'Type in web on alpha' }));
    await wait(POLL_MS * 3);
    expect(document.activeElement, '[secure] Type in gave nothing').toBe(el(web));
    expect(screen.queryByTestId('toast')).toBeNull();
  });

  describe('LEM_PANES on (ADR-0015 §5.1, §6.2, §6.3)', () => {
    /** typing, with LEM_PANES on, and past any swallow of its own (a give's
     * late answer taken back as typing sets up): what follows is the test's. */
    const panesOn = async () => {
      const r = await typing(true);
      await wait(SWALLOW_MS);
      return r;
    };
    /** The model now: shell and web side by side in the current workspace,
     * build alone in another (wid(9)). */
    const twoWorkspaces = (ws: Workspaces, shell: Tab, web: Tab, build: Tab): Layout => {
      const l = ws.toLayout();
      return {
        ...l,
        workspaces: [
          {
            id: l.workspaces[0]?.id ?? wid(0),
            root: split('row', [leaf(shell.id, 5000), leaf(web.id, 5000)]),
          },
          { id: wid(9), root: leaf(build.id) },
        ],
      };
    };
    /** Enter on the Type in of a pane: was it held back? */
    const enterOn = (name: string): KeyboardEvent => {
      const b = screen.getByRole('button', { name });
      act(() => b.focus());
      const e = new KeyboardEvent('keydown', {
        key: 'Enter',
        code: 'Enter',
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        b.dispatchEvent(e);
      });
      return e;
    };
    const line = () => screen.getByTestId('keys-line');
    const watchFrames = () => {
      const removed: Node[] = [];
      const o = new MutationObserver((rs) => rs.forEach((r) => removed.push(...r.removedNodes)));
      o.observe(screen.getByTestId('panes'), { childList: true, subtree: true });
      return () => {
        o.disconnect();
        return removed.filter(
          (n) =>
            n instanceof HTMLIFrameElement ||
            (n instanceof HTMLElement && n.querySelector('iframe') !== null),
        );
      };
    };

    it('[secure] another device’s document takes the pane with the keys away: the keys to the Workspace, the keys line says so, and Enter presses nothing for HUSH_MS', async () => {
      const { ws, shell, web, build, toasts } = await panesOn();
      expect(document.activeElement).toBe(el(shell));
      const frames = ws.snapshot.tabs.map((t) => t.host?.el);
      const gone = watchFrames();
      const l = ws.toLayout();
      // Another device put shell in a workspace of its own; web alone here.
      act(() =>
        ws.adoptLayout({
          ...l,
          workspaces: [
            { id: l.workspaces[0]?.id ?? wid(0), root: leaf(web.id) },
            { id: wid(9), root: split('row', [leaf(shell.id, 5000), leaf(build.id, 5000)]) },
          ],
        }),
      );
      await wait(POLL_MS * 3);
      expect(document.activeElement, '[secure] the hidden terminal kept the keys').toBe(region());
      expect(line().textContent).toBe('Keys: Workspace. "shell" on "alpha" is no longer shown.');
      expect(toasts.getSnapshot(), 'no strike: nothing the frame did').toEqual([]);
      // Tab, Enter: the Enter typed for the terminal reaches no button.
      expect(enterOn('Type in web on alpha').defaultPrevented, '[secure] Enter pressed a D button').toBe(
        true,
      );
      await wait(POLL_MS * 3);
      expect(document.activeElement).not.toBe(el(web));
      await wait(HUSH_MS);
      expect(enterOn('Type in web on alpha').defaultPrevented, 'past HUSH_MS').toBe(false);
      // No frame moved or reloaded.
      expect(gone(), 'a frame left the DOM').toEqual([]);
      expect(ws.snapshot.tabs.map((t) => t.host?.el)).toEqual(frames);
      expect(ws.currentWorkspace, 'another device switched the workspace').toBe(l.workspaces[0]?.id);
    });

    it('the user’s own switch: the keys to the Workspace, no line, nothing held back; no frame moved', async () => {
      const { ws, shell, web, build, toasts } = await panesOn();
      act(() => ws.adoptLayout(twoWorkspaces(ws, shell, web, build)));
      await wait(POLL_MS * 3);
      expect(document.activeElement, 'the keys stayed where the user put them').toBe(el(shell));
      const frames = ws.snapshot.tabs.map((t) => t.host?.el);
      const gone = watchFrames();
      act(() => {
        ws.switchTo(wid(9));
      });
      await wait(POLL_MS * 3);
      expect(document.activeElement).toBe(region());
      expect(line().textContent).toBe('');
      expect(classes(screen.getByTestId(`slot-${build.ref.id}`))).not.toContain('hidden');
      expect(classes(screen.getByTestId(`slot-${shell.ref.id}`))).toContain('hidden');
      act(() => {
        ws.switchTo(ws.workspaceIds[0] ?? '');
      });
      await wait(POLL_MS * 3);
      expect(toasts.getSnapshot(), 'no strike').toEqual([]);
      expect(line().textContent).toBe('');
      expect(enterOn('Type in web on alpha').defaultPrevented).toBe(false);
      expect(gone(), 'a frame left the DOM').toEqual([]);
      expect(ws.snapshot.tabs.map((t) => t.host?.el)).toEqual(frames);
      for (const t of [shell, web, build])
        expect(el(t).parentElement?.parentElement).toBe(screen.getByTestId(`slot-${t.ref.id}`));
    });

    it('[secure] a share ending with the keys in its pane: the keys to the Workspace, said, and Enter held back', async () => {
      const { ws, toasts } = await panesOn();
      let id = '';
      await act(async () => {
        id = await ws.openShared(
          share({
            id: 'shr_g',
            machine_id: MINTED.machine_id,
            resource: 'trm_g',
            role: 'terminal.typist',
            state: 'active',
            owner_id: 'u_o',
            owner_name: 'Alice',
          }),
          { label: 'theirs', machine: 'their-laptop', owner: 'Alice' },
        );
      });
      const g = ws.snapshot.tabs.find((x) => x.id === id);
      if (g === undefined) throw new Error('no tab');
      await wait(POLL_MS * 3);
      if (screen.queryByTestId(`cover-${g.ref.id}`) !== null) press(cover(g));
      await wait(POLL_MS * 3);
      expect(document.activeElement).toBe(el(g));
      // The owner stops sharing: the frame's stream ends.
      act(() => fake(g).set({ viewEnd: 'ended' }));
      await wait(POLL_MS * 3);
      expect(document.activeElement, '[secure] the ended view kept the keys').toBe(region());
      expect(line().textContent).toContain('Keys: Workspace. "theirs"');
      expect(enterOn('Type in shell on alpha').defaultPrevented, '[secure] Enter pressed a D button').toBe(
        true,
      );
      expect(toasts.getSnapshot()).toEqual([]);
    });

    it('the pane with the keys is drawn apart among others, and a pane alone is not', async () => {
      const { ws, shell, web, build } = await panesOn();
      const tone = (t: Tab) =>
        screen
          .getAllByTestId('pane-head')
          .find((h) => h.getAttribute('data-pane') === t.id)
          ?.getAttribute('data-tone');
      expect(tone(shell)).toBe('active');
      expect(tone(web)).toBe('dim');
      // Build alone in its workspace, given the keys: nothing to tell apart.
      act(() => ws.adoptLayout(twoWorkspaces(ws, shell, web, build)));
      act(() => {
        ws.switchTo(wid(9));
      });
      await wait(POLL_MS * 3);
      press(cover(build));
      await wait(POLL_MS * 3);
      expect(slotOf(build).getAttribute('data-keys')).toBe('true');
      expect(tone(build)).toBe('plain');
    });

    it('the split’s weights are the stored tree’s', async () => {
      const { ws, shell, web, build } = await panesOn();
      const l = twoWorkspaces(ws, shell, web, build);
      act(() =>
        ws.adoptLayout({
          ...l,
          workspaces: l.workspaces.map((w, i) =>
            i === 0 ? { ...w, root: split('row', [leaf(shell.id, 3000), leaf(web.id, 7000)]) } : w,
          ),
        }),
      );
      // The divider between them says where it is, in percent (§5.4).
      expect(screen.getByRole('separator', { name: 'Resize panes' }).getAttribute('aria-valuenow')).toBe(
        '30',
      );
      // Each keyboard step is said at once, before it is committed (review of
      // #305, S3-5): the value follows the live weights.
      const sep = screen.getByRole('separator', { name: 'Resize panes' });
      fireEvent.keyDown(sep, { key: 'ArrowRight' });
      expect(sep.getAttribute('aria-valuenow')).toBe('35');
      fireEvent.keyDown(screen.getByRole('separator', { name: 'Resize panes' }), { key: 'ArrowRight' });
      expect(screen.getByRole('separator', { name: 'Resize panes' }).getAttribute('aria-valuenow')).toBe(
        '40',
      );
    });
  });
});

describe('Resting marks (compact panes, the sidebar list)', () => {
  it("an offline pane's card covers its whole body, so no black band rims it; a workspace entry is marked only on the Workspaces view", async () => {
    localStorage.setItem(viewKey('u_1'), JSON.stringify({ style: 'compact' }));
    // The panes' box: room for a 2x2 (jsdom lays nothing out).
    function wide(this: HTMLElement): number {
      return this.dataset.testid === 'panes' ? 1200 : 0;
    }
    function tall(this: HTMLElement): number {
      return this.dataset.testid === 'panes' ? 800 : 0;
    }
    const w = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(wide);
    const h = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(tall);
    try {
      history.replaceState(null, '', '/');
      const ws = new Workspaces(CFG as unknown as DashboardConfig, {} as never, {} as never, 'u_1', null, {
        panes: true,
      });
      ws.adoptLayout(layoutOf(row(col(L(1), L(2)), col(L(3), L(4)))));
      const off = machine(mid(1), 'macbook', { online: false, last_seen: Date.now() - 60_000 });
      renderSignedIn(
        <>
          <WorkspaceView visible />
          <WorkspaceList mount="sidebar" />
        </>,
        {
          api: { machines: async () => ({ machines: [off] }), resources: async (id: string) => list(id, []) },
          lem: { workspace: ws },
        },
      );
      await waitFor(() => expect(screen.getAllByText('Machine offline').length).toBeGreaterThan(0));
      // Panes 1 and 2 stacked on the left, 3 and 4 on the right. The body's
      // padding by a divider is the slot's, painted black for a terminal:
      // the card lies over it too, the pane's full width and down to the gap.
      const head = (n: number) => {
        const el = screen.getAllByTestId('pane-head').find((x) => x.getAttribute('data-pane') === pid(n));
        if (el === undefined) throw new Error(`no head ${n}`);
        return el;
      };
      const cards = screen
        .getAllByText(/^macbook is offline\./)
        .map((x) => x.closest<HTMLElement>('[style]'));
      expect(cards).toHaveLength(4);
      const num = (v: string | undefined) => Number.parseFloat(v ?? 'NaN');
      for (const [i, n] of [1, 2, 3, 4].entries()) {
        expect(cards[i]?.style.left, `pane ${n}`).toBe(head(n).style.left);
        expect(cards[i]?.style.width, `pane ${n}`).toBe(head(n).style.width);
      }
      for (const [i, below] of [
        [0, 2],
        [2, 4],
      ] as const) {
        const bottom = num(cards[i]?.style.top) + num(cards[i]?.style.height);
        expect(num(head(below).style.top) - bottom, `the gap above pane ${below}`).toBe(4);
      }
      expect(screen.queryByTestId('keys-ring')).toBeNull();

      // Home: the workspace entry is a plain row, not the current page.
      const entry = () => screen.getByTestId('workspace-list-sidebar').querySelector('[data-ws-entry]');
      expect(entry()?.getAttribute('data-current')).toBeNull();
      expect(entry()?.className.split(/\s+/)).not.toContain('bg-muted');
      expect(entry()?.querySelector('button')?.getAttribute('aria-current')).toBeNull();
      act(() => navigate(WORKSPACES_PATH));
      expect(entry()?.getAttribute('data-current')).toBe('true');
      expect(entry()?.className.split(/\s+/)).toContain('bg-muted');
      expect(entry()?.querySelector('button')?.getAttribute('aria-current')).toBe('true');
    } finally {
      w.mockRestore();
      h.mockRestore();
    }
  });
});
