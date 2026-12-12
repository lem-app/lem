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
import type { Api } from '@/api/client';
import type { MeResponse, ResourceRef } from '@/api/types';
import { PaneState } from '@/components/workspace/Panes';
import { INTENT_PREFIX, MOVED_PREFIX, MOVED_WATCH_MS, tabNav, takeIntent } from '@/lib/own-tab';
import type { IdleTab } from '@/runtime/workspace';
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
  ws: { close?: (id: string) => void; useHere?: (id: string) => void } = {},
) {
  return renderSignedIn(<TestPaneHeader tab={t} />, {
    api: { machines: async () => ({ machines: [ALPHA] }), resources: async (id: string) => list(id, []) },
    lem: {
      cfg: CFG as never,
      session: SESSION(ownTab),
      workspace: { ...fakeWorkspace(), elsewhere, close: () => {}, useHere: () => {}, ...ws } as never,
    },
  });
}

/** The open page in the window, as another page of this origin: its mark,
 * and the storage event this page hears for it. */
function openPageSaysMoved(w: string, storageArea: Storage = localStorage) {
  const key = MOVED_PREFIX + w;
  const newValue = String(Date.now());
  storageArea.setItem(key, newValue);
  window.dispatchEvent(new StorageEvent('storage', { key, newValue, storageArea }));
}

/** The intent the last window was opened with, as stored. */
function intentOf(w: string): Record<string, unknown> {
  return JSON.parse(localStorage.getItem(INTENT_PREFIX + w) ?? 'null') as Record<string, unknown>;
}

/** The pane's More, open: its items' words. */
function moreItems(name: string): string[] {
  if (screen.queryByRole('menu', { name: `More: ${name}` }) === null)
    fireEvent.click(screen.getByRole('button', { name: `More: ${name}` }));
  return within(screen.getByRole('menu', { name: `More: ${name}` }))
    .getAllByRole('menuitem')
    .map((e) => e.textContent ?? '');
}

/** Open in its own tab, in the pane's More, once there (its label computed). */
async function ownTabButton(name: string): Promise<HTMLElement> {
  if (screen.queryByRole('menu', { name: `More: ${name}` }) === null)
    fireEvent.click(screen.getByRole('button', { name: `More: ${name}` }));
  return waitFor(() => screen.getByRole('menuitem', { name: 'Open in its own tab' }));
}

/** Clicks the pane head's own-tab button; the w it opened. */
async function clickOwnTab(
  name: string,
  open: { mock: { calls: unknown[][] } },
  beforeClick: () => void = () => {},
): Promise<string> {
  const item = await ownTabButton(name);
  beforeClick();
  fireEvent.click(item);
  const url = String(open.mock.calls[0]?.[0] ?? '');
  return /#w=([A-Za-z0-9_-]{22})$/.exec(url)?.[1] ?? '';
}

beforeEach(() => {
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Open in its own tab, an item of the pane’s More', () => {
  it('the owner’s terminal: writes the intent and opens the shell’s start page, in the click', async () => {
    const open = vi.spyOn(tabNav, 'open').mockImplementation(() => {});
    head(tab(TRM), true);
    // There once its label is computed; once, beside the terminal's own items.
    const item = await ownTabButton('shell');
    const items = moreItems('shell');
    expect(items.filter((t) => t === 'Open in its own tab')).toHaveLength(1);
    expect(items).toEqual(expect.arrayContaining(['Rename…', 'Details']));
    fireEvent.click(item);
    expect(open).toHaveBeenCalledTimes(1);
    const url = open.mock.calls[0]?.[0] ?? '';
    const m = /^https:\/\/tabcdefghijklmnopqrst\.u\.lem\.test\/__lem\/tab\/start#w=([A-Za-z0-9_-]{22})$/.exec(
      url,
    );
    expect(m).not.toBeNull();
    expect(takeIntent(localStorage, m?.[1] ?? '', LABEL, 'u_1')).toBe(true);
  });

  it('a guest’s app: the item, and none of the owner’s', async () => {
    const open = vi.spyOn(tabNav, 'open').mockImplementation(() => {});
    head(tab(APP, true), true);
    const item = await ownTabButton('grafana');
    expect(moreItems('grafana')).not.toEqual(expect.arrayContaining(['Rename…']));
    expect(moreItems('grafana')).not.toEqual(expect.arrayContaining(['Details']));
    fireEvent.click(item);
    expect(open.mock.calls[0]?.[0]).toMatch(
      /^https:\/\/tabcdefghijklmnopqrst\.u\.lem\.test\/__lem\/tab\/start#w=/,
    );
  });

  it('[secure] with own tabs off: no button and no item, for the owner or a guest, and nothing written', async () => {
    const open = vi.spyOn(tabNav, 'open').mockImplementation(() => {});
    head(tab(TRM), false);
    await act(async () => {});
    expect(screen.queryByRole('button', { name: /own tab/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'More: shell' }));
    await act(async () => {});
    expect(screen.queryByRole('menuitem', { name: /own tab/ })).toBeNull();
    cleanup();
    head(tab(APP, true), false);
    await act(async () => {});
    expect(screen.queryByRole('button', { name: /own tab/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'More: grafana' }));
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
    const w = await clickOwnTab('grafana', open);
    expect(w).not.toBe('');
    // The intent asks for the mark.
    expect(intentOf(w).move).toBe(true);
    // The window is open; its tab is not yet: the pane stays connected.
    expect(elsewhere).not.toHaveBeenCalled();
    // Another open's mark is not this one's; nor is one in another storage.
    openPageSaysMoved('AAAAAAAAAAAAAAAAAAAAAA');
    openPageSaysMoved(w, sessionStorage);
    expect(elsewhere).not.toHaveBeenCalled();
    openPageSaysMoved(w);
    expect(elsewhere).toHaveBeenCalledTimes(1);
    expect(elsewhere).toHaveBeenCalledWith('tab_1');
    expect(close).not.toHaveBeenCalled();
    expect(localStorage.getItem(MOVED_PREFIX + w)).toBeNull();
    // Once only.
    openPageSaysMoved(w);
    expect(elsewhere).toHaveBeenCalledTimes(1);
  });

  it('a pane open in its own tab: More has Use here in place of Open in its own tab, and nothing else is new', async () => {
    const useHere = vi.fn();
    head({ ...tab(TRM), elsewhere: true }, true, () => {}, { useHere });
    const back = await waitFor(() => {
      if (screen.queryByRole('menu', { name: 'More: shell' }) === null)
        fireEvent.click(screen.getByRole('button', { name: 'More: shell' }));
      return screen.getByRole('menuitem', { name: 'Use here' });
    });
    const items = moreItems('shell');
    expect(items).not.toContain('Open in its own tab');
    expect(items).toEqual(expect.arrayContaining(['Rename…', 'Details']));
    fireEvent.click(back);
    expect(useHere).toHaveBeenCalledWith('tab_1');
    // No connection chip: there is no connection, and the state is not
    // worded as the action that caused it.
    expect(screen.queryByRole('button', { name: 'Connection: shell' })).toBeNull();
    expect(screen.queryByText('Open in its own tab')).toBeNull();
  });

  it('the pane stays when the tab was not opened: a blocked window, a refused open, or one never finished', async () => {
    const open = vi.spyOn(tabNav, 'open').mockImplementation(() => {});
    const elsewhere = vi.fn();
    head(tab(TRM), true, elsewhere);
    const w = await clickOwnTab('shell', open, () => vi.useFakeTimers());
    expect(open).toHaveBeenCalledTimes(1);
    // Nothing comes: no page took the intent (blocked) or none minted
    // (refused, cancelled). Past the wait, a late mark moves nothing.
    vi.advanceTimersByTime(MOVED_WATCH_MS + 1);
    openPageSaysMoved(w);
    expect(elsewhere).not.toHaveBeenCalled();
  });

  it('where storage refuses the intent: no w, so no move; the pane stays', async () => {
    const open = vi.spyOn(tabNav, 'open').mockImplementation(() => {});
    const elsewhere = vi.fn();
    head(tab(TRM), true, elsewhere);
    const w = await clickOwnTab('shell', open, () =>
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new Error('QuotaExceededError');
      }),
    );
    expect(open).toHaveBeenCalledTimes(1);
    expect(w).toBe('');
    expect(elsewhere).not.toHaveBeenCalled();
  });
});

describe('A pane open in its own tab', () => {
  it('shows its state in one line and Use here, which brings it back', () => {
    const useHere = vi.fn();
    renderSignedIn(<PaneState tab={{ ...tab(TRM), idle: 'ready', elsewhere: true }} place="" />, {
      api: { machines: async () => ({ machines: [ALPHA] }), resources: async (id: string) => list(id, []) },
      lem: { cfg: CFG as never, session: SESSION(true), workspace: { ...fakeWorkspace(), useHere } as never },
    });
    const state = screen.getByTestId('pane-elsewhere');
    expect(state.textContent).toBe('In its own tabUse here');
    expect(screen.queryByText(/Connecting/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Use here' }));
    expect(useHere).toHaveBeenCalledWith('tab_1');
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
    return /#w=([A-Za-z0-9_-]{22})$/.exec(String(open.mock.calls[0]?.[0] ?? ''))?.[1] ?? '';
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
    // Dismiss is an icon with its name, no word beside it.
    const dismiss = screen.getByRole('button', { name: 'Dismiss' });
    expect(dismiss.textContent).toBe('');
    // A narrow pane: the line wraps (the buttons under the sentence), the
    // sentence is never cut.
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

describe('lowering program copy reaches open tabs (ADR-0014 §9)', () => {
  function sync(ownTab: boolean) {
    const lowerTabCopy = vi.fn<Api['lowerTabCopy']>(async () => {});
    const r = renderSignedIn(<OwnTabCopySync />, {
      api: { lowerTabCopy },
      lem: { cfg: CFG as never, session: SESSION(ownTab) },
    });
    return { lowerTabCopy, copy: r.workspace.copy };
  }

  it('[secure] lowering sends the lower mode; Allowed is never sent', () => {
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

  it('[secure] every Ask first and Off is sent again, even one that seems no lower: the page cannot always know a tab’s mode', () => {
    const { lowerTabCopy, copy } = sync(true);
    // Ask first over Ask first (the default), Off over Off, Ask first over
    // Off: each sent (the control plane never raises a tab's mode).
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

  it('[secure] where this browser keeps no storage, Ask first after Allowed in another page is still sent', () => {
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
