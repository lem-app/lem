// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

/** What the tests of Lock's screens share: a view to draw, and a press that counts. Lock itself is
 * faked by test-lock.ts. */

import { act, fireEvent, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { vi } from 'vitest';
import type { MachineSummary } from '@/api/types';
import { ARM_MS } from '@/lib/arming';
import type { Lock, LockView, MachineView, Standing } from '@/lock/keeper';
import type { NetworkView } from '@/lock/network';
import type { Passkey } from '@/lock/statements';
import type { FakeLock } from '@/test-lock';
import { fakeClock, list, machine, renderSignedIn, terminal } from '@/test-utils';

export const ALPHA = machine('m_a', 'alpha');
export const BETA = machine('m_b', 'beta');

export const at = (stands: Standing, more: Partial<MachineView> = {}): MachineView => ({
  stands,
  off: stands === 'unlocked',
  on: stands === 'locked',
  behind: false,
  stuck: false,
  split: false,
  unread: false,
  unwritable: false,
  branch: null,
  other: false,
  vouched: false,
  shares: null,
  sharesCut: false,
  grants: null,
  links: null,
  accessCut: false,
  inStep: false,
  pinned: null,
  ...more,
});
// A machine on a side of its own, with the passkeys that open it.
export const split = (passkeys: readonly Passkey[], more: Partial<MachineView> = {}): MachineView =>
  at('locked', { behind: true, stuck: true, split: true, branch: { id: 'theirs', passkeys }, ...more });
export const unread = at('locked', { behind: true, stuck: true, unread: true });
export const known = (m: Record<string, MachineView>): Pick<LockView, 'machines'> => ({
  machines: new Map(Object.entries(m)),
});

/** Before each test: a press arms only in a page that has the focus. Undone by vi.restoreAllMocks()
 * and what fakeClock() names. */
export function armedPage(): void {
  fakeClock();
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
}

export const wait = () => act(async () => void vi.advanceTimersByTime(ARM_MS));
export const flush = () => act(async () => {});
export const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;
/** A press that begins once the button has been on screen long enough. */
export async function press(name: string): Promise<void> {
  await wait();
  await act(async () => {
    fireEvent.pointerDown(button(name));
    fireEvent.click(button(name), { detail: 1 });
  });
}
export const count = (lock: FakeLock, what: keyof Lock): number =>
  lock.calls.filter((c) => c.what === what).length;

/** alpha and beta, one terminal on alpha. */
export function showLocked(ui: ReactNode, lock: FakeLock, machines: MachineSummary[] = [ALPHA, BETA]) {
  return renderSignedIn(ui, {
    api: {
      machines: async () => ({ machines }),
      resources: async (id: string) => list(id, id === 'm_a' ? [terminal('t1', 'shell')] : []),
    },
    lem: { lock },
  });
}

/** The machines in the network, as this browser knows them. */
export const network = (over: Partial<NetworkView> = {}): NetworkView => ({
  head: over.members === undefined ? undefined : 'h',
  members: [],
  rekeyed: [],
  verified: [],
  were: [],
  dropped: [],
  may: ['m_a', 'm_b'],
  waiting: [],
  split: [],
  lastBy: null,
  ...over,
});
