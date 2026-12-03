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

import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppItem, InventoryItem, MachineSummary, TerminalItem } from '@/api/types';
import { useDialogs } from '@/components/dialogs/controller';
import { WorkspaceView } from '@/components/WorkspaceView';
import type { DashboardConfig } from '@/lib/config';
import type { ConnSnapshot } from '@/runtime/connection';
import { Workspace, type Tab } from '@/runtime/workspace';
import { list, machine, renderSignedIn } from '@/test-utils';
import { RAIL_KEY } from './Rail';

// The connection is faked: it mounts its frame where it is started, and its
// state is set by the test.
const { FakeConn } = vi.hoisted(() => {
  class FakeConn {
    snapshot: ConnSnapshot = {
      status: 'open',
      path: 'direct',
      transport: 'auto',
      reconnectsLeft: 3,
      detail: '',
    };
    private readonly fns = new Set<() => void>();
    private readonly host: { el: HTMLElement };
    constructor(d: { host: { el: HTMLElement } }) {
      this.host = d.host;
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
    });
    close = vi.fn();
    reconnect = vi.fn(async () => {});
  }
  return { FakeConn };
});
vi.mock('@/runtime/connection', () => ({ ResourceConnection: FakeConn }));
vi.mock('@lem/runtime/lem-label.js', () => ({
  resourceOrigin: async () => 'https://rexample.u.lem.test',
  originCore: async () => 'example',
}));

const CFG = { cpOrigin: 'https://app.lem.test', originSuffix: 'u.lem.test', originPort: '', build: 'b' };

const ALPHA = machine('m_a', 'alpha');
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
  const ws = new Workspace(CFG as unknown as DashboardConfig, {} as never, {} as never, 'u_1');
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

async function open(ws: Workspace, item: InventoryItem): Promise<Tab> {
  let id = '';
  await act(async () => {
    id = await ws.open(ALPHA.machine_id, ALPHA.alias, item);
  });
  const tab = ws.snapshot.tabs.find((t) => t.id === id);
  if (tab === undefined) throw new Error('no tab');
  return tab;
}

const fake = (tab: Tab) => tab.conn as unknown as InstanceType<typeof FakeConn>;
const slots = () => screen.getAllByTestId(/^slot-/);
const classes = (el: Element) => el.className.split(/\s+/);

beforeEach(() => {
  localStorage.clear();
  history.replaceState(null, '', '/workspace');
});
afterEach(cleanup);

describe('Workspace', () => {
  it('empty: says so and offers a terminal, an app and a new tab', async () => {
    setup();
    await screen.findByRole('list', { name: 'alpha' });
    const region = screen.getByRole('region', { name: 'Workspace' });
    expect(within(region).getByText('Nothing open yet')).toBeTruthy();
    expect(screen.getByTestId('workspace-status').className).toContain('hidden');
    fireEvent.click(within(region).getAllByRole('button', { name: 'New terminal' })[0] as HTMLElement);
    expect(current()).toEqual({ kind: 'terminal' });
    fireEvent.click(within(region).getAllByRole('button', { name: 'Connect app' })[0] as HTMLElement);
    expect(current()).toEqual({ kind: 'app' });
    fireEvent.click(screen.getByRole('button', { name: 'New tab' }));
    expect(current()).toEqual({ kind: 'create' });
  });

  it('cycles the layout by placing the slots, never moving them', async () => {
    const { ws } = setup();
    const a = await open(ws, SHELL);
    const b = await open(ws, WEB);
    const before = slots();
    expect(before.map((s) => s.dataset.testid)).toEqual(['slot-trm_1', 'slot-app_1']);
    for (const t of [a, b])
      expect(t.host.el.parentElement?.parentElement).toBe(before[ws.snapshot.tabs.indexOf(t)]);
    const grid = screen.getByTestId('panes');
    const removed: Node[] = [];
    const watch = new MutationObserver((rs) => rs.forEach((r) => removed.push(...r.removedNodes)));
    watch.observe(grid, { childList: true, subtree: true });
    const [sa, sb] = before as [HTMLElement, HTMLElement];

    // One pane: the tab shown last; the other is hidden.
    expect(classes(sb)).toEqual(expect.arrayContaining(['row-start-2', 'col-start-1']));
    expect(classes(sa)).toContain('hidden');

    fireEvent.click(screen.getByRole('button', { name: /^Split/ }));
    expect(ws.snapshot.layout).toBe('split');
    expect(classes(grid)).toContain('grid-cols-2');
    fireEvent.click(screen.getByRole('button', { name: 'Right pane: choose to open tabs here' }));
    expect(
      screen.getByRole('button', { name: 'Right pane (tabs open here)' }).getAttribute('aria-pressed'),
    ).toBe('true');
    fireEvent.click(within(screen.getByTestId('tab-trm_1')).getAllByRole('button')[0] as HTMLElement);
    expect(ws.snapshot.panes).toEqual([b.id, a.id]);
    expect(classes(sb)).toEqual(expect.arrayContaining(['row-start-2', 'col-start-1']));
    expect(classes(sa)).toEqual(expect.arrayContaining(['row-start-2', 'col-start-2']));

    fireEvent.click(screen.getByRole('button', { name: /^Stack/ }));
    expect(ws.snapshot.layout).toBe('stack');
    expect(classes(grid)).toContain('grid-rows-[auto_minmax(0,1fr)_auto_minmax(0,1fr)]');
    expect(screen.getByRole('button', { name: 'Bottom pane (tabs open here)' })).toBeTruthy();
    expect(classes(sb)).toEqual(expect.arrayContaining(['row-start-2', 'col-start-1']));
    expect(classes(sa)).toEqual(expect.arrayContaining(['row-start-4', 'col-start-1']));

    // Back to one pane: the focused (bottom) pane's tab stays.
    fireEvent.click(screen.getByRole('button', { name: /^Single pane \(layout now/ }));
    expect(ws.snapshot).toMatchObject({ layout: 'single', panes: [a.id, null] });
    expect(classes(sa)).toEqual(expect.arrayContaining(['row-start-2', 'col-start-1']));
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
    expect(removed.filter((n) => n === sa || n === sb || n === a.host.el || n === b.host.el)).toEqual([]);
    expect(slots()).toEqual([sa, sb]);
    expect(a.host.el.parentElement?.parentElement).toBe(sa);
    expect(b.host.el.parentElement?.parentElement).toBe(sb);
    expect(fake(a).start).toHaveBeenCalledTimes(1);
    expect(fake(b).start).toHaveBeenCalledTimes(1);
  });

  it("the pane head's buttons open the connection and resource dialogs", async () => {
    const { ws } = setup();
    const a = await open(ws, SHELL);
    const chip = screen.getByRole('button', { name: 'Connection: shell' });
    expect(chip.textContent).toBe('Connected · direct');
    fireEvent.click(screen.getByRole('button', { name: 'More: shell' }));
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

  it('the rail lists resources by machine, marks the open ones, and opens one here', async () => {
    const { ws } = setup();
    const rail = screen.getByRole('complementary', { name: 'Resources' });
    const group = await within(rail).findByRole('list', { name: 'alpha' });
    expect(
      within(group)
        .getAllByRole('button')
        .map((b) => b.textContent?.split(',')[0]?.trim()),
    ).toEqual([
      expect.stringContaining('shell'),
      expect.stringContaining('build'),
      expect.stringContaining('old'),
      expect.stringContaining('web'),
    ]);
    const old = within(group).getByRole('button', { name: /^old/ }) as HTMLButtonElement;
    expect(old.disabled).toBe(true);
    expect(old.textContent).toContain('exited');

    await act(async () => {
      fireEvent.click(within(group).getByRole('button', { name: /^web/ }));
    });
    await waitFor(() => expect(ws.snapshot.tabs.map((t) => t.resource.ref.id)).toEqual(['app_1']));
    expect(within(group).getByRole('button', { name: /^web/ }).textContent).toContain('open in a tab');
    expect(within(group).getByRole('button', { name: /^shell/ }).textContent).not.toContain('open in a tab');
    expect(location.pathname).toBe('/workspace');
  });

  it("the rail: an offline machine's resources come last, say so and do not open", async () => {
    const DOWN = machine('m_d', 'down', { online: false });
    const { ws } = setup([SHELL], () => [DOWN, ALPHA], {
      m_d: [term('trm_9', 'stale'), { ...WEB, ref: { kind: 'app', id: 'app_9' }, label: 'old web' }],
    });
    const rail = screen.getByRole('complementary', { name: 'Resources' });
    const down = await within(rail).findByRole('list', { name: 'down' });
    expect(
      within(rail)
        .getAllByRole('list')
        .map((l) => l.getAttribute('aria-label')),
    ).toEqual(['alpha', 'down']);
    const stale = within(down).getByRole('button', { name: /^stale/ }) as HTMLButtonElement;
    const web = within(down).getByRole('button', { name: /^old web/ }) as HTMLButtonElement;
    expect([stale.disabled, web.disabled]).toEqual([true, true]);
    expect(stale.textContent).toContain('machine offline, was running');
    expect(web.textContent).toContain('machine offline, was reachable');
    expect(stale.querySelector('.bg-green-600')).toBeNull();
    fireEvent.click(stale);
    expect(ws.snapshot.tabs).toHaveLength(0);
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
    // The rail follows the machine…
    const item = within(rail).getByRole('button', { name: /^shell/ }) as HTMLButtonElement;
    await waitFor(() => expect(item.querySelector('.bg-green-600')).toBeNull());
    // … the tab, its pane and its connection do not: a direct connection
    // outlives the machine's control channel.
    expect(ws.snapshot.tabs.map((t) => t.id)).toEqual([a.id]);
    expect(fake(a).close).not.toHaveBeenCalled();
    const tab = screen.getByTestId('tab-trm_1');
    expect(tab.getAttribute('data-status')).toBe('open');
    expect(tab.querySelector('.bg-green-600')).not.toBeNull();
    expect(screen.getByTestId('slot-trm_1').contains(a.host.el)).toBe(true);
    expect(screen.getByRole('button', { name: 'Connection: shell' }).textContent).toBe('Connected · direct');
    // Showing the open tab is still allowed: it opens nothing new.
    expect(item.disabled).toBe(false);
    expect(item.title).toBe('Open in a tab: show it');
  });

  it('the rail toggle hides the rail and is remembered', async () => {
    setup();
    await screen.findByRole('list', { name: 'alpha' });
    const toggle = screen.getByRole('button', { name: 'Resources' });
    const rail = screen.getByRole('complementary', { name: 'Resources' });
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(classes(rail)).not.toContain('hidden');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(classes(rail)).toContain('hidden');
    expect(localStorage.getItem(RAIL_KEY)).toBe('closed');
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

  it('Relay only reconnects through the relay, and closes the dialog', async () => {
    const { tab, dialog } = await dialogFor();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Relay only' }));
    expect(fake(tab).reconnect).toHaveBeenCalledWith('relay');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Connection' })).toBeNull());
  });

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
