// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { menusSettled } from '@lem/design-system/react/menu';
import type { InventoryItem, MachineSummary } from '@/api/types';
import { useDialogs } from '@/components/dialogs/controller';
import { useLem } from '@/app-context';
import { useChromeAway, WorkspaceView } from '@/components/WorkspaceView';
import type { DashboardConfig } from '@/lib/config';
import type { CreateOutcome } from '@/components/dialogs/create';
import type { WorkspaceDoc } from '@/runtime/workspace-doc';
import { REFUSED, Workspaces } from '@/runtime/workspace';
import { SharingStore } from '@/lib/share-store';
import { migrate } from '@/runtime/layout/migrate';
import { viewKey } from '@/runtime/persist';
import { COMPACT_QUERY, resetKeyboardState } from '@/lib/viewport';
import { fakeClock, list, machine, renderSignedIn } from '@/test-utils';
import { share } from '@/test-sharing';
import type { Api } from '@/api/client';
import { useSyncExternalStore } from 'react';
import { CFG, ALPHA, MINTED, term, SHELL, BUILD, OLD, WEB, el, classes, open } from '@/test-workspace';
import { made, create, type FakeConn } from '@/test-fake-conn';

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

function Current() {
  const { current } = useDialogs();
  return <output data-testid="dialog">{JSON.stringify(current)}</output>;
}
const current = (): unknown => JSON.parse(screen.getByTestId('dialog').textContent ?? 'null');

function setup(
  items: InventoryItem[] = [SHELL, BUILD, OLD, WEB],
  machines: () => MachineSummary[] = () => [ALPHA],
  lists: Record<string, InventoryItem[]> = {},
) {
  const ws = new Workspaces(CFG as unknown as DashboardConfig, {} as never, {} as never, 'u_1', undefined, {
    panes: true,
  });
  // Migrated as the sync does it.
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

let stored: WorkspaceDoc | null = null;

beforeEach(() => {
  stored = null;
  localStorage.clear();
  made.length = 0;
  create.mockReset();
  history.replaceState(null, '', '/workspace');
});

// Panes are given by tab index.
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
});

describe('A pane waiting for its turn to connect', () => {
  it('says so in fixed words with the time left, as a status with nothing to press', async () => {
    keep([{ item: SHELL }]);
    const { ws } = setup([SHELL]);
    await waitFor(() => expect(status('trm_1')).toBe('open'));
    const conn = ws.snapshot.tabs[0]?.conn as unknown as FakeConn;
    act(() => conn.set({ status: 'connecting', path: null, wait: 9 }));
    const card = screen.getByTestId('pane-waiting');
    expect([...card.querySelectorAll('p')].map((p) => p.textContent)).toEqual([
      'Waiting to connect',
      'Lem starts a few connections at a time',
      'About 9 s',
    ]);
    expect(within(card).queryAllByRole('button')).toEqual([]);
    expect(card.querySelector('a, input, [tabindex]')).toBeNull();
    expect(within(card).getByRole('status').textContent).not.toContain('About');
    expect(screen.getByRole('button', { name: 'Connection: shell' }).textContent).toBe('Waiting to connect');
    act(() => conn.set({ wait: 8 }));
    expect(card.textContent).toContain('About 8 s');
    // A screen that is not live has the words that say so.
    act(() => conn.set({ kept: true }));
    expect(screen.queryByTestId('pane-waiting')).toBeNull();
    expect(screen.getByText('Connecting to shell on alpha…')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Connection: shell' }).textContent).toBe('Connecting…');
    act(() => conn.set({ kept: undefined }));
    expect(screen.getByTestId('pane-waiting')).toBeTruthy();
    // Its turn came: the usual words again.
    act(() => conn.set({ wait: undefined }));
    expect(screen.queryByTestId('pane-waiting')).toBeNull();
    expect(screen.getByText('Connecting to shell on alpha…')).toBeTruthy();
  });
});

it('a pane with nowhere to move can still be split, from the menu under its name', async () => {
  keep([{ item: SHELL }]);
  setup([SHELL]);
  await waitFor(() => expect(status('trm_1')).toBe('open'));
  fireEvent.click(screen.getByRole('button', { name: 'shell on alpha' }));
  expect(screen.getByRole('menuitem', { name: 'Details' })).toBeTruthy();
  fireEvent.click(screen.getByRole('menuitem', { name: 'Move' }));
  expect(
    within(screen.getByRole('menu', { name: 'Move' }))
      .getAllByRole('menuitem')
      .map((e) => e.textContent),
  ).toEqual(['Split right', 'Split down']);
});

describe('New pane, on the bar', () => {
  // The bar takes no press where a menu lay a moment ago, the test before's included.
  beforeEach(() => waitFor(() => expect(menusSettled()).toBe(true)));
  const button = (label: string) =>
    within(screen.getByRole('group', { name: `Terminal: ${label} on ${MINTED.alias}` })).getByRole('button', {
      name: 'New pane',
    });
  const picker = () => within(screen.getByTestId('empty-pane')).getByRole('textbox');
  const start = async () => {
    const r = setup([SHELL, BUILD], () => [MINTED]);
    await open(r.ws, SHELL, MINTED);
    return r;
  };

  it('opens an empty pane whose field has the keys; where one is there already it leads to that one', async () => {
    const { ws } = await start();
    const shell = ws.snapshot.tabs[0]?.id ?? '';
    fireEvent.click(button('shell'));
    expect(screen.getAllByTestId('pane-head')).toHaveLength(2);
    expect(document.activeElement).toBe(picker());
    act(() => {
      picker().blur();
      ws.select(shell);
    });
    fireEvent.click(button('shell'));
    expect(screen.getAllByTestId('pane-head')).toHaveLength(2);
    expect(ws.snapshot.tiles?.selected).toBe('');
    expect(document.activeElement).toBe(picker());
    act(() => ws.zoom(shell));
    expect(screen.queryByTestId('empty-pane')).toBeNull();
    fireEvent.click(button('shell'));
    expect(document.activeElement, 'a zoomed pane hid the empty one').toBe(picker());
    expect(
      within(screen.getByRole('group', { name: 'Empty pane' })).queryByRole('button', { name: 'New pane' }),
    ).toBeNull();
  });

  it('with all the panes a workspace holds, says so and opens none; with an empty one among them, leads there', async () => {
    const { ws } = await start();
    const shell = ws.snapshot.tabs[0]?.id ?? '';
    for (let i = 2; i <= 8; i++) {
      act(() => void ws.splitPane(shell, 'right'));
      if (i === 8) expect(button('shell').getAttribute('aria-disabled')).toBeNull();
      await open(ws, term(`trm_n${i}`, `n${i}`), MINTED);
    }
    expect(button('shell').title).toBe(REFUSED.leaves);
    fireEvent.click(button('shell'));
    expect(screen.getAllByTestId('pane-head')).toHaveLength(8);
    expect(screen.queryByTestId('empty-pane')).toBeNull();
  });
});

describe("A pane's New terminal", () => {
  function besideItem(label: string, name: string): HTMLElement | null {
    fireEvent.click(screen.getByRole('button', { name: `${label} on alpha` }));
    const item = screen.queryByRole('menuitem', { name });
    if (item === null) fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    return item;
  }
  // Retried: the item appears only once the inventory says the machine is online.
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
    await plus('Shell 3', 'New terminal');
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(create.mock.calls[0]?.[1]).toMatchObject({ args: { label: 'Shell 4' } });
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
    lists[ALPHA.machine_id] = [SHELL, term('trm_9', 'shell 2')];
    await plus('shell', 'New terminal');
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
    await plus('shell', 'New terminal');
    await waitFor(() => expect(current()).toEqual({ kind: 'terminal', machineId: ALPHA.machine_id }));
    expect(create).toHaveBeenCalledTimes(2);
    expect(ws.snapshot.tabs).toHaveLength(1);
  });

  it('another refusal is not retried: the terminal dialog at once', async () => {
    create.mockResolvedValue({ kind: 'error', code: 'unavailable', message: 'engine is reconciling' });
    const { ws } = setup();
    await open(ws, SHELL);
    await plus('shell', 'New terminal');
    await waitFor(() => expect(current()).toEqual({ kind: 'terminal', machineId: ALPHA.machine_id }));
    expect(create).toHaveBeenCalledTimes(1);
  });
});

// Wired as AppShell wires it.
function Shell() {
  const { workspace } = useLem();
  const full = useSyncExternalStore(workspace.subscribe, () => workspace.snapshot.full !== null);
  const away = useChromeAway(true, full);
  return <WorkspaceView visible typing={away} />;
}

describe('Typing on a phone', () => {
  // Sized as Android's Chrome sizes the page.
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
  const chrome = () => ({ away: region().getAttribute('data-typing') === 'true' });

  beforeEach(() => {
    fakeClock();
    resetKeyboardState();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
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
    for (let n: HTMLElement | null = line; n !== null && n !== region(); n = n.parentElement) {
      expect(hidden(n), n.className).toBe(false);
    }
  });
});

describe("A guest's pane beside the user's own", () => {
  async function both() {
    // Only comfortable panes have the header border that a guest's tints.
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
    // The keys in neither, so no header has the active tone.
    act(() => screen.getByRole('region', { name: 'Workspace' }).focus());
    const head = (pane: string) => {
      const el = screen.getAllByTestId('pane-head').find((h) => h.getAttribute('data-pane') === pane);
      if (el === undefined) throw new Error(`no header for ${pane}`);
      return el;
    };
    return { ws, own: head(own.id), guest: head(id) };
  }
  const more = (h: HTMLElement, label: string) => {
    fireEvent.click(within(h).getByTestId('pane-name'));
    const items = within(screen.getByRole('menu', { name: new RegExp(`^${label} on `) }))
      .getAllByRole('menuitem')
      .map((e) => e.textContent ?? '');
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    return items;
  };

  it("the menu of a guest's pane offers nothing of the owner's: no files, another one beside, rename or share", async () => {
    const { ws, own, guest } = await both();
    // Even where a guest's frame claims there is something to ask about.
    act(() => {
      const tabs = ws.snapshot.tabs as unknown as { host: { setAgentSetup(on: boolean): void } }[];
      for (const t of tabs) t.host.setAgentSetup(true);
    });
    const mine = more(own, 'shell');
    expect(mine).toEqual(
      expect.arrayContaining(['Files', 'Agent view', 'New terminal', 'Rename…', 'Details']),
    );
    expect(mine.filter((t) => /^Move|^Even sizes/.test(t))).toEqual(['Move']);
    const theirs = more(guest, 'theirs');
    // The connection alone: the rest of the details are the owner's.
    expect(theirs).toContain('Details');
    for (const owners of ['Files', 'Agent view', 'New terminal', 'Rename…', 'Share…', 'Stop sharing'])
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

describe("A line that comes under a pane's header", () => {
  let resized: (() => void)[] = [];
  beforeEach(() => {
    resized = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly fn: () => void) {}
        observe() {
          resized.push(this.fn);
        }
        disconnect() {
          resized = resized.filter((fn) => fn !== this.fn);
        }
      },
    );
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      ...{ x: 0, y: 0, left: 0, top: 0, right: 1000, bottom: 600, width: 1000, height: 600 },
      toJSON: () => ({}),
    });
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.querySelector('[data-testid="shared-line"]') === null ? 24 : 57;
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function pane() {
    let shares: ReturnType<typeof share>[] = [];
    const api = {
      machines: async () => ({ machines: [ALPHA] }),
      resources: async (id: string) => list(id, [SHELL]),
      shares: async () => ({ shares }),
    };
    const sharing = new SharingStore(api as unknown as Api, { on: true });
    await sharing.refresh('owned');
    const ws = new Workspaces(CFG as unknown as DashboardConfig, {} as never, {} as never, 'u_1', undefined);
    renderSignedIn(<WorkspaceView visible />, { api, lem: { workspace: ws }, sharing });
    await open(ws, SHELL);
    const settling = () => screen.getByTestId('panes').getAttribute('data-settling') === 'true';
    await waitFor(() => expect(settling()).toBe(false));
    const accepted = async () => {
      shares = [share({ machine_id: ALPHA.machine_id, resource: 'trm_1', state: 'active' })];
      await act(() => sharing.refresh('owned'));
      act(() => resized.forEach((fn) => fn()));
      expect(settling()).toBe(true);
    };
    return { ws, accepted, line: () => screen.getByTestId('shared-line') };
  }

  it("leaves the pane's open menu open", async () => {
    const { accepted, line } = await pane();
    fireEvent.click(screen.getByTestId('pane-name'));
    await accepted();
    expect(line()).toBeTruthy();
    expect(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Details' })).toBeTruthy();
  });

  it("leaves the header's own row to the pointer, and takes no press itself until the panes settle", async () => {
    const { accepted, line } = await pane();
    await accepted();
    expect(screen.getByTestId('pane-head').getAttribute('data-inert')).toBeNull();
    expect(line().closest('[data-inert]')).not.toBeNull();
    await waitFor(() => expect(line().closest('[data-inert]')).toBeNull());
  });

  it('the panes settle after a press on a frame, whose lift the frame may keep', async () => {
    const { accepted } = await pane();
    const frame = document.createElement('iframe');
    screen.getByTestId('panes').append(frame);
    fireEvent.pointerDown(frame);
    await accepted();
    await waitFor(() => expect(screen.getByTestId('panes').getAttribute('data-settling')).toBeNull());
    frame.remove();
  });

  it('a header back from full screen takes no press until the panes settle, though its pane is where it was', async () => {
    const { ws } = await pane();
    const inert = () => screen.getByTestId('pane-head').getAttribute('data-inert');
    act(() => ws.maximize(ws.snapshot.tabs[0]?.id ?? ''));
    expect(screen.queryByTestId('pane-head')).toBeNull();
    act(() => ws.restore());
    expect(inert()).toBe('true');
    await waitFor(() => expect(inert()).toBeNull());
  });
});
