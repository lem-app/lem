// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Giving access with the real core: its store, its reports and its proofs. Only the network, the passkey
// and the machine's own engine are stood in for.

import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ProblemError, type Api } from '@/api/client';
import { runOperation, type OperationOutcome } from '@/api/operations';
import type { MachineSummary, ShareItem } from '@/api/types';
import { SharingSection } from '@/components/sharing/OwnerSharing';
import { SharingStore } from '@/lib/share-store';
import {
  FakeAuthenticator,
  FakeControlPlane,
  LockedMachine,
  lockPage,
  memoryStorage,
  MemoryLockStore,
} from '@/test-lock';
import { share, TRM } from '@/test-sharing';
import { list, machine, OpenDialog, renderSignedIn, terminal } from '@/test-utils';
import type { LockKeeper } from './core';
import { STOP_TEXT } from './keeper';
import { hasAccess, keepable, keepShares, machineEnded, seen } from './shares';

vi.mock('@/api/operations', async (original) => ({
  ...(await original<typeof import('@/api/operations')>()),
  runOperation: vi.fn(),
}));

const clock = () => Math.floor(Date.now() / 1000);
const listed = (...ids: string[]) =>
  ids.map((machine_id) => ({ machine_id, online: true }) as unknown as MachineSummary);
const invitation = (machineId: string) =>
  share({
    state: 'accepted',
    machine_id: machineId,
    role: 'terminal.typist',
    lifetime: 86400,
    grantee_id: 'u_bob',
    grantee_name: 'Bob Smith',
  });

let page: LockKeeper;
let cp: FakeControlPlane;
let phone: FakeAuthenticator;
// The machines that could open the proof of a grant.
let proven: string[];

beforeEach(async () => {
  vi.stubGlobal('localStorage', memoryStorage());
  cp = new FakeControlPlane([await LockedMachine.make('m_1')], clock);
  phone = new FakeAuthenticator();
  page = lockPage(cp, { store: new MemoryLockStore(), clock });
  proven = [];
  vi.mocked(runOperation).mockImplementation(async (_api, _signaling, _workspace, id, doc) => {
    const shown = await page.operation(id, {
      requestHash: new Uint8Array(32),
      key: doc.key,
      notAfter: Date.now() + 60_000,
    });
    if (shown === undefined || (await cp.machines.get(id)?.shown(shown)) == null)
      return { ok: false } as OperationOutcome;
    proven.push(id);
    return { ok: true } as OperationOutcome;
  });
});
afterEach(() => {
  cleanup();
  page.close();
  vi.unstubAllGlobals();
});

const turnOn = (...ids: string[]) => page.turnOn(phone, 'Lem', listed('m_1', ...ids), (again) => again());
// One this browser knows from when Lock came on, and that did not take it then.
async function without(): Promise<LockedMachine> {
  const m = await LockedMachine.make('m_2');
  cp.machines.set('m_2', m);
  m.start = async () => false;
  await turnOn('m_2');
  return m;
}
const turnOff = () => page.change({ off: true }, phone, listed('m_1'));

async function show(ui: React.ReactNode, s: ShareItem, confirmShare = vi.fn<Api['confirmShare']>()) {
  const api = {
    machines: async () => ({ machines: [machine('m_1', 'laptop'), machine('m_2', 'desk')] }),
    resources: async (id: string) => list(id, [terminal(TRM, 'build')]),
    shares: async () => ({ shares: [s] }),
    shared: async () => ({ shares: [], invitations_total: 0 }),
    confirmShare,
  } as unknown as Partial<Api>;
  const sharing = new SharingStore(api as Api, { on: true });
  await sharing.refresh('owned');
  const r = renderSignedIn(ui, { api, sharing, lem: { lock: page } });
  await act(() => new Promise((res) => setTimeout(res, 0)));
  return r;
}
async function open(s: ShareItem, confirmShare: ReturnType<typeof given>) {
  const request = { kind: 'share', machineId: s.machine_id, resourceId: TRM, confirm: s.id } as const;
  await show(<OpenDialog request={request} />, s, confirmShare);
  return screen.findByRole('dialog', { name: 'Give access?' });
}
const give = (d: HTMLElement) => fireEvent.click(within(d).getByTestId('give-access'));
const given = (s: ShareItem) =>
  vi.fn<Api['confirmShare']>(async () => ({ ...s, state: 'active', not_after: Date.now() + 86400_000 }));

it('Lock on: the machine opens the proof that came with the grant', async () => {
  await turnOn();
  const s = invitation('m_1');
  const confirmShare = given(s).mockRejectedValueOnce(
    new ProblemError({ type: 'about:blank', title: 'Locked', status: 409, code: 'machine_locked' }),
  );
  give(await open(s, confirmShare));
  await screen.findByTestId('access-given');
  expect(proven).toEqual(['m_1']);
  expect(confirmShare).toHaveBeenCalledTimes(2);
});

it.each([
  ['a machine added since', 'm_2'],
  ['the machine that was locked', 'm_1'],
])('Lock on, then off: %s is shared from as if there never was a lock', async (_, id) => {
  await turnOn();
  expect(await turnOff()).toBe('done');
  cp.machines.set('m_2', await LockedMachine.make('m_2'));
  const s = invitation(id);
  const confirmShare = given(s);
  give(await open(s, confirmShare));
  await screen.findByTestId('access-given');
  expect(confirmShare).toHaveBeenCalledTimes(1);
  expect(proven).toEqual([]);
});

it('Lock on, then off: a known machine under another key is still refused', async () => {
  await turnOn();
  await turnOff();
  cp.machines.set('m_1', await LockedMachine.make('m_1'));
  const s = invitation('m_1');
  const confirmShare = given(s);
  const d = await open(s, confirmShare);
  give(d);
  expect(await within(d).findByText(STOP_TEXT.identity)).toBeTruthy();
  expect(confirmShare).not.toHaveBeenCalled();
});

it('Lock on: a machine without it is asked before the control plane is, and shared from', async () => {
  await without();
  const s = invitation('m_2');
  const confirmShare = given(s);
  const d = await open(s, confirmShare);
  await waitFor(() => expect(page.view.machines.get('m_2')?.off).toBe(true));
  const before = cp.requests.length;
  let asked = false;
  confirmShare.mockImplementation(async () => {
    asked = cp.requests.slice(before).some((q) => q.machine_id === 'm_2');
    return { ...s, state: 'active', not_after: Date.now() + 86400_000 };
  });
  give(d);
  await screen.findByTestId('access-given');
  expect(asked).toBe(true);
});

it('Lock on: a machine that another browser locked since is not shared from by the old word', async () => {
  const m = await without();
  const s = invitation('m_2');
  const confirmShare = given(s);
  const d = await open(s, confirmShare);
  await waitFor(() => expect(page.view.machines.get('m_2')?.off).toBe(true));
  const chain = cp.machines.get('m_1')?.chain;
  if (chain == null) throw new Error('not locked');
  await m.lock(chain.state.lockId, chain);
  give(d);
  expect(await within(d).findByText(/Look at the end shown now/)).toBeTruthy();
  expect(confirmShare).not.toHaveBeenCalled();
});

it('a store not read yet, and one that cannot be read: nothing is a fact, and nothing is granted', async () => {
  await turnOn();
  const active = { ...invitation('m_1'), state: 'active' as const, not_after: Date.now() + 86400_000 };
  for (const how of ['loading', 'unreadable'] as const) {
    const bad = new MemoryLockStore();
    bad.chain = how === 'loading' ? () => new Promise(() => {}) : () => Promise.reject(new Error('blocked'));
    page = lockPage(cp, { store: bad, clock });
    const { container } = await show(<SharingSection />, active);
    await waitFor(() => expect(page.view.kept).toBe(how));
    expect(container.textContent).toContain('Not confirmed');
    expect(container.textContent).not.toContain('Active');
    expect(hasAccess(active, page)).toBe(false);
    cleanup();
  }
  const s = invitation('m_1');
  const confirmShare = given(s);
  const d = await open(s, confirmShare);
  give(d);
  expect(await within(d).findByText(STOP_TEXT.storage)).toBeTruthy();
  expect(confirmShare).not.toHaveBeenCalled();
});

it('Lock on: a share is what the machine signs of it, until it signs otherwise', async () => {
  await turnOn();
  const m = cp.machines.get('m_1');
  if (m === undefined) throw new Error('no machine');
  const end = Date.now() + 5 * 86400_000;
  const s = { ...invitation('m_1'), state: 'active' as const, not_after: end + 86400_000 };
  const told = { id: s.id, resource: s.resource, grantee: 'u_bob', role: s.role, not_after: end };
  m.shares = [told];
  await page.taken('m_1');
  expect(seen(s, page)).toMatchObject({ on: 'open', share: { not_after: end } });
  // The control plane said that it ended the share, and the machine had not heard of it.
  expect(await machineEnded(page, 'm_1', s.id)).toBe(false);
  m.shares = [{ ...told, ended: true }];
  expect(await machineEnded(page, 'm_1', s.id)).toBe(true);
  expect(seen(s, page).on).toBe('ended');

  const k = keepable(s);
  if (typeof k === 'string') throw new Error(k);
  const why = vi.fn();
  const deps = { lock: page, workspace: {} } as unknown as Parameters<typeof keepShares>[0];
  await keepShares(deps, [k], why);
  expect(why).toHaveBeenCalledWith(s.id, null);
  expect(proven).toEqual(['m_1']);
  // By this page's own grant, for the last report is from before it; then by the next report.
  expect(seen(s, page).on).toBe('open');
  m.shares = [];
  await page.taken('m_1');
  expect(seen(s, page).on).toBe('unconfirmed');
});
