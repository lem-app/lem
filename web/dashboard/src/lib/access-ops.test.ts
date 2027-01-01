// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runOperation } from '@/api/operations';
import type { HeldGrant, LinkItem, ResourceListResponse } from '@/api/types';
import { fakeLock } from '@/test-lock';
import { at, known, network } from '@/test-lock-screens';
import { fakeWorkspace, list, machine } from '@/test-utils';
import { giveAccess, refusalText, setPort, takeAccess, type AccessOps } from './access-ops';
import { InventoryStore } from './inventory';

vi.mock('@/api/operations', async (real) => ({
  ...(await real<typeof import('@/api/operations')>()),
  runOperation: vi.fn(),
}));
const sent = vi.mocked(runOperation);
const args = () => sent.mock.calls.map(([, , , , doc]) => doc.args);

const FAR = Date.now() + 80 * 86_400_000;
const key = (id: string) => ({ machine: id, key_version: 1, alg: 'Ed25519', key_id: 'k' });
const link: LinkItem = {
  id: 'mgr_1',
  host: key('m_b'),
  resource: 'svc_1',
  not_after: FAR,
  label: 'devbox/postgres',
};
const LAPTOP = { kind: 'machine' as const, id: 'm_a', name: 'laptop' };
const OLD = { kind: 'machine' as const, id: 'm_c', name: 'old' };
const PORT = { port: 15432, kind: 'tcp' };

/** What m_a and m_b are listed with, each a list for every time it is read, the last one for the rest. */
async function ops(
  said: Record<string, Partial<ResourceListResponse>[]>,
  { lock = fakeLock(), isHostGone = false, removed = [] as string[] } = {},
) {
  const machines = ['m_a', 'm_b', 'm_c'].map((id) => machine(id, id, { key: key(id) }));
  if (isHostGone) machines.splice(1, 1, { ...machine('m_b', 'm_b'), status: 'revoked' });
  const api = {
    machines: async () => ({ machines }),
    resources: async (id: string) => {
      const all = said[id] ?? [];
      return { ...list(id, []), ...(all.length > 1 ? all.shift() : all[0]) };
    },
  };
  const inventory = new InventoryStore(api);
  await inventory.reload();
  const d: AccessOps = {
    lem: { api, signaling: {}, workspace: fakeWorkspace(), lock } as never,
    inventory,
    known: () => ({ lock: lock.view, machines, removed: new Set(removed) }),
  };
  return { d, inventory };
}

beforeEach(() => {
  sent.mockReset();
  sent.mockResolvedValue({ ok: true } as never);
});

describe('giving access', () => {
  const none = { access_rev: 'r1' };
  const held = (id: string, to: string, resource = 'svc_1') => ({
    id,
    resource,
    grantee: { kind: 'machine' as const, ...key(to) },
    not_after: FAR,
  });
  const both = [held('mgr_1', 'm_a'), held('mgr_2', 'm_c')];

  it('to several is one after the other, each by the state that the one before left', async () => {
    sent.mockResolvedValueOnce({ ok: true, rev: 'r2' } as never);
    const { d, inventory } = await ops({ m_b: [none, none, { access_rev: 'r3', machine_grants: both }] });
    const turn = inventory.accessTurn;
    await giveAccess(d, 'm_b', 'svc_1', [LAPTOP, OLD]);
    expect(args()).toMatchObject([{ rev: 'r1' }, { rev: 'r2' }]);
    expect(inventory.accessTurn, 'the others are looked at').toBe(turn + 1);
  });

  it('to one service says nothing of another', async () => {
    const other = [held('mgr_1', 'm_a', 'svc_2'), held('mgr_2', 'm_c')];
    const before = { access_rev: 'r1', machine_grants: other };
    const after = { ...before, machine_grants: [...other, held('mgr_3', 'm_a')] };
    const { d } = await ops({ m_b: [before, before, after] });
    await giveAccess(d, 'm_b', 'svc_1', [LAPTOP]);
    expect(args()).toMatchObject([{ grantee: key('m_a') }]);
  });

  it('goes to the key of now, whatever another key of that machine has', async () => {
    const was = held('mgr_1', 'm_a');
    const old = { ...was, grantee: { ...was.grantee, key_id: 'old' } };
    const before = { access_rev: 'r1', machine_grants: [old] };
    const after = { ...before, machine_grants: [old, held('mgr_3', 'm_a')] };
    const { d } = await ops({ m_b: [before, before, after] });
    await giveAccess(d, 'm_b', 'svc_1', [LAPTOP]);
    expect(args()).toMatchObject([{ grantee: key('m_a') }]);
  });

  it('that is there already sends nothing', async () => {
    const { d } = await ops({ m_b: [{ access_rev: 'r1', machine_grants: both }] });
    await giveAccess(d, 'm_b', 'svc_1', [LAPTOP]);
    expect(sent).not.toHaveBeenCalled();
  });

  it('with Lock on goes by what the machine signs when it is asked', async () => {
    const pinned = { keyVersion: 1, keyId: 'k' };
    const say = (grants: typeof both) =>
      known({
        m_a: at('locked', { pinned, inStep: true, grants: [], links: [] }),
        m_b: at('locked', { pinned, inStep: true, grants, links: [] }),
      });
    const lock = fakeLock({
      kept: 'known',
      state: 'open',
      ...say([]),
      network: network({ members: ['m_a', 'm_b'] }),
    });
    lock.answer('taken', async () => lock.show(say(both)));
    const { d } = await ops({ m_b: [none] }, { lock });
    await giveAccess(d, 'm_b', 'svc_1', [LAPTOP]);
    expect(sent).not.toHaveBeenCalled();
  });
});

it('with Lock on, what changed is there to see when the press ends', async () => {
  const pinned = { keyVersion: 1, keyId: 'k' };
  const say = (grants: HeldGrant[]) =>
    known({
      m_a: at('locked', { pinned, inStep: true, grants: [], links: [] }),
      m_b: at('locked', { pinned, inStep: true, grants, links: [] }),
    });
  const theirs: HeldGrant = { id: 'mgr_5', resource: 'svc_1', grantee: { kind: 'network' }, not_after: FAR };
  const lock = fakeLock({
    kept: 'known',
    state: 'open',
    ...say([]),
    network: network({ members: ['m_a', 'm_b'] }),
  });
  sent.mockImplementationOnce(async () => {
    lock.answer('taken', async () => lock.show(say([theirs])));
    return { ok: false, error: { code: 'changed', message: '' } } as never;
  });
  const { d } = await ops({ m_b: [{ access_rev: 'r1' }] }, { lock });
  await expect(giveAccess(d, 'm_b', 'svc_1', [LAPTOP])).rejects.toThrow('Access changed.');
  expect(lock.view.machines.get('m_b')?.grants).toEqual([theirs]);
});

it('taking it away has the others looked at', async () => {
  const grant = {
    id: 'mgr_1',
    resource: 'svc_1',
    grantee: { kind: 'machine' as const, ...key('m_a') },
    not_after: FAR,
  };
  const { d, inventory } = await ops({ m_b: [{ access_rev: 'r1' }] });
  const turn = inventory.accessTurn;
  await takeAccess(d, 'm_b', [grant]);
  expect(inventory.accessTurn).toBe(turn + 1);
});

describe('a port', () => {
  const on = { access_rev: 'r2', links: [{ ...link, listen: PORT }] };
  it('is set by the state of now', async () => {
    const { d } = await ops({
      m_a: [{ access_rev: 'r0', links: [link] }, { access_rev: 'r1', links: [link] }, on],
    });
    await setPort(d, 'm_a', 'mgr_1', PORT);
    expect(args()).toMatchObject([{ rev: 'r1', listen: PORT }]);
  });
  it('of a service open to all goes off while a machine removed here is still in the network, and gains no time', async () => {
    const pinned = { keyVersion: 1, keyId: 'k' };
    const mine = { ...link, host: { machine: 'm_b' }, listen: PORT };
    const lock = fakeLock({
      kept: 'known',
      state: 'open',
      ...known({
        m_a: at('locked', { pinned, inStep: true, grants: [], links: [mine] }),
        m_b: at('locked', { pinned, inStep: true, grants: [], links: [] }),
      }),
      network: network({ members: ['m_a', 'm_b', 'm_c'] }),
    });
    const off = { access_rev: 'r2', links: [{ ...mine, listen: undefined }] };
    const { d } = await ops({ m_a: [{ access_rev: 'r1', links: [mine] }, off] }, { lock, removed: ['m_c'] });
    await expect(setPort(d, 'm_a', 'mgr_1', { ...PORT, port: 15433 })).rejects.toThrow('Access changed.');
    expect(sent).not.toHaveBeenCalled();
    await setPort(d, 'm_a', 'mgr_1', undefined);
    expect(args()).toMatchObject([{ link_id: 'mgr_1', host: { machine: 'm_b' }, not_after: FAR }]);
    expect(args()[0]).not.toHaveProperty('listen');
  });
  it.each([
    ['whose machine is gone', { links: [link] }, true],
    ['that Lock ended', { links: [{ ...link, ended: true as const }] }, false],
    ['that is not there', { links: [] }, false],
  ])('is not set for access %s', async (_, over, isHostGone) => {
    const { d } = await ops({ m_a: [{ access_rev: 'r1', ...(over as object) }] }, { isHostGone });
    await expect(setPort(d, 'm_a', 'mgr_1', PORT)).rejects.toThrow('Access changed. Check it and try again.');
    expect(sent).not.toHaveBeenCalled();
  });
});

it.each([
  ['invalid_argument', 'port in use', 'Another service uses this port.'],
  ['name_taken', 'that name is used for another', 'This machine already has a service with that name.'],
  [
    'changed',
    'the access on this machine changed since: look again',
    'Access changed. Check it and try again.',
  ],
  ['too_large', 'too many machines have access', 'This machine has no room for more.'],
  ['invalid_argument', 'Lock ended this access: keep it first', 'The machine refused this. Try again.'],
] as const)('%s, "%s", is told as "%s"', (code, message, told) => {
  expect(refusalText({ code, message })).toBe(told);
});
