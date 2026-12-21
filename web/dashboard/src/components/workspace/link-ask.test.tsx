// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppDiscovery, DiscoverOutcome } from '@/api/discover';
import type { AppItem, FrameLink, InventoryItem } from '@/api/types';
import { WorkspaceView } from '@/components/WorkspaceView';
import { ARM_MS } from '@/lib/arming';
import type { DashboardConfig } from '@/lib/config';
import { Workspaces, type Tab } from '@/runtime/workspace';
import { linkTaken, LinkRate, LINK_RATE_MS } from '@/runtime/local-link';
import { create, made, pages } from '@/test-fake-conn';
import { FrameHost } from '@/runtime/frame-host';
import { share } from '@/test-sharing';
import { fakeClock, list, renderSignedIn } from '@/test-utils';
import { ALPHA, CFG, SHELL, WEB, el, open } from '@/test-workspace';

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
const discovered = vi.hoisted(() => ({ out: null as DiscoverOutcome | null }));
vi.mock('@/api/discover', async (orig) => ({
  ...(await orig<typeof import('@/api/discover')>()),
  discoverApps: async () => discovered.out ?? { kind: 'unsupported' },
}));

const VITE: AppItem = {
  ...WEB,
  ref: { kind: 'app', id: 'app_2' },
  label: 'Vite',
  upstream: { kind: 'loopback', port: 5173, family: 'v4' },
};

const listed = (listeners: AppDiscovery['listeners']): DiscoverOutcome => ({
  kind: 'listed',
  discovery: { v: 1, listeners, truncated: false },
});

async function setup(items: InventoryItem[] = [SHELL, WEB]) {
  const ws = new Workspaces(CFG as unknown as DashboardConfig, {} as never, {} as never, 'u_1', undefined, {
    panes: true,
  });
  renderSignedIn(<WorkspaceView visible />, {
    api: {
      machines: async () => ({ machines: [ALPHA] }),
      resources: async (id: string) => list(id, items),
    },
    lem: { workspace: ws },
  });
  const shell = await open(ws, SHELL);
  await waitFor(() => expect(screen.getByTestId(`slot-${SHELL.ref.id}`)).toBeTruthy());
  return { ws, shell };
}

const link = (port: number, path?: string, hash?: string): FrameLink => ({
  v: 1,
  t: 'link',
  port,
  ...(path === undefined ? {} : { path }),
  ...(hash === undefined ? {} : { hash }),
});

// What the frame's message reaches once FrameHost took it (frame-host.test.ts covers that).
function say(t: Tab, m: FrameLink): void {
  if (t.host === null || t.host.onLink === null) throw new Error('no link handler');
  const on = t.host.onLink;
  act(() => on(m));
}

/** The user's press in the frame gives it the keys. */
const pressIn = (t: Tab) => act(() => el(t).focus());

const tabOf = (ws: Workspaces, id: string) => ws.snapshot.tabs.find((t) => t.ref.id === id);
const armed = () => act(() => vi.advanceTimersByTimeAsync(ARM_MS + 100));
const click = (b: HTMLElement) => {
  fireEvent.pointerDown(b);
  fireEvent.click(b, { detail: 1 });
};
const arm = (name: string): HTMLElement => {
  const b = document.querySelector<HTMLElement>(`[data-arm="${name}"]`);
  if (b === null) throw new Error(`no ${name}`);
  return b;
};

beforeEach(() => {
  fakeClock();
  localStorage.clear();
  made.length = 0;
  pages.clear();
  create.mockReset();
  discovered.out = null;
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  history.replaceState(null, '', '/workspace');
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('A link to the machine itself, pressed in a terminal', () => {
  it('a bare port opens the app of that machine with that port beside the terminal, asking nothing', async () => {
    const { ws, shell } = await setup();
    await waitFor(() => expect(ws).toBeTruthy());
    pressIn(shell);
    say(shell, link(8080));
    await waitFor(() => expect(tabOf(ws, WEB.ref.id)).toBeDefined());
    expect(create).not.toHaveBeenCalled();
    expect(screen.queryByTestId('link-ask')).toBeNull();
    expect(pages.get(WEB.ref.id)).toEqual({});
  });

  it('a page of an app that exists asks first, with the whole address, and opens there only on the armed click', async () => {
    const { ws, shell } = await setup();
    pressIn(shell);
    say(shell, link(8080, '/admin?tab=2', '#users'));
    expect(screen.getByTestId('link-address').textContent).toBe('localhost:8080/admin?tab=2#users');
    expect(screen.getByTitle('Open this page of web?')).toBeTruthy();
    // Nothing opens before the click, and a click before the wait is over counts for nothing.
    await act(async () => {});
    expect(tabOf(ws, WEB.ref.id)).toBeUndefined();
    click(arm('link-open'));
    await act(async () => {});
    expect(tabOf(ws, WEB.ref.id)).toBeUndefined();
    await armed();
    click(arm('link-open'));
    await waitFor(() => expect(tabOf(ws, WEB.ref.id)).toBeDefined());
    expect(pages.get(WEB.ref.id)).toEqual({ path: '/admin?tab=2', hash: '#users' });
    expect(create).not.toHaveBeenCalled();
    expect(screen.queryByTestId('link-ask')).toBeNull();
  });

  it('a page of an app open already asks too, and the pane goes there only on the armed click', async () => {
    const { ws, shell } = await setup();
    await open(ws, WEB);
    const post = vi.spyOn(FrameHost.prototype, 'post');
    const gone = () => post.mock.calls.map(([m]) => m).filter((m) => m.t === 'go');
    pressIn(shell);
    say(shell, link(8080, '/', '#/settings'));
    expect(screen.getByTestId('link-address').textContent).toBe('localhost:8080/#/settings');
    click(arm('link-open'));
    await act(async () => {});
    expect(gone(), 'went before the armed click').toEqual([]);
    await armed();
    click(arm('link-open'));
    await act(async () => {});
    expect(gone()).toEqual([{ v: 1, t: 'go', path: '/', hash: '#/settings' }]);
    expect(made.filter((r) => r === WEB.ref.id)).toHaveLength(1);
    expect(ws.shownPanes()).toContain(tabOf(ws, WEB.ref.id)?.id);
  });

  it('a long address is shown whole', async () => {
    const { shell } = await setup();
    const path = `/${'a'.repeat(1500)}?q=${'b'.repeat(500)}`;
    const hash = `#${'c'.repeat(400)}end`;
    pressIn(shell);
    say(shell, link(8080, path, hash));
    expect(screen.getByTestId('link-address').textContent).toBe(`localhost:8080${path}${hash}`);
  });

  it('a long address that scrolls arms nothing until its end has been in view', async () => {
    // The box shows 100 px of 500: the tail, where ?delete=1 could sit, is out of view.
    const box = { scrollTop: 0 };
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(500);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(100);
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'get').mockImplementation(() => box.scrollTop);
    const { ws, shell } = await setup();
    pressIn(shell);
    say(shell, link(8080, `/${'a'.repeat(1900)}?delete=1`));
    await armed();
    await armed();
    click(arm('link-open'));
    await act(async () => {});
    expect(tabOf(ws, WEB.ref.id)).toBeUndefined();
    expect(arm('link-open').getAttribute('aria-disabled')).toBe('true');
    // Scrolled to the end: the wait starts then.
    box.scrollTop = 400;
    fireEvent.scroll(screen.getByTestId('link-address'));
    await armed();
    click(arm('link-open'));
    await waitFor(() => expect(tabOf(ws, WEB.ref.id)).toBeDefined());
    expect(pages.get(WEB.ref.id)).toEqual({ path: `/${'a'.repeat(1900)}?delete=1` });
  });

  it('the step that opens a port another program serves shows the address too, under the same rule', async () => {
    discovered.out = listed([{ port: 5173, addr: '127.0.0.1', foreign: true, uid: 4242 }]);
    const box = { scrollTop: 400 };
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(500);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(100);
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'get').mockImplementation(() => box.scrollTop);
    const { shell } = await setup();
    pressIn(shell);
    say(shell, link(5173, '/admin', '#users'));
    create.mockResolvedValueOnce({ kind: 'approval', listener: { uid: 4242 } });
    await armed();
    click(arm('link-open'));
    // The next step comes with the box back at its start.
    box.scrollTop = 0;
    await waitFor(() => expect(document.querySelector('[data-arm="link-anyway"]')).not.toBeNull());
    expect(screen.getByTestId('link-address').textContent).toBe('localhost:5173/admin#users');
    await armed();
    await armed();
    click(arm('link-anyway'));
    await act(async () => {});
    expect(create).toHaveBeenCalledTimes(1);
    box.scrollTop = 400;
    fireEvent.scroll(screen.getByTestId('link-address'));
    create.mockResolvedValueOnce({ kind: 'created', item: VITE });
    await armed();
    click(arm('link-anyway'));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
  });

  it('brings the app forward when it is open already, and opens no second one', async () => {
    const { ws, shell } = await setup();
    await open(ws, WEB);
    expect(made.filter((r) => r === WEB.ref.id)).toHaveLength(1);
    pressIn(shell);
    say(shell, link(8080));
    await act(async () => {});
    expect(made.filter((r) => r === WEB.ref.id)).toHaveLength(1);
    expect(ws.shownPanes()).toContain(tabOf(ws, WEB.ref.id)?.id);
  });

  it('with no app on that port, asks first, then makes the app and opens it beside the terminal', async () => {
    discovered.out = listed([{ port: 5173, addr: '127.0.0.1', foreign: false, title: 'Vite App' }]);
    const { ws, shell } = await setup();
    pressIn(shell);
    say(shell, link(5173, '/admin'));
    expect(screen.getByTitle('Add port 5173 on alpha as an app?')).toBeTruthy();
    expect(screen.getByTestId('link-address').textContent).toBe('localhost:5173/admin');
    expect(create).not.toHaveBeenCalled();
    // The name is the page's title, from discovery.
    create.mockResolvedValue({ kind: 'created', item: VITE });
    await armed();
    click(arm('link-open'));
    await waitFor(() => expect(tabOf(ws, VITE.ref.id)).toBeDefined());
    expect(create).toHaveBeenCalledTimes(1);
    const [machineId, doc] = create.mock.calls[0] ?? [];
    expect(machineId).toBe(ALPHA.machine_id);
    expect(doc).toMatchObject({
      kind: 'app.create',
      args: { label: 'Vite App', port: 5173, addr: '127.0.0.1' },
    });
    expect(screen.queryByTestId('link-ask')).toBeNull();
    expect(pages.get(VITE.ref.id)).toEqual({ path: '/admin' });
  });

  it('a link to another port or path asks anew: a press meant for the first adds nothing until the wait is over', async () => {
    // One link a second, by performance.now().
    fakeClock(['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'Date']);
    const { ws, shell } = await setup();
    create.mockResolvedValue({ kind: 'created', item: VITE });
    pressIn(shell);
    say(shell, link(5173));
    await armed();
    expect(arm('link-open').getAttribute('aria-disabled')).toBe('false');
    for (const [m, title] of [
      [link(3000), 'Add port 3000 on alpha as an app?'],
      [link(3000, '/admin'), 'Add port 3000 on alpha as an app?'],
    ] as const) {
      // Begun on the first question, let go on the second.
      fireEvent.pointerDown(arm('link-open'));
      pressIn(shell);
      say(shell, m);
      expect(screen.getByTitle(title)).toBeTruthy();
      expect(arm('link-open').getAttribute('aria-disabled'), title).toBe('true');
      fireEvent.click(arm('link-open'), { detail: 1 });
      click(arm('link-open'));
      fireEvent.click(arm('link-open'), { detail: 0 });
      expect(create, title).not.toHaveBeenCalled();
      await armed();
    }
    click(arm('link-open'));
    await waitFor(() => expect(tabOf(ws, VITE.ref.id)).toBeDefined());
    expect(create.mock.calls[0]?.[1]).toMatchObject({ args: { port: 3000 } });
  });

  it('Cancel makes nothing', async () => {
    const { shell } = await setup();
    pressIn(shell);
    say(shell, link(5173));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByTestId('link-ask')).toBeNull();
    expect(create).not.toHaveBeenCalled();
  });

  it('says so when nothing listens on the port, and offers no app', async () => {
    discovered.out = listed([{ port: 3000, addr: '127.0.0.1', foreign: false }]);
    const { shell } = await setup();
    pressIn(shell);
    say(shell, link(5173));
    await waitFor(() => expect(screen.getByTitle('Nothing is running on port 5173 on alpha.')).toBeTruthy());
    expect(document.querySelector('[data-arm="link-open"]')).toBeNull();
    expect(create).not.toHaveBeenCalled();
  });

  it('a link from a guest’s terminal does nothing: a share of a terminal shares no ports', async () => {
    discovered.out = listed([{ port: 5173, addr: '127.0.0.1', foreign: false }]);
    const { ws } = await setup();
    let id = '';
    await act(async () => {
      id = await ws.openShared(
        share({
          id: 'shr_g',
          machine_id: ALPHA.machine_id,
          resource: 'trm_g',
          role: 'terminal.typist',
          state: 'active',
          owner_id: 'u_o',
          owner_name: 'Alice',
        }),
        { label: 'theirs', machine: 'alpha', owner: 'Alice' },
      );
    });
    const guest = ws.snapshot.tabs.find((t) => t.id === id);
    if (guest === undefined) throw new Error('no guest tab');
    await waitFor(() => expect(guest.host?.onLink).not.toBeNull());
    const before = [...made];
    pressIn(guest);
    say(guest, link(8080, '/admin', '#x'));
    say(guest, link(5173));
    await act(async () => {});
    expect(made).toEqual(before);
    expect(screen.queryByTestId('link-ask')).toBeNull();
    expect(create).not.toHaveBeenCalled();
    expect(screen.getByTestId('link-away').textContent).toContain(
      "This link opens on the owner's machine only.",
    );
  });

  it('a guest’s link with the page not focused shows no note either', async () => {
    const { ws } = await setup();
    let id = '';
    await act(async () => {
      id = await ws.openShared(
        share({
          id: 'shr_g',
          machine_id: ALPHA.machine_id,
          resource: 'trm_g',
          role: 'terminal.typist',
          state: 'active',
          owner_id: 'u_o',
          owner_name: 'Alice',
        }),
        { label: 'theirs', machine: 'alpha', owner: 'Alice' },
      );
    });
    const guest = ws.snapshot.tabs.find((t) => t.id === id);
    if (guest === undefined) throw new Error('no guest tab');
    await waitFor(() => expect(guest.host?.onLink).not.toBeNull());
    pressIn(guest);
    vi.mocked(document.hasFocus).mockReturnValue(false);
    say(guest, link(8080, '/admin'));
    await act(async () => {});
    expect(screen.queryByTestId('link-away')).toBeNull();
    expect(screen.queryByTestId('link-ask')).toBeNull();
    expect(create).not.toHaveBeenCalled();
  });

  it('a link message not caused by a press in that frame is refused', async () => {
    const { ws, shell } = await setup();
    // The keys are elsewhere: the frame did not just take a press.
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    say(shell, link(8080, '/admin'));
    say(shell, link(5173));
    await act(async () => {});
    expect(tabOf(ws, WEB.ref.id)).toBeUndefined();
    expect(screen.queryByTestId('link-ask')).toBeNull();
  });
});

describe('linkTaken', () => {
  const frame = document.createElement('iframe');
  const doc = (active: Element | null, focus = true) => ({ activeElement: active, hasFocus: () => focus });
  it('takes a terminal’s link only while its frame holds the keys in a focused page', () => {
    expect(linkTaken({ kind: 'terminal', guest: false, el: frame, doc: doc(frame) })).toBe(true);
    expect(linkTaken({ kind: 'terminal', guest: false, el: frame, doc: doc(document.body) })).toBe(false);
    expect(linkTaken({ kind: 'terminal', guest: false, el: frame, doc: doc(frame, false) })).toBe(false);
    expect(linkTaken({ kind: 'terminal', guest: true, el: frame, doc: doc(frame) })).toBe(false);
    expect(linkTaken({ kind: 'app', guest: false, el: frame, doc: doc(frame) })).toBe(false);
  });

  it('one a second per frame', () => {
    const r = new LinkRate();
    expect(r.take(10_000)).toBe(true);
    expect(r.take(10_000 + LINK_RATE_MS - 1)).toBe(false);
    expect(r.take(10_000 + LINK_RATE_MS)).toBe(true);
  });
});
