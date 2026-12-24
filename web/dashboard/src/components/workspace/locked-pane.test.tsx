// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InventoryItem } from '@/api/types';
import { WorkspaceView } from '@/components/WorkspaceView';
import { ARM_MS } from '@/lib/arming';
import type { DashboardConfig } from '@/lib/config';
import { STOP_TEXT, type LockView, type Stop } from '@/lock/keeper';
import { Workspaces, type Tab } from '@/runtime/workspace';
import { fakeLock } from '@/test-lock';
import { at, known, split, unread } from '@/test-lock-screens';
import { list, renderSignedIn } from '@/test-utils';
import { ALPHA, BUILD, CFG, fake, open, SHELL } from '@/test-workspace';
import { PaneState } from './Panes';

// What a program can put over its terminal, as marks: each has tests of its own.
vi.mock('./CopyAsk', () => ({ CopyAsk: () => <i data-testid="over-frame">copy</i> }));
vi.mock('./LinkAsk', () => ({ LinkAsk: () => <i data-testid="over-frame">link</i> }));
vi.mock('./AgentOthers', () => ({ AgentOthers: () => <i data-testid="over-frame">agents</i> }));
vi.mock('@/runtime/connection', async () => ({
  ResourceConnection: (await import('@/test-fake-conn')).FakeConn,
}));
vi.mock('@lem/runtime/lem-label.js', () => ({
  resourceOrigin: async () => 'https://rexample.u.lem.test',
  originCore: async () => 'example',
}));

beforeEach(() => {
  localStorage.clear();
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function setup(state: LockView['state'], items: InventoryItem[] = [SHELL]) {
  const ws = new Workspaces(CFG as unknown as DashboardConfig, {} as never, {} as never, 'u_1', undefined, {
    panes: true,
  });
  const lock = fakeLock({ state });
  renderSignedIn(<WorkspaceView visible />, {
    api: {
      machines: async () => ({ machines: [ALPHA] }),
      resources: async (id: string) => list(id, items),
    },
    lem: { workspace: ws, lock },
  });
  const tabs: Tab[] = [];
  for (const i of items) tabs.push(await open(ws, i));
  return { ws, lock, tabs };
}
const stop = (tab: Tab | undefined, lock: Stop) =>
  act(() => fake(tab).set({ status: 'failed', path: null, detail: 'raw', lock }));
const frameBox = (id: string) => screen.getByTestId(`slot-${id}`).querySelector('iframe')?.parentElement;

it('a pane in full screen warns too of a pass about to end', async () => {
  const { ws, lock, tabs } = await setup('open');
  act(() => lock.show({ checked: true, until: Math.floor(Date.now() / 1000) + 3600 }));
  // Else the shell around it does.
  expect(screen.queryByTestId('pass-ending')).toBeNull();
  act(() => ws.maximize(tabs[0]?.id ?? ''));
  expect(screen.getByTestId('pass-ending').textContent).toContain('Passkey due by');
});

describe('A pane that Lock kept from connecting', () => {
  it('has the card, with its frame put away and nothing of it to press', async () => {
    const { tabs, lock } = await setup('locked');
    expect(screen.getAllByTestId('over-frame').map((e) => e.textContent)).toEqual(['copy', 'link', 'agents']);
    stop(tabs[0], 'unlock');
    expect(screen.getByTestId('unlock-card')).toBeTruthy();
    expect(screen.queryAllByTestId('over-frame')).toEqual([]);
    expect(frameBox('trm_1')?.className.split(/\s+/)).toContain('hidden');
    expect(screen.queryByRole('button', { name: 'Type in shell on alpha' })).toBeNull();
    expect(screen.queryByTestId('cover-trm_1')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    // Unlocked, here or in another tab: it connects by itself, and there is no card in between.
    act(() => lock.show({ state: 'open' }));
    expect(screen.queryByTestId('unlock-card')).toBeNull();
    act(() => fake(tabs[0]).set({ status: 'open', lock: undefined }));
    expect(frameBox('trm_1')?.className.split(/\s+/)).not.toContain('hidden');
  });

  it('asks the machines again each time the page comes to the front, and only while the card is there', async () => {
    const { tabs, lock } = await setup('locked');
    const looks = () => lock.calls.filter((c) => c.what === 'look').length;
    const front = () => act(async () => void window.dispatchEvent(new Event('focus')));
    const before = looks();
    await front();
    expect(looks()).toBe(before);
    stop(tabs[0], 'unlock');
    await front();
    const first = looks();
    expect(first).toBeGreaterThan(before);
    await front();
    expect(looks()).toBe(first + 1);
    act(() => fake(tabs[0]).set({ status: 'open', lock: undefined }));
    await front();
    expect(looks()).toBe(first + 1);
  });

  it('has no card while this browser knows no lock to unlock', async () => {
    const { tabs } = await setup('off');
    stop(tabs[0], 'unlock');
    expect(screen.queryByTestId('unlock-card')).toBeNull();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });

  it('one card for all of them, in the chosen pane', async () => {
    const { ws, tabs } = await setup('locked', [SHELL, BUILD]);
    const [a, b] = tabs;
    if (a === undefined || b === undefined) throw new Error('no tabs');
    if (ws.shownPanes().length < 2) act(() => void ws.movePane(a.id, { beside: b.id, side: 'left' }));
    expect(ws.shownPanes()).toHaveLength(2);
    stop(a, 'unlock');
    stop(b, 'unlock');
    for (const t of [a, b]) {
      act(() => ws.select(t.id));
      expect(screen.getAllByText(STOP_TEXT.unlock)).toHaveLength(1);
      expect(screen.getAllByTestId('unlock-card')).toHaveLength(1);
    }
  });

  it("asks for the machine's own lock where it has another", async () => {
    const { tabs, lock } = await setup('open');
    vi.useFakeTimers();
    act(() => lock.show(known({ [ALPHA.machine_id]: at('locked', { other: true }) })));
    stop(tabs[0], 'unlock');
    act(() => vi.advanceTimersByTime(ARM_MS));
    const b = screen.getByRole('button', { name: 'Use passkey' });
    fireEvent.pointerDown(b);
    fireEvent.click(b, { detail: 1 });
    expect(lock.calls.find((c) => c.what === 'unlock')?.args[1]).toBe(ALPHA.machine_id);
  });

  it('asks whether the account was changed', async () => {
    const { tabs } = await setup('off');
    stop(tabs[0], 'account');
    expect(screen.getByTestId('account-card')).toBeTruthy();
  });

  it.each([
    [split([]), 'This machine has different passkeys than this browser. Compare them in Settings.'],
    [unread, "This machine's passkeys could not be checked."],
    [at('locked', { stuck: true, unwritable: true }), 'This machine cannot save changes. Check its disk.'],
  ])('stuck: it says how, and a split sends nobody to a machine', async (m, says) => {
    const { lock, tabs } = await setup('open');
    act(() => lock.show({ kept: 'known', machines: new Map([[tabs[0]?.machineId ?? '', m]]) }));
    stop(tabs[0], 'stuck');
    expect(screen.getByText(says)).toBeTruthy();
  });

  it.each(['identity', 'stuck', 'ended', 'old', 'clock', 'silent', 'busy', 'refused', 'storage'] as const)(
    "%s: Lock's fixed words, no card",
    async (why) => {
      const { tabs } = await setup('open');
      stop(tabs[0], why);
      expect(screen.getByText(STOP_TEXT[why])).toBeTruthy();
      expect(screen.queryByText('raw')).toBeNull();
      expect(screen.queryByTestId('unlock-card')).toBeNull();
    },
  );
});

it("a guest's pane never has the card, whatever stop it is given", async () => {
  const { tabs } = await setup('locked');
  const mine = tabs[0];
  if (mine === undefined) throw new Error('no tab');
  cleanup();
  const guest = { ...mine, guest: { shareId: 'shr_1', ownerName: 'Bo' } } as unknown as Tab;
  stop(mine, 'unlock');
  renderSignedIn(<PaneState tab={guest} />, {
    api: { machines: async () => ({ machines: [] }) },
    lem: { lock: fakeLock({ state: 'locked' }) },
  });
  await waitFor(() => expect(screen.getByText("Couldn't connect")).toBeTruthy());
  expect(screen.queryByText('Passkey needed')).toBeNull();
  expect(screen.queryByTestId('unlock-card')).toBeNull();
});
