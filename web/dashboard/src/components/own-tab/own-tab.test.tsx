// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { menusSettled } from '@lem/design-system/react/menu';
import type { Api } from '@/api/client';
import type { MeResponse, ResourceRef } from '@/api/types';
import { INTENT_PREFIX, MOVED_PREFIX, tabNav, takeIntent } from '@/lib/own-tab';
import type { IdleTab } from '@/runtime/workspace';
import { fakeLock } from '@/test-lock';
import { fakeWorkspace, list, machine, renderSignedIn, TestPaneHeader } from '@/test-utils';
import { OwnTabButton, OwnTabCopySync, SafariLine } from './OwnTab';

vi.mock('@lem/runtime/lem-label.js', () => ({
  resourceOrigin: async () => 'https://rabcdefghijklmnopqrst.u.lem.test',
  originCore: async () => 'abcdefghijklmnopqrst',
}));

const LABEL = 'tabcdefghijklmnopqrst';
const CFG = {
  cpOrigin: 'https://app.lem.test',
  originSuffix: 'u.lem.test',
  originPort: '',
  installCommand: null,
};
const ALPHA = machine('m_a', 'alpha');
const SESSION = (ownTab: boolean): MeResponse => ({
  user: { id: 'u_1', issuer: 'https://id.example', name: 'Ada' },
  tenant: { id: 't_1', name: 'Ada' },
  step_up_fresh: false,
  cp_origin: CFG.cpOrigin,
  ...(ownTab ? { own_tab: true } : {}),
});
const SAFARI =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
const CHROME =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

function tab(ref: ResourceRef, guest = false): IdleTab {
  return {
    id: 'tab_1',
    seq: 0,
    machineId: ALPHA.machine_id,
    machineAlias: ALPHA.alias,
    ref,
    label: ref.kind === 'app' ? 'grafana' : 'shell',
    idle: 'ready',
    item: null,
    since: 0,
    conn: null,
    host: null,
    ...(guest
      ? {
          guest: {
            shareId: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9VW',
            role: 'app.user',
            ownerName: 'Bob',
            ownerId: 'u_2',
          },
        }
      : {}),
  };
}
const TRM: ResourceRef = { kind: 'terminal', id: 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9VW' };
const APP: ResourceRef = { kind: 'app', id: 'app_01JDX5Q0Z8K3M4N5P6R7S8T9VW' };

function head(
  t: IdleTab,
  ownTab: boolean,
  elsewhere: (id: string) => void = () => {},
  ws: { close?: (id: string) => void; useHere?: (id: string) => void; snapshot?: unknown } = {},
  lock = fakeLock(),
  narrow = false,
) {
  return renderSignedIn(<TestPaneHeader tab={t} narrow={narrow} />, {
    api: { machines: async () => ({ machines: [ALPHA] }), resources: async (id: string) => list(id, []) },
    lem: {
      cfg: CFG as never,
      lock,
      session: SESSION(ownTab),
      workspace: { ...fakeWorkspace(), elsewhere, close: () => {}, useHere: () => {}, ...ws } as never,
    },
  });
}

/** Plays the opened page: sets its mark and fires the storage event this page would hear. */
function openPageSaysMoved(w: string, storageArea: Storage = localStorage) {
  const key = MOVED_PREFIX + w;
  const newValue = String(Date.now());
  storageArea.setItem(key, newValue);
  window.dispatchEvent(new StorageEvent('storage', { key, newValue, storageArea }));
}

function intentOf(w: string): Record<string, unknown> {
  return JSON.parse(localStorage.getItem(INTENT_PREFIX + w) ?? 'null') as Record<string, unknown>;
}

function moreItems(): string[] {
  if (screen.queryByRole('menu') === null) fireEvent.click(screen.getByTestId('pane-name'));
  return within(screen.getByRole('menu'))
    .getAllByRole('menuitem')
    .map((e) => e.textContent ?? '');
}

// By its title: Safari's line has a button of the same name.
const ownTabButton = () => screen.findByTitle('Open in its own tab');

async function clickOwnTab(
  open: { mock: { calls: unknown[][] } },
  beforeClick: () => void = () => {},
): Promise<string> {
  const item = await ownTabButton();
  beforeClick();
  fireEvent.click(item);
  const url = String(open.mock.calls[0]?.[0] ?? '');
  return /#w=([A-Za-z0-9_-]{22})&look=[A-Za-z0-9_.-]+$/.exec(url)?.[1] ?? '';
}

beforeEach(async () => {
  localStorage.clear();
  // The bar's button takes no press where a menu lay a moment ago, the test before's included.
  await waitFor(() => expect(menusSettled()).toBe(true));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Open in its own tab, in the pane’s bar, and in its menu on a phone', () => {
  it('the owner’s terminal: writes the intent and opens the shell’s start page, in the click', async () => {
    const open = vi.spyOn(tabNav, 'open').mockImplementation(() => {});
    head(tab(TRM), true);
    const item = await ownTabButton();
    fireEvent.click(item);
    expect(open).toHaveBeenCalledTimes(1);
    const url = open.mock.calls[0]?.[0] ?? '';
    const m =
      /^https:\/\/tabcdefghijklmnopqrst\.u\.lem\.test\/__lem\/tab\/start#w=([A-Za-z0-9_-]{22})&look=[A-Za-z0-9_.-]+$/.exec(
        url,
      );
    expect(m).not.toBeNull();
    expect(takeIntent(localStorage, m?.[1] ?? '', LABEL, 'u_1')).toBe(true);
    expect(moreItems(), 'said twice').not.toContain('Open in its own tab');
  });

  it('the button takes no press within the settle of a menu that lay over it', async () => {
    const open = vi.spyOn(tabNav, 'open').mockImplementation(() => {});
    head(tab(TRM), true);
    const item = await ownTabButton();
    moreItems();
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    expect(menusSettled()).toBe(false);
    fireEvent.click(item);
    await waitFor(() => expect(menusSettled()).toBe(true));
    expect(open).not.toHaveBeenCalled();
    fireEvent.click(item);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('a guest’s app: the item, and none of the owner’s', async () => {
    const open = vi.spyOn(tabNav, 'open').mockImplementation(() => {});
    head(tab(APP, true), true);
    const item = await ownTabButton();
    fireEvent.click(item);
    expect(open.mock.calls[0]?.[0]).toMatch(
      /^https:\/\/tabcdefghijklmnopqrst\.u\.lem\.test\/__lem\/tab\/start#w=/,
    );
    expect(moreItems()).not.toContain('Rename…');
  });

  it('on a phone, where the bar has no room for it: the menu’s, for a terminal and an app', async () => {
    const open = vi.spyOn(tabNav, 'open').mockImplementation(() => {});
    for (const ref of [TRM, APP]) {
      head(tab(ref), true, () => {}, {}, undefined, true);
      await waitFor(() => expect(moreItems()).toContain('Open in its own tab'));
      expect(screen.queryByTitle('Open in its own tab')).toBeNull();
      fireEvent.click(screen.getByRole('menuitem', { name: 'Open in its own tab' }));
      expect(open).toHaveBeenCalledTimes(1);
      open.mockClear();
      cleanup();
    }
  });

  it('with own tabs off: no button and no item, for the owner or a guest, and nothing written', async () => {
    const open = vi.spyOn(tabNav, 'open').mockImplementation(() => {});
    head(tab(TRM), false);
    await act(async () => {});
    expect(screen.queryByRole('button', { name: /own tab/ })).toBeNull();
    fireEvent.click(screen.getByTestId('pane-name'));
    await act(async () => {});
    expect(screen.queryByRole('menuitem', { name: /own tab/ })).toBeNull();
    cleanup();
    head(tab(APP, true), false);
    await act(async () => {});
    expect(screen.queryByRole('button', { name: /own tab/ })).toBeNull();
    fireEvent.click(screen.getByTestId('pane-name'));
    await act(async () => {});
    expect(screen.queryByRole('menuitem', { name: /own tab/ })).toBeNull();
    expect(open).not.toHaveBeenCalled();
    expect(Object.keys(localStorage).filter((k) => k.startsWith(INTENT_PREFIX))).toEqual([]);
  });
});

describe('Open in its own tab: the pane lets go of its connection once the tab is opened', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('the pane lets go (never closes) once the open page says its tab was opened, and the mark goes', async () => {
    const open = vi.spyOn(tabNav, 'open').mockImplementation(() => {});
    const close = vi.fn();
    const elsewhere = vi.fn();
    head(tab(APP, true), true, elsewhere, { close });
    const w = await clickOwnTab(open);
    expect(w).not.toBe('');
    expect(intentOf(w).move).toBe(true);
    // The window is open but its tab is not yet: the pane must stay connected.
    expect(elsewhere).not.toHaveBeenCalled();
    // Neither another open's mark nor one in another storage counts.
    openPageSaysMoved('AAAAAAAAAAAAAAAAAAAAAA');
    openPageSaysMoved(w, sessionStorage);
    expect(elsewhere).not.toHaveBeenCalled();
    openPageSaysMoved(w);
    expect(elsewhere).toHaveBeenCalledTimes(1);
    expect(elsewhere).toHaveBeenCalledWith('tab_1');
    expect(close).not.toHaveBeenCalled();
    expect(localStorage.getItem(MOVED_PREFIX + w)).toBeNull();
    openPageSaysMoved(w);
    expect(elsewhere).toHaveBeenCalledTimes(1);
  });

  it('where storage refuses the intent: no w, so no move; the pane stays', async () => {
    const open = vi.spyOn(tabNav, 'open').mockImplementation(() => {});
    const elsewhere = vi.fn();
    head(tab(TRM), true, elsewhere);
    const w = await clickOwnTab(open, () =>
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new Error('QuotaExceededError');
      }),
    );
    expect(open).toHaveBeenCalledTimes(1);
    expect(w).toBe('');
    expect(elsewhere).not.toHaveBeenCalled();
  });
});

describe('Open in its own tab, from Details', () => {
  function details(panes: IdleTab[], elsewhere: (id: string) => void) {
    const ws = {
      ...fakeWorkspace(),
      snapshot: { waiting: 0, tabs: panes, full: null },
      elsewhere,
      close: () => {
        throw new Error('Details closed a pane');
      },
    };
    return renderSignedIn(<OwnTabButton machineId={ALPHA.machine_id} resource={APP} />, {
      api: {},
      lem: { cfg: CFG as never, session: SESSION(true), workspace: ws as never },
    });
  }
  async function click(open: { mock: { calls: unknown[][] } }): Promise<string> {
    const btn = screen.getByRole('button', { name: 'Open in its own tab' });
    await waitFor(() => expect((btn as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(btn);
    return (
      /#w=([A-Za-z0-9_-]{22})&look=[A-Za-z0-9_.-]+$/.exec(String(open.mock.calls[0]?.[0] ?? ''))?.[1] ?? ''
    );
  }

  it('with a pane of the resource in this page: as the menu’s, it lets go; another resource’s pane stays', async () => {
    const open = vi.spyOn(tabNav, 'open').mockImplementation(() => {});
    const elsewhere = vi.fn();
    const other: IdleTab = { ...tab(TRM), id: 'tab_2' };
    details([tab(APP), other], elsewhere);
    const w = await click(open);
    expect(intentOf(w).move).toBe(true);
    openPageSaysMoved(w);
    expect(elsewhere.mock.calls).toEqual([['tab_1']]);
  });

  it('with none, or only panes open in their own tab already: nothing to let go, and no mark asked for', async () => {
    for (const panes of [[], [{ ...tab(APP), elsewhere: true as const }]]) {
      const open = vi.spyOn(tabNav, 'open').mockImplementation(() => {});
      const elsewhere = vi.fn();
      details(panes, elsewhere);
      const w = await click(open);
      expect(w).not.toBe('');
      expect(intentOf(w)).not.toHaveProperty('move');
      openPageSaysMoved(w);
      expect(elsewhere).not.toHaveBeenCalled();
      cleanup();
      vi.restoreAllMocks();
    }
  });
});

describe('Safari’s line over an app’s pane', () => {
  const line = (ref: ResourceRef, ua: string, ownTab = true) =>
    renderSignedIn(<SafariLine machineId={ALPHA.machine_id} resource={ref} browser={ua} />, {
      api: {},
      lem: { cfg: CFG as never, session: SESSION(ownTab) },
    });

  it('shows on WebKit for an app, opens it, and once dismissed stays dismissed for that app', async () => {
    const open = vi.spyOn(tabNav, 'open').mockImplementation(() => {});
    line(APP, SAFARI);
    const lineEl = screen.getByTestId('own-tab-safari');
    expect(lineEl.querySelector('p')?.textContent).toBe('Safari signs you out of apps in the Workspace.');
    const dismiss = screen.getByRole('button', { name: 'Dismiss' });
    expect(dismiss.textContent).toBe('');
    expect(lineEl.className).toContain('flex-wrap');
    expect(lineEl.querySelector('p')?.className).not.toMatch(/truncate|line-clamp|overflow-hidden/);
    const btn = screen.getByRole('button', { name: 'Open in its own tab' });
    await waitFor(() => expect((btn as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(btn);
    expect(open).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByTestId('own-tab-safari')).toBeNull();
    cleanup();
    line(APP, SAFARI);
    expect(screen.queryByTestId('own-tab-safari')).toBeNull();
  });

  it('not on other engines, not for a terminal, not with own tabs off', () => {
    line(APP, CHROME);
    expect(screen.queryByTestId('own-tab-safari')).toBeNull();
    cleanup();
    line(TRM, SAFARI);
    expect(screen.queryByTestId('own-tab-safari')).toBeNull();
    cleanup();
    line(APP, SAFARI, false);
    expect(screen.queryByTestId('own-tab-safari')).toBeNull();
  });
});

describe('lowering program copy reaches open tabs', () => {
  function sync(ownTab: boolean) {
    const lowerTabCopy = vi.fn<Api['lowerTabCopy']>(async () => {});
    const r = renderSignedIn(<OwnTabCopySync />, {
      api: { lowerTabCopy },
      lem: { cfg: CFG as never, session: SESSION(ownTab) },
    });
    return { lowerTabCopy, copy: r.workspace.copy };
  }

  it('lowering sends the lower mode; Allowed is never sent', () => {
    const { lowerTabCopy, copy } = sync(true);
    copy.set('m_a', 'allow');
    copy.set('m_a', 'allow');
    expect(lowerTabCopy).not.toHaveBeenCalled();
    copy.set('m_a', 'ask');
    expect(lowerTabCopy).toHaveBeenLastCalledWith('m_a', 'ask');
    copy.set('m_a', 'off');
    expect(lowerTabCopy).toHaveBeenLastCalledWith('m_a', 'off');
    copy.allow('m_a');
    copy.notNow('m_a');
    expect(lowerTabCopy).toHaveBeenCalledTimes(2);
  });

  it('every Ask first and Off is sent again, even one that seems no lower: the page cannot always know a tab’s mode', () => {
    const { lowerTabCopy, copy } = sync(true);
    copy.set('m_a', 'ask');
    expect(lowerTabCopy).toHaveBeenLastCalledWith('m_a', 'ask');
    copy.set('m_a', 'off');
    copy.set('m_a', 'off');
    copy.set('m_a', 'ask');
    expect(lowerTabCopy.mock.calls).toEqual([
      ['m_a', 'ask'],
      ['m_a', 'off'],
      ['m_a', 'off'],
      ['m_a', 'ask'],
    ]);
  });

  it('where this browser keeps no storage, Ask first after Allowed in another page is still sent', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('refused', 'SecurityError');
    });
    const { lowerTabCopy, copy } = sync(true);
    // This page never saw the Allowed another page opened a tab with.
    copy.set('m_a', 'ask');
    expect(lowerTabCopy).toHaveBeenCalledWith('m_a', 'ask');
  });

  it('with own tabs off, nothing is sent', () => {
    const { lowerTabCopy, copy } = sync(false);
    copy.set('m_a', 'off');
    expect(lowerTabCopy).not.toHaveBeenCalled();
  });
});

describe('a click while this browser holds a lock', () => {
  const urlOf = async (t: IdleTab, lock: ReturnType<typeof fakeLock>) => {
    const open = vi.spyOn(tabNav, 'open').mockImplementation(() => {});
    head(t, true, () => {}, { snapshot: { waiting: 0, tabs: [t], full: null } }, lock);
    fireEvent.click(await ownTabButton());
    const url = String(open.mock.calls[0]?.[0] ?? '');
    cleanup();
    open.mockRestore();
    return url;
  };

  it('asks the tab for a key, also of a lock that has ended; without one the address is as it was', async () => {
    const plain = /\/start#w=[A-Za-z0-9_-]{22}&look=[A-Za-z0-9_.-]+$/;
    const asks = /\/start#w=[A-Za-z0-9_-]{22}&k=1&look=[A-Za-z0-9_.-]+$/;
    expect(await urlOf(tab(TRM), fakeLock())).toMatch(plain);
    expect(await urlOf(tab(TRM), fakeLock({ kept: 'known', state: 'open' }))).toMatch(asks);
    expect(await urlOf(tab(TRM), fakeLock({ kept: 'known', state: 'off' }))).toMatch(asks);
    expect(await urlOf(tab(APP, true), fakeLock({ kept: 'known', state: 'open' }))).toMatch(plain);
  });
});
