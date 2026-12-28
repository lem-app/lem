// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TerminalItem } from '@/api/types';
import { MachineList } from '@/components/MachineList';
import { fakeLock } from '@/test-lock';
import { list, machine, renderSignedIn } from '@/test-utils';
import { AWAIT_MS, MachinesAwaited } from './MachinesAwaited';

afterEach(() => void vi.useRealTimers());

const fake = () =>
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

describe('while a machine is waited for', () => {
  function setup() {
    fake();
    const lock = fakeLock();
    const reads = { n: 0 };
    const machines = async () => ({ machines: (reads.n++, [machine('m_1', 'alpha')]) });
    renderSignedIn(<MachinesAwaited />, { api: { machines }, lem: { lock } });
    return { lock, reads };
  }

  it('the list is read again, only then and only by a page in front', async () => {
    const { lock, reads } = setup();
    await pass(3_600_000);
    expect(reads.n).toBe(1);
    act(() => lock.show({ awaits: true }));
    await pass(AWAIT_MS);
    expect(reads.n).toBe(2);
    const seen = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await pass(3 * AWAIT_MS);
    expect(reads.n).toBe(2);
    seen.mockRestore();
    act(() => lock.show({ awaits: false }));
    await pass(3_600_000);
    expect(reads.n).toBe(2);
  });

  it('it is read at the same times whatever the person does', async () => {
    const { lock, reads } = setup();
    await pass(0);
    act(() => lock.show({ awaits: true }));
    reads.n = 0;
    await pass(AWAIT_MS / 2);
    for (const e of ['focus', 'pointerdown', 'keydown']) window.dispatchEvent(new Event(e));
    const pressed = reads.n;
    await pass(AWAIT_MS / 2 - 1);
    expect(reads.n).toBe(pressed);
    await pass(1);
    expect(reads.n).toBe(pressed + 1);
    await pass(3_600_000);
    expect(reads.n).toBe(pressed + 61);
  });
});

it('what never answers is asked once at a time', async () => {
  fake();
  let open = 0;
  let most = 0;
  let mute = false;
  const machines = ({ signal }: { signal?: AbortSignal } = {}) =>
    !mute
      ? Promise.resolve({ machines: [machine('m_1', 'alpha'), machine('m_2', 'beta', { online: false })] })
      : new Promise<never>((_, no) => {
          most = Math.max(most, ++open);
          signal?.addEventListener('abort', () => {
            open--;
            no(new Error('given up'));
          });
        });
  const resources = vi.fn(() => new Promise<never>(() => {}));
  renderSignedIn(<MachinesAwaited />, { api: { machines, resources }, lem: { lock: fakeLock() } });
  await pass(0);
  expect(resources).toHaveBeenCalledTimes(2);
  await pass(5 * AWAIT_MS);
  expect(resources).toHaveBeenCalledTimes(2);
  mute = true;
  await pass(5 * AWAIT_MS);
  expect(most).toBe(1);
});

it('a machine that comes back is shown online, with what is on it, with no focus and no press', async () => {
  fake();
  let up = false;
  const shell: TerminalItem = {
    ref: { kind: 'terminal', id: 't_1' },
    label: 'shell',
    created_at: 0,
    updated_at: 0,
    state: 'running',
    attached: 0,
  };
  const resources = vi.fn(async (id: string) => list(id, id === 'm_2' && up ? [shell] : []));
  const { store } = renderSignedIn(
    <>
      <MachineList />
      <MachinesAwaited />
    </>,
    {
      api: {
        machines: async () => ({
          machines: [machine('m_1', 'alpha'), machine('m_2', 'beta', { online: up })],
        }),
        resources,
      },
      lem: { lock: fakeLock() },
    },
  );
  await pass(0);
  const offline = () => screen.queryByRole('list', { name: 'Offline machines' });
  expect(within(offline() as HTMLElement).getByText('beta')).toBeTruthy();
  resources.mockClear();
  up = true;
  await pass(AWAIT_MS);
  expect(offline()).toBeNull();
  expect(store.getSnapshot().terminals.map((e) => e.item.label)).toEqual(['shell']);
  expect(resources.mock.calls.map((c) => c[0])).toEqual(['m_2']);
});
