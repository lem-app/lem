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

import { BrowsersIcon, TerminalIcon } from '@phosphor-icons/react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InventoryItem, MachineSummary } from '@/api/types';
import { useDialogs } from '@/components/dialogs/controller';
import { useLem } from '@/app-context';
import { useChromeAway, WorkspaceView } from '@/components/WorkspaceView';
import type { DashboardConfig } from '@/lib/config';
import type { CreateOutcome } from '@/components/dialogs/create';
import type { ConnSnapshot } from '@/runtime/connection';
import type { WorkspaceDoc } from '@/runtime/workspace-doc';
import { FULL_NOTICE, Workspaces, WorkspaceFull } from '@/runtime/workspace';
import { SharingStore } from '@/lib/share-store';
import { migrate } from '@/runtime/layout/migrate';
import { L, layoutOf, machine as mid, pid, row, col } from '@/test-layout';
import { navigate, WORKSPACES_PATH } from '@/lib/router';
import { viewKey } from '@/runtime/persist';
import { WorkspaceList } from './WorkspaceList';
import { COMPACT_QUERY, resetKeyboardState } from '@/lib/viewport';
import { fakeClock, list, machine, renderSignedIn } from '@/test-utils';
import { share } from '@/test-sharing';
import type { Api } from '@/api/client';
import { useSyncExternalStore, type ReactNode } from 'react';
import { CFG, ALPHA, term, SHELL, BUILD, OLD, WEB, fake, el, classes, open } from '@/test-workspace';
import { made, create } from '@/test-fake-conn';

vi.mock('@/runtime/connection', async () => ({
  ResourceConnection: (await import('@/test-fake-conn')).FakeConn,
}));
vi.mock('@/components/dialogs/create', async () => {
  const { create } = await import('@/test-fake-conn');
  return { useCreateResource: () => create };
});
vi.mock('@lem/runtime/lem-label.js', () => ({
  resourceOrigin: async () => 'https://rexample.u.lem.test',
  originCore: async () => 'example',
}));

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
  const ws = new Workspaces(CFG as unknown as DashboardConfig, {} as never, {} as never, 'u_1', undefined, {
    panes: true,
  });
  // A stored version 1, as the sync moves it to version 2 (layout/migrate.ts).
  if (stored !== null) {
    const m = migrate(stored);
    ws.adoptLayout(m.layout, m.selected);
  }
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

const slots = () => screen.getAllByTestId(/^slot-/);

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

describe('Workspace from the control plane', () => {
  it('comes back as it was left: its panes not connected yet, and only the ones shown connect, once confirmed', async () => {
    keep([{ item: SHELL }, { item: WEB }, { item: BUILD }], { layout: 'split', panes: [0, 2], focus: 1 });
    const { ws } = setup();
    // First paint, before the inventory: every pane, none connected.
    expect(ws.snapshot.tabs.map((t) => t.ref.id)).toEqual(['trm_1', 'app_1', 'trm_2']);
    expect(['trm_1', 'trm_2'].map(status)).toEqual(['idle', 'idle']);
    expect(made).toEqual([]);
    // The inventory confirms them: the two shown connect, the third waits.
    await waitFor(() => expect(status('trm_1')).toBe('open'));
    await waitFor(() => expect(status('trm_2')).toBe('open'));
    expect([...made].sort()).toEqual(['trm_1', 'trm_2']);
    expect(screen.getByTestId('slot-app_1').querySelector('iframe')).toBeNull();
    const before = slots();
    expect(before.map((s) => s.dataset.testid)).toEqual(['slot-trm_1', 'slot-app_1', 'slot-trm_2']);
    // Shown, it connects in its own slot; no slot moves.
    const app = ws.snapshot.tabs.find((t) => t.ref.id === 'app_1');
    if (app === undefined) throw new Error('no tab');
    act(() => ws.show(app.id));
    await waitFor(() => expect(status('app_1')).toBe('open'));
    expect(made).toHaveLength(3);
    expect(slots()).toEqual(before);
    const shown = ws.snapshot.tabs.find((t) => t.ref.id === 'app_1');
    if (shown === undefined) throw new Error('no tab');
    expect(screen.getByTestId('slot-app_1').contains(el(shown))).toBe(true);
  });

  it('a tab whose resource is gone or ended is dropped', async () => {
    keep([{ item: SHELL }, { item: OLD }, { item: term('trm_9', 'gone') }], { panes: [2, null] });
    const { ws } = setup();
    expect(ws.snapshot.tabs).toHaveLength(3);
    await waitFor(() => expect(ws.snapshot.tabs.map((t) => t.ref.id)).toEqual(['trm_1']));
    // Neither dropped one ever connected.
    expect(made.filter((r) => r !== 'trm_1')).toEqual([]);
  });

  it('a tab on an offline machine says so, connects nothing, and connects once the machine is back', async () => {
    let online = false;
    keep([{ item: SHELL }]);
    setup([SHELL], () => [{ ...ALPHA, online, last_seen: Date.now() - 60_000 }]);
    await waitFor(() => expect(status('trm_1')).toBe('offline'));
    expect(screen.getByText('alpha is offline. shell connects once it is back.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Connection: shell' }).textContent).toBe('Machine offline');
    expect(made).toEqual([]);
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
    const { ws } = setup();
    await waitFor(() => expect(status('trm_1')).toBe('open'));
    expect(made).toEqual(['trm_1']);
    const build = ws.snapshot.tabs.find((t) => t.ref.id === 'trm_2');
    if (build === undefined) throw new Error('no tab');
    act(() => ws.show(build.id));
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
    const ws = new Workspaces(CFG as unknown as DashboardConfig, {} as never, {} as never, 'u_1', undefined, {
      panes: true,
    });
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
  it('refuses another pane, says why, and the notice can be dismissed', async () => {
    // The machines cannot be read: no pane is dropped meanwhile.
    const { ws } = setup([], () => {
      throw new Error('down');
    });
    // 50 panes, five to a workspace.
    act(() =>
      ws.adoptLayout(
        layoutOf(...Array.from({ length: 10 }, (_, w) => row(...[1, 2, 3, 4, 5].map((k) => L(w * 5 + k))))),
      ),
    );
    expect(ws.snapshot.tabs).toHaveLength(50);
    let refused: unknown = null;
    await act(async () => {
      await ws.open(ALPHA.machine_id, ALPHA.alias, WEB).catch((e: unknown) => (refused = e));
    });
    expect(refused).toBeInstanceOf(WorkspaceFull);
    expect(screen.getByTestId('workspace-notice').textContent).toContain(FULL_NOTICE);
    expect(ws.snapshot.tabs.some((t) => t.ref.id === 'app_1')).toBe(false);
    fireEvent.click(within(screen.getByTestId('workspace-notice')).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByTestId('workspace-notice')).toBeNull();
  });
});

describe("A pane's another-one-beside button", () => {
  /** The another-one-beside item of the More menu of the pane of `label`,
   * or null where it cannot be done (the menu closed again). */
  function besideItem(label: string, name: string): HTMLElement | null {
    fireEvent.click(screen.getByRole('button', { name: `More: ${label}` }));
    const item = screen.queryByRole('menuitem', { name });
    if (item === null) fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    return item;
  }
  /** Chooses it, once the inventory says its machine is online. */
  async function plus(label: string, name: string) {
    await waitFor(() => {
      const item = besideItem(label, name);
      if (item === null) throw new Error(`no ${name}`);
      act(() => {
        fireEvent.click(item);
      });
    });
    await act(async () => {});
  }

  it('is never a plus nor the clipboard’s Copy: an app’s draws two windows, a terminal’s a prompt', async () => {
    // Each icon as Phosphor draws it, to compare the items' with.
    const drawn = (icon: ReactNode) => {
      const r = render(<>{icon}</>);
      const svg = r.container.innerHTML;
      r.unmount();
      return svg;
    };
    const WINDOWS = drawn(<BrowsersIcon aria-hidden="true" />);
    const PROMPT = drawn(<TerminalIcon aria-hidden="true" />);
    const icon = (item: HTMLElement | null) => item?.querySelector('svg')?.outerHTML;
    const { ws } = setup();
    await open(ws, WEB);
    await waitFor(() => expect(icon(besideItem('web', 'Open web in another tab'))).toBe(WINDOWS));
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    const a = await open(ws, SHELL);
    act(() => ws.show(a.id));
    await waitFor(() => expect(icon(besideItem('shell', 'New terminal on alpha'))).toBe(PROMPT));
  });

  it('an app: another tab onto it, with its own frame and connection; lists still show the one there is', async () => {
    const { ws } = setup();
    const a = await open(ws, WEB);
    await plus('web', 'Open web in another tab');
    await waitFor(() => expect(ws.snapshot.tabs).toHaveLength(2));
    const [first, second] = ws.snapshot.tabs;
    if (first === undefined || second === undefined) throw new Error('two tabs');
    expect(first.id).toBe(a.id);
    expect(second.id).not.toBe(a.id);
    await waitFor(() => expect(made).toEqual(['app_1', 'app_1']));
    expect(screen.getAllByTestId('slot-app_1').map((s) => s.dataset.tab)).toEqual([first.id, second.id]);
    await waitFor(() => expect(fake(second).start).toHaveBeenCalledTimes(1));
    expect(el(first)).not.toBe(el(second));
    // Opening the app again shows a pane there is; it makes no third.
    await open(ws, WEB);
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
    await plus('shell', 'New terminal on alpha');
    await waitFor(() => expect(ws.snapshot.tabs.map((t) => t.ref.id)).toEqual(['trm_1', 'trm_5', 'app_1']));
    expect(create).toHaveBeenCalledTimes(1);
    const [machineId, doc] = create.mock.calls[0] ?? [];
    expect(machineId).toBe(ALPHA.machine_id);
    expect(doc).toMatchObject({ kind: 'terminal.create', args: { label: 'shell 2' } });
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
    await plus('Shell 3', 'New terminal on alpha');
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(create.mock.calls[0]?.[1]).toMatchObject({ args: { label: 'Shell 4' } });
  });

  it('the machine offline (the tab still connected): neither can be chosen, as no create can', async () => {
    let online = true;
    const { ws, store } = setup([SHELL, WEB], () => [{ ...ALPHA, online }]);
    await open(ws, SHELL);
    await waitFor(() => expect(besideItem('shell', 'New terminal on alpha')).not.toBeNull());
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    online = false;
    await act(async () => {
      await store.reload();
    });
    await waitFor(() => expect(besideItem('shell', 'New terminal on alpha')).toBeNull());
    expect(ws.snapshot.tabs[0]?.idle).toBeNull();
    const w = await open(ws, WEB);
    act(() => ws.show(w.id));
    expect(besideItem('web', 'Open web in another tab')).toBeNull();
    expect(create).not.toHaveBeenCalled();
  });

  it('a terminal not made: the terminal dialog, preset to the machine', async () => {
    create.mockResolvedValue({ kind: 'error', message: 'no' });
    const { ws } = setup();
    await open(ws, SHELL);
    await plus('shell', 'New terminal on alpha');
    await waitFor(() => expect(current()).toEqual({ kind: 'terminal', machineId: ALPHA.machine_id }));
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
    const lists: Record<string, InventoryItem[]> = { [ALPHA.machine_id]: [SHELL] };
    const { ws, store } = setup([], () => [ALPHA], lists);
    await open(ws, SHELL);
    await waitFor(() => expect(store.getSnapshot().loading).toBe(false));
    // Made from another device after the list was read.
    lists[ALPHA.machine_id] = [SHELL, term('trm_9', 'shell 2')];
    await plus('shell', 'New terminal on alpha');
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
    await plus('shell', 'New terminal on alpha');
    await waitFor(() => expect(current()).toEqual({ kind: 'terminal', machineId: ALPHA.machine_id }));
    expect(create).toHaveBeenCalledTimes(2);
    expect(ws.snapshot.tabs).toHaveLength(1);
  });

  it('another refusal is not retried: the terminal dialog at once', async () => {
    create.mockResolvedValue({ kind: 'error', code: 'unavailable', message: 'engine is reconciling' });
    const { ws } = setup();
    await open(ws, SHELL);
    await plus('shell', 'New terminal on alpha');
    await waitFor(() => expect(current()).toEqual({ kind: 'terminal', machineId: ALPHA.machine_id }));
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
    const ws = new Workspaces(CFG as unknown as DashboardConfig, {} as never, {} as never, 'u_1', undefined, {
      panes: true,
    });
    const r = renderSignedIn(<Shell />, { api, lem: { workspace: ws }, sharing });
    await screen.findByRole('region', { name: 'Workspace' });
    return { ...r, ws, keyboard };
  }

  const region = () => screen.getByRole('region', { name: 'Workspace' });
  const hidden = (el: HTMLElement) => classes(el).includes('hidden');
  /** The chrome over the pane: shown, or stepped aside. */
  const chrome = () => ({ away: region().getAttribute('data-typing') === 'true' });

  // The chrome steps aside CHROME_AWAY_AFTER into typing: on a fake clock,
  // waiting past it costs no real time.
  beforeEach(() => {
    fakeClock();
    resetKeyboardState();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('a terminal focused, the keyboard up: the chrome steps aside; all back with the keyboard', async () => {
    const { ws, keyboard } = await shell();
    const t = await open(ws, SHELL);
    expect(chrome()).toEqual({ away: false });
    act(() => el(t).focus());
    expect(document.activeElement).toBe(el(t));
    keyboard(true);
    await waitFor(() => expect(chrome()).toEqual({ away: true }));
    keyboard(false);
    expect(chrome()).toEqual({ away: false });
  });

  it('comes back at once when the focus leaves the terminal, the keyboard still up', async () => {
    const { ws, keyboard } = await shell();
    const t = await open(ws, SHELL);
    act(() => el(t).focus());
    keyboard(true);
    await waitFor(() => expect(chrome().away).toBe(true));
    act(() => el(t).blur());
    await waitFor(() => expect(chrome()).toEqual({ away: false }));
  });

  it('not on a phone, the keyboard down, or an app focused: the chrome stays', async () => {
    const wide = await shell(false);
    const t = await open(wide.ws, SHELL);
    act(() => el(t).focus());
    wide.keyboard(true);
    await act(() => vi.advanceTimersByTimeAsync(400));
    expect(chrome()).toEqual({ away: false });
    cleanup();
    vi.unstubAllGlobals();
    fakeClock();
    resetKeyboardState();

    const down = await shell();
    const t2 = await open(down.ws, SHELL);
    act(() => el(t2).focus());
    await act(() => vi.advanceTimersByTimeAsync(400));
    expect(chrome()).toEqual({ away: false });
    cleanup();
    vi.unstubAllGlobals();
    fakeClock();
    resetKeyboardState();

    const app = await shell();
    const a = await open(app.ws, WEB);
    act(() => el(a).focus());
    app.keyboard(true);
    await act(() => vi.advanceTimersByTimeAsync(400));
    expect(chrome()).toEqual({ away: false });
  });

  it('full screen keeps its own layout', async () => {
    const { ws, keyboard } = await shell();
    const t = await open(ws, SHELL);
    act(() => ws.maximize(t.id));
    act(() => el(t).focus());
    keyboard(true);
    await act(() => vi.advanceTimersByTimeAsync(400));
    expect(region().getAttribute('data-typing')).toBeNull();
    expect(region().getAttribute('data-full')).toBe('page');
  });

  it("a guest's terminal: the line saying whose it is stays over the pane", async () => {
    const { ws, keyboard } = await shell();
    let id = '';
    await act(async () => {
      id = await ws.openShared(
        share({
          id: 'shr_g',
          machine_id: 'm_01JDX5Q0Z8K3M4N5P6R7S8T9MB',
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
    await waitFor(() => expect(chrome()).toEqual({ away: true }));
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

describe("A guest's pane beside the user's own", () => {
  /** shell, the user's own, and a terminal shared with them, each in a pane. */
  async function both() {
    // Comfortable panes: their headers have a border, which a guest's tints.
    localStorage.setItem(viewKey('u_1'), JSON.stringify({ style: 'comfortable' }));
    const api = {
      machines: async () => ({ machines: [ALPHA] }),
      resources: async (id: string) => list(id, [SHELL, WEB]),
      shares: async () => ({ shares: [] }),
    };
    const sharing = new SharingStore(api as unknown as Api, { on: true });
    await sharing.refresh('owned');
    const ws = new Workspaces(CFG as unknown as DashboardConfig, {} as never, {} as never, 'u_1', undefined);
    renderSignedIn(<WorkspaceView visible />, { api, lem: { workspace: ws }, sharing });
    const own = await open(ws, SHELL);
    // An empty pane beside shell, where the share's pane goes.
    act(() => {
      ws.splitPane(own.id, 'right');
    });
    let id = '';
    await act(async () => {
      id = await ws.openShared(
        share({
          id: 'shr_g',
          machine_id: 'm_01JDX5Q0Z8K3M4N5P6R7S8T9MB',
          resource: 'trm_g',
          role: 'terminal.typist',
          state: 'active',
          owner_id: 'u_o',
          owner_name: 'Alice',
        }),
        { label: 'theirs', machine: 'their-laptop', owner: 'Alice' },
      );
    });
    // Both shown, side by side; the keys in neither.
    act(() => screen.getByRole('region', { name: 'Workspace' }).focus());
    const head = (pane: string) => {
      const el = screen.getAllByTestId('pane-head').find((h) => h.getAttribute('data-pane') === pane);
      if (el === undefined) throw new Error(`no header for ${pane}`);
      return el;
    };
    return { ws, own: head(own.id), guest: head(id) };
  }
  /** The words of the items of a header's More. */
  const more = (h: HTMLElement, label: string) => {
    fireEvent.click(within(h).getByRole('button', { name: `More: ${label}` }));
    const items = within(screen.getByRole('menu', { name: `More: ${label}` }))
      .getAllByRole('menuitem')
      .map((e) => e.textContent ?? '');
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    return items;
  };

  it("a guest's pane's More offers nothing of the owner's: no another one beside, rename, details or share", async () => {
    const { own, guest } = await both();
    const mine = more(own, 'shell');
    expect(mine).toEqual(expect.arrayContaining(['New terminal on alpha', 'Rename…', 'Details']));
    const theirs = more(guest, 'theirs');
    expect(theirs).toContain('Close pane');
    for (const owners of ['New terminal on', 'Rename…', 'Details', 'Share…', 'Stop sharing'])
      expect(
        theirs.some((t) => t.startsWith(owners)),
        `${owners} on a guest's pane`,
      ).toBe(false);
  });

  it("a guest's pane is marked by Lem (the mark, the tint, read out as someone else's); the user's own is not", async () => {
    const { own, guest } = await both();
    expect(guest.getAttribute('data-tone')).not.toBe('active');
    expect(within(guest).getByTestId('guest-marker').textContent).toBe('Shared with you');
    expect(guest.className.split(/\s+/)).toContain('border-sky-500');
    expect(guest.getAttribute('aria-label')).toMatch(/, someone else's$/);
    expect(within(own).queryByTestId('guest-marker')).toBeNull();
    expect(own.className.split(/\s+/)).not.toContain('border-sky-500');
    expect(own.getAttribute('aria-label')).not.toMatch(/someone else's/);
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
