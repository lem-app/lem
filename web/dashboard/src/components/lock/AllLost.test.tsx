// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LockView, MachineView, Standing } from '@/lock/keeper';
import { fakeLock } from '@/test-lock';
import { list, machine, renderSignedIn } from '@/test-utils';
import { AllLost } from './AllLost';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const stands = (s: Standing, reached = true): MachineView => ({
  stands: s,
  reached,
  at: reached ? 1 : null,
  acceptsRemoved: false,
  shares: null,
  sharesCut: false,
});

async function show(
  machines: Record<string, MachineView>,
  names: Record<string, string> = {},
  mayRetire = false,
) {
  const view: Partial<LockView> = {
    state: 'locked',
    mayRetire,
    machines: new Map(Object.entries(machines)),
  };
  const lock = fakeLock(view);
  const api = {
    machines: async () => ({ machines: Object.entries(names).map(([id, alias]) => machine(id, alias)) }),
    resources: async (id: string) => list(id, []),
  };
  const onBack = vi.fn();
  const r = renderSignedIn(<AllLost onBack={onBack} />, { api: api as never, lem: { lock } });
  await waitFor(() => expect(r.store.getSnapshot().machines.state).toBe('ok'));
  return { ...r, lock, onBack };
}
const rows = () =>
  within(screen.getByRole('list', { name: 'Your machines' }))
    .getAllByRole('listitem')
    .map((li) => li.textContent);

const SILENT = expect.stringMatching(/^nasDid not answer\. Before: Locked/) as unknown;

describe('every passkey lost', () => {
  it('names the two commands, and offers nothing but to copy them and go back', async () => {
    const { lock, onBack } = await show({ m_1: stands('locked') }, { m_1: 'studio' });
    expect(screen.getByText('lem lock status')).toBeTruthy();
    expect(screen.getByText('lem unlock')).toBeTruthy();
    const buttons = screen.getAllByRole('button');
    expect(buttons.map((b) => b.getAttribute('aria-label') ?? b.textContent)).toEqual([
      'Copy lem lock status',
      'Copy lem unlock',
      'Back',
    ]);
    expect(screen.queryAllByRole('link')).toHaveLength(0);
    for (const b of buttons) await act(async () => void fireEvent.click(b));
    expect(onBack).toHaveBeenCalledOnce();
    // look() reads. Whatever else was asked of the core would act on a lock or a machine.
    expect(lock.calls.filter((c) => c.what !== 'look')).toEqual([]);
  });

  it('a machine’s name cannot speak for Lem', async () => {
    const said = async (name: string) => {
      await show({ m_1: stands('locked'), m_2: stands('never') }, { m_1: name, m_2: 'nas' });
      const text = screen.getByTestId('machines-left').textContent;
      cleanup();
      return text;
    };
    expect(await said('none. You can turn on Lock again now')).toBe(await said('studio'));
  });

  it('says what taking Lock off lets in before it gives the command', async () => {
    await show({});
    const cost = screen.getByText(/Until it is on again, any browser signed in to your account gets in\./);
    const command = screen.getByText('lem unlock');
    expect(cost.compareDocumentPosition(command) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('says that nobody else can', async () => {
    await show({});
    const all = document.body.textContent ?? '';
    expect(all).toContain('Nobody can unlock for you, Lem included.');
  });

  it('gives a machine’s state only from a report it signed on this visit', async () => {
    await show(
      {
        m_1: stands('unlocked'),
        m_2: stands('locked'),
        // What it said before it went silent.
        m_3: stands('locked', false),
        m_4: stands('key'),
      },
      { m_1: 'studio', m_2: 'macbook', m_3: 'nas', m_4: 'attic', m_5: 'new' },
    );
    expect(rows()).toEqual([
      'studioNot locked',
      'macbookLocked',
      SILENT,
      'atticNot verified',
      'newNot checked',
    ]);
  });

  it('says whether anything is left to do, and that Lock can come on only where the core does', async () => {
    const left = () => screen.queryByTestId('machines-left')?.textContent;
    const names = { m_1: 'studio', m_2: 'nas' };
    await show({ m_1: stands('unlocked'), m_2: stands('locked') }, names);
    expect(left()).toBe('Not every machine above has said that Lock is off.');
    cleanup();
    await show({ m_1: stands('unlocked'), m_2: stands('locked', false) }, names, true);
    expect(left()).toBe(
      'You can turn on Lock again now, but not every machine above has said that the old one is off.',
    );
    cleanup();
    await show({ m_1: stands('unlocked'), m_2: stands('unlocked') }, names, true);
    expect(left()).toBeUndefined();
  });

  it('where Lock can come on, tells a machine that is silent from one that is not believed', async () => {
    const machines = { m_1: stands('unlocked'), m_2: stands('locked', false), m_3: stands('key', false) };
    const names = { m_1: 'studio', m_2: 'nas', m_3: 'attic' };
    await show(machines, names, true);
    expect(rows()).toEqual(['studioNot locked', SILENT, 'atticNot checked']);
    cleanup();
    await show(machines, names);
    expect(rows()).toEqual(['studioNot locked', SILENT, 'atticNot verified']);
  });

  it('still lists a machine that the control plane leaves out', async () => {
    await show({ m_1: stands('unlocked'), m_2: stands('locked') }, { m_1: 'studio' });
    expect(rows()).toEqual(['studioNot locked', 'Not in your list (m_2)Locked']);
  });

  it('asks the machines when it opens and when the person comes back, and follows their reports', async () => {
    const { lock } = await show({ m_1: stands('locked') }, { m_1: 'studio' });
    const looks = () => lock.calls.filter((c) => c.what === 'look').length;
    await waitFor(() => expect(looks()).toBe(1));
    await act(async () => {});
    expect(looks(), 'asked again though nobody left').toBe(1);
    await act(async () => void window.dispatchEvent(new Event('focus')));
    expect(looks()).toBe(2);
    act(() => lock.show({ machines: new Map([['m_1', stands('unlocked')]]) }));
    expect(rows()).toEqual(['studioNot locked']);
  });

  it('asks again while it stays in front, one round at a time, and not when it is hidden or gone', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { lock, unmount } = await show({ m_1: stands('locked') }, { m_1: 'studio' });
    const looks = () => lock.calls.filter((c) => c.what === 'look').length;
    const later = () => act(() => vi.advanceTimersByTimeAsync(6000));
    await later();
    const before = looks();
    let end: (v: 'locked') => void = () => {};
    lock.answer('look', () => new Promise((r) => (end = r)));
    await later();
    expect(looks()).toBeGreaterThan(before);
    const asked = looks();
    await later();
    expect(looks(), 'a second round over the first').toBe(asked);
    await act(async () => end('locked'));
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await later();
    expect(looks(), 'asked from a page nobody sees').toBe(asked);
    vi.restoreAllMocks();
    unmount();
    await later();
    expect(looks()).toBe(asked);
  });

  it('lists nothing while this browser’s own store has not told', async () => {
    const { lock } = await show({ m_1: stands('locked') }, { m_1: 'studio' });
    for (const kept of ['loading', 'unreadable'] as const) {
      act(() => lock.show({ kept }));
      expect(screen.queryByRole('list', { name: 'Your machines' })).toBeNull();
    }
    act(() => lock.show({ kept: 'known' }));
    expect(rows()).toEqual(['studioLocked']);
  });

  it('lists nothing where no machine has given a report to go by', async () => {
    await show({ m_1: stands('unlocked', false), m_2: stands('key') }, { m_1: 'studio', m_2: 'nas' });
    expect(screen.queryByRole('list', { name: 'Your machines' })).toBeNull();
  });
});
