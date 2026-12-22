// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

/** The screens on the real keeper, with a control plane that lies: what a fake lock would answer says
 * nothing of what the real one does. */

import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import type { MeResponse } from '@/api/types';
import { ARM_MS } from '@/lib/arming';
import { ASK_MS } from '@/lock/ask';
import { createdPasskey } from '@/lock/passkey';
import { humanFingerprint } from '@lem/runtime/lem-protocol.js';
import {
  FakeAuthenticator,
  FakeControlPlane,
  LockedMachine,
  lockPage,
  memoryStorage,
  MemoryLockStore,
} from '@/test-lock';
import { ALPHA, BETA, button } from '@/test-lock-screens';
import { list, renderSignedIn } from '@/test-utils';
import { LockMachines } from './LockMachines';
import { NEW_TEXT, NewLocked } from '@/components/dialogs/AddMachineDialog';
import { PasskeyList } from './PasskeyList';
import { SignOutOthersDialog } from './SignOutOthers';
import { VERIFY_FIRST } from './VerifyMachine';

const NOW = 1_800_000_000;
const clock = () => NOW;
const BOTH = [ALPHA, BETA];
// A machine that does not answer is given up sooner; one that does has the time even on a busy machine.
const timers = {
  set: (fn: () => void, ms: number) => (ms === ASK_MS ? setTimeout(fn, 1000) : null),
  clear: (t: unknown) => clearTimeout(t as ReturnType<typeof setTimeout>),
} as never;

beforeEach(() => {
  vi.stubGlobal('localStorage', memoryStorage());
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// Lock on for both machines, with two passkeys; then the page is loaded again.
async function world() {
  const [alpha, beta] = await Promise.all([LockedMachine.make('m_a'), LockedMachine.make('m_b')]);
  const cp = new FakeControlPlane([alpha, beta], clock);
  const store = new MemoryLockStore();
  const phone = new FakeAuthenticator();
  const before = lockPage(cp, { store, clock, timers });
  const on = await before.turnOn(phone, 'Lem', BOTH, (again) => again());
  expect(on).toEqual({ locked: ['m_a', 'm_b'], notLocked: [] });
  const other = new FakeAuthenticator();
  const passkey = createdPasskey(await other.create(before.newPasskey('Lem')), NOW);
  expect(await before.change({ add: passkey }, phone, BOTH)).toBe('done');
  await Promise.all(BOTH.map((m) => before.taken(m.machine_id)));
  before.close();
  const lock = lockPage(cp, { store, clock, timers });
  vi.stubGlobal('navigator', {
    ...navigator,
    credentials: { get: (o: { publicKey: PublicKeyCredentialRequestOptions }) => phone.touch(o.publicKey) },
  });
  return { cp, lock };
}
function draw(lock: ReturnType<typeof lockPage>, more: ReactNode = null, logoutOthers = async () => {}) {
  renderSignedIn(
    <>
      <PasskeyList />
      <LockMachines />
      {more}
    </>,
    {
      api: {
        machines: async () => ({ machines: BOTH }),
        resources: async (id: string) => list(id, []),
        logoutOthers,
        me: async () => ({ step_up_fresh: true }) as MeResponse,
      },
      lem: { lock },
    },
  );
}
const names = (label: string) =>
  within(screen.getByRole('list', { name: label }))
    .getAllByRole('listitem')
    .map((li) => li.textContent);
async function press(name: string): Promise<void> {
  await waitFor(() => expect(button(name).getAttribute('aria-disabled')).toBe('false'), {
    timeout: ARM_MS * 3,
  });
  await act(async () => {
    fireEvent.pointerDown(button(name));
    fireEvent.click(button(name), { detail: 1 });
  });
}

it('a control plane that drops every answer: no passkey is made on a list nobody vouched for', async () => {
  const { cp, lock } = await world();
  cp.relay = () => [];
  draw(lock);
  await act(async () => (await screen.findByRole('button', { name: 'Add passkey' })).click());
  expect(await screen.findByRole('button', { name: 'Try again' }, { timeout: 8000 })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Create passkey' })).toBeNull();
}, 30_000);

it('a control plane that answers for an absent machine under a key of its own hides nothing', async () => {
  const { cp, lock } = await world();
  const beta = cp.machines.get('m_b');
  cp.machines.delete('m_b');
  draw(lock);
  const removes = await screen.findAllByRole('button', { name: /^Remove Passkey, added / });
  await act(async () => removes[1]?.click());
  await press('Remove passkey');
  expect(
    await screen.findByRole('heading', { name: 'Not removed everywhere yet' }, { timeout: 8000 }),
  ).toBeTruthy();

  const impostor = await LockedMachine.make('m_b');
  cp.machines.set('m_b', impostor);
  await act(async () => void (await lock.look(BOTH)));
  await act(async () => void lock.taken('m_b').catch(() => {}));
  await waitFor(() => expect(lock.view.machines.get('m_b')?.stands).toBe('key'));
  expect(screen.getByRole('heading', { name: 'Not removed everywhere yet' })).toBeTruthy();
  expect(names('May still open')).toEqual(['beta']);
  await act(async () => button('Done').click());
  expect(names('Still opens')).toEqual(['beta']);
  expect(beta?.chain?.state.passkeys).toHaveLength(2);
}, 30_000);

it('signing out others while one machine is away: it is named until it has taken the Change itself', async () => {
  const { cp, lock } = await world();
  const beta = cp.machines.get('m_b');
  cp.machines.delete('m_b');
  const logout = vi.fn(async () => {});
  draw(lock, <SignOutOthersDialog close={() => {}} onEnded={() => {}} />, logout);
  await press('Sign out others');
  await waitFor(() => expect(logout).toHaveBeenCalledTimes(1), { timeout: 8000 });
  expect(await screen.findByRole('heading', { name: 'Not everywhere yet' }, { timeout: 8000 })).toBeTruthy();
  expect(names('May still open')).toEqual(['beta']);
  if (beta !== undefined) cp.machines.set('m_b', beta);
  await act(async () => lock.taken('m_b'));
  expect(screen.getByRole('heading', { name: 'Other browsers locked out' })).toBeTruthy();
}, 30_000);

it('a machine that starts late is asked again, and Locked is said only once it has answered', async () => {
  const { cp, lock } = await world();
  const beta = cp.machines.get('m_b');
  cp.machines.delete('m_b');
  await act(async () => void (await lock.look(BOTH)));
  draw(lock, <NewLocked machineId="m_b" />);
  const said = () => screen.getByTestId('new-locked').textContent;
  expect(said()).toBe(NEW_TEXT.waiting);
  await act(async () => void (await new Promise((r) => setTimeout(r, 1500))));
  expect(said()).toBe(NEW_TEXT.waiting);
  if (beta !== undefined) cp.machines.set('m_b', beta);
  await waitFor(() => expect(said()).toBe('Locked'), { timeout: 12_000 });
}, 30_000);

// Only machines that answer under keys this browser does not believe.
async function strangers() {
  const w = await world();
  w.cp.machines.delete('m_b');
  const alpha = await LockedMachine.make('m_a');
  w.cp.machines.set('m_a', alpha);
  return { ...w, alpha };
}

it('no passkey can be added while no machine is verified: verifying it in the refusal is the way on', async () => {
  const { lock, alpha } = await strangers();
  draw(lock);
  await act(async () => (await screen.findByRole('button', { name: 'Add passkey' })).click());
  expect(await screen.findByText(VERIFY_FIRST, undefined, { timeout: 8000 })).toBeTruthy();
  const refusal = screen.getByRole('dialog', { name: 'Add passkey' });
  await act(async () => within(refusal).getByRole('button', { name: 'Verify alpha' }).click());
  const code = await humanFingerprint(alpha.machineKey);
  fireEvent.change(screen.getByLabelText('Machine key'), { target: { value: code } });
  await act(async () => void fireEvent.submit(screen.getByLabelText('Machine key')));
  await waitFor(() => expect(lock.view.machines.get('m_a')?.stands).not.toBe('key'), { timeout: 8000 });
  await waitFor(() => expect(screen.queryByText(VERIFY_FIRST)).toBeNull(), { timeout: 8000 });
}, 30_000);

it('a machine that is not verified does not keep another from being added', async () => {
  const { cp, lock } = await strangers();
  await lock.look(BOTH);
  expect(lock.view.machines.get('m_a')?.stands).toBe('key');
  const enrol = lock.forNew();
  expect(enrol).not.toBeNull();
  const fresh = await LockedMachine.make('m_c');
  fresh.state = 'joining';
  fresh.waits = enrol === null ? null : { lockId: enrol.id, head: enrol.head };
  cp.machines.set('m_c', fresh);
  await lock.added('m_c', fresh.machineKey, 1);
  await lock.taken('m_c');
  expect(lock.view.machines.get('m_c')).toMatchObject({ stands: 'locked', reached: true });
}, 30_000);
