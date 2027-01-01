// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runOperation } from '@/api/operations';
import type {
  HeldGrant,
  HeldLink,
  LinkItem,
  MachineGrantee,
  ResourceListResponse,
  ServiceItem,
} from '@/api/types';
import type { LockView, MachineView } from '@/lock/keeper';
import { END_MARGIN_MS } from '@/lock/shares';
import { fakeLock } from '@/test-lock';
import { at, network } from '@/test-lock-screens';
import { fakeWorkspace, list, machine } from '@/test-utils';
import { AccessLoop, EVERY_MS } from './access-loop';
import { InventoryStore } from './inventory';

vi.mock('@/api/operations', async (real) => ({
  ...(await real<typeof import('@/api/operations')>()),
  runOperation: vi.fn(),
}));
const sent = vi.mocked(runOperation);
const DAY = 86_400_000;
const NOW = Date.UTC(2030, 0, 1);

const key = (id: string, key_id = 'k') => ({ machine: id, key_version: 1, alg: 'Ed25519', key_id });
const K = { alg: 'Ed25519', key_id: 'k' };
const LAPTOP = machine('m_a', 'laptop', { key: K });
const pinned = (keyId = 'k') => ({ keyVersion: 1, keyId });
const toLaptop: MachineGrantee = { kind: 'machine', ...key('m_a') };
const grant = (over: Partial<HeldGrant> = {}): HeldGrant => ({
  id: 'mgr_1',
  resource: 'svc_1',
  grantee: toLaptop,
  not_after: NOW + 82 * DAY,
  ...over,
});
const link = (host: string): HeldLink => ({
  id: 'mgr_9',
  host: key(host),
  resource: 'svc_9',
  not_after: NOW + 82 * DAY,
});

interface World {
  lock?: Partial<LockView>;
  b?: Partial<MachineView>;
  // What the control plane says of m_b.
  list?: Partial<ResourceListResponse>;
  a?: Partial<MachineView>;
  // And of m_a.
  aList?: Partial<ResourceListResponse>;
  // What m_a signed that it calls each, by the sealed name.
  sealed?: Record<string, string>;
  online?: boolean;
  removed?: Set<string>;
  trusted?: boolean;
  listed?: ReturnType<typeof machine>[];
}

const loops: (() => void)[] = [];

/** m_b lets others in, m_a is one of them. */
async function world(w: World, isLocked = w.lock !== undefined || w.b !== undefined) {
  const lock = fakeLock(
    isLocked
      ? {
          kept: 'known',
          state: 'open',
          network: network({ members: ['m_a', 'm_b'] }),
          machines: new Map([
            ['m_a', at('locked', { pinned: pinned(), ...w.a })],
            ['m_b', at('locked', { pinned: pinned(), inStep: true, grants: [], links: [], ...w.b })],
          ]),
          ...w.lock,
        }
      : {},
  );
  let online = w.online ?? true;
  const api = {
    machines: async () => ({
      machines: w.listed ?? [LAPTOP, machine('m_b', 'devbox', { online, key: K })],
    }),
    resources: vi.fn(async (id: string): Promise<ResourceListResponse> => ({
      ...list(id, []),
      ...(id === 'm_b' && { access_rev: 'r1', ...w.list }),
      ...(id === 'm_a' && w.aList),
    })),
  };
  const inventory = new InventoryStore(api);
  const removed = w.removed ?? new Set<string>();
  const loop = new AccessLoop({
    lem: {
      api,
      signaling: {},
      workspace: fakeWorkspace(),
      lock,
      names: { link: async (_: string, l: HeldLink) => w.sealed?.[l.name ?? ''] ?? null },
    } as never,
    inventory,
    removed: () => removed,
    trusted: w.trusted ?? true,
  });
  await inventory.reload();
  const stop = loop.start();
  loops.push(stop);
  await settle();
  return {
    lock,
    inventory,
    api,
    removed,
    stop,
    up: async () => {
      online = true;
      await inventory.reload();
      await settle();
    },
  };
}
const settle = async () => {
  for (let i = 0; i < 60; i++) await Promise.resolve();
};
const docs = () => sent.mock.calls.map(([, , , id, doc]) => ({ at: id, ...doc }));
const kinds = () => docs().map((d) => `${d.at} ${d.kind}`);

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  sent.mockReset();
  sent.mockResolvedValue({ ok: true } as never);
});
afterEach(() => {
  for (const stop of loops.splice(0)) stop();
  vi.useRealTimers();
});

describe('access near its end is renewed', () => {
  it('to ninety days on, less the margin for clocks, with Lock off by the list', async () => {
    await world({ list: { machine_grants: [grant()] } });
    expect(docs()).toMatchObject([
      {
        at: 'm_b',
        kind: 'link.renew',
        target: { kind: 'service', id: 'svc_1' },
        args: { rev: 'r1', grant_id: 'mgr_1', not_after: NOW + 90 * DAY - END_MARGIN_MS },
      },
    ]);
    expect(docs()[0]?.args).not.toHaveProperty('keep');
  });

  it.each([
    ['not with 83 days left', { not_after: NOW + 83 * DAY }, 0],
    ['with less', { not_after: NOW + 83 * DAY - 1 }, 1],
    ['not once it is over', { not_after: NOW }, 0],
    ['not one that Lock ended', { ended: true as const }, 0],
    ['to all machines', { grantee: { kind: 'network' as const } }, 1],
    ['not to a kind that this page does not know', { grantee: { kind: 'group' } as never }, 0],
  ])('%s', async (_, over, times) => {
    await world({ b: { grants: [grant(over)] } });
    expect(sent).toHaveBeenCalledTimes(times);
  });

  it('every six hours while the page stays open', async () => {
    const { lock } = await world({ b: { grants: [grant({ not_after: NOW + 83 * DAY })] } });
    lock.show({});
    await vi.advanceTimersByTimeAsync(EVERY_MS - 1);
    expect(sent).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toHaveBeenCalledTimes(1);
  });

  it('no more once the page is done with it', async () => {
    const w = await world({ b: { grants: [grant({ not_after: NOW + 83 * DAY })] } });
    w.stop();
    await vi.advanceTimersByTimeAsync(EVERY_MS);
    expect(sent).not.toHaveBeenCalled();
  });

  it('once, though the page hears of more while it is under way', async () => {
    let done = () => {};
    sent.mockImplementation(() => new Promise((resolve) => (done = () => resolve({ ok: true } as never))));
    const w = await world({ b: { grants: [grant()] } });
    await vi.advanceTimersByTimeAsync(EVERY_MS);
    w.lock.show({});
    await settle();
    expect(sent).toHaveBeenCalledTimes(1);
    done();
  });

  it('not one that the control plane has as ending', async () => {
    await world({ list: { machine_grants: [{ ...grant(), ending: true }] } });
    expect(sent).not.toHaveBeenCalled();
  });

  it.each(['loading', 'unreadable'] as const)('not while what is kept of Lock is %s', async (kept) => {
    const w = await world({ lock: { kept, state: 'off' }, list: { machine_grants: [grant()] } });
    expect(w.lock.calls).toEqual([]);
    expect(sent).not.toHaveBeenCalled();
  });

  it('where the machine is there, and once it is', async () => {
    const w = await world({ online: false, list: { machine_grants: [grant()] } });
    expect(sent).not.toHaveBeenCalled();
    await w.up();
    expect(kinds()).toEqual(['m_b link.renew']);
  });

  it('by no browser that is not trusted', async () => {
    await world({ trusted: false, list: { machine_grants: [grant()] } });
    expect(sent).not.toHaveBeenCalled();
  });

  it('by none that has yet to use the passkey', async () => {
    await world({ lock: { state: 'locked' }, b: { grants: [grant()] } });
    expect(sent).not.toHaveBeenCalled();
  });
  it('nor at a machine with another lock, whose passkey this browser has yet to use', async () => {
    await world({ b: { grants: [grant()], other: true } });
    expect(sent).not.toHaveBeenCalled();
  });

  it("with Lock on by the machine's word, asked for now, and not by the list", async () => {
    const { lock } = await world({ b: { grants: [] }, list: { machine_grants: [grant()] } });
    expect(lock.calls.filter((c) => c.what === 'taken').map((c) => c.args)).toEqual([['m_b']]);
    expect(sent).not.toHaveBeenCalled();
  });

  it('after the access there changed, by what is there then', async () => {
    sent.mockResolvedValueOnce({ ok: false, error: { code: 'changed', message: '' } } as never);
    const w = await world({ list: { machine_grants: [grant()] } });
    expect(kinds()).toEqual(['m_b link.renew', 'm_b link.renew']);
    expect(w.api.resources.mock.calls.filter(([id]) => id === 'm_b')).toHaveLength(2);
  });

  it('nowhere that no machine knows of it, and none of them is asked', async () => {
    const { lock } = await world({ b: { grants: null, links: null }, list: { access_rev: undefined } });
    expect(lock.calls).toEqual([]);
    expect(sent).not.toHaveBeenCalled();
  });
});

describe('to all machines, with Lock on', () => {
  const all = [grant({ grantee: { kind: 'network' } })];
  it('not at a machine that is behind on the list of them', async () => {
    await world({ b: { grants: all, inStep: false } });
    expect(sent).not.toHaveBeenCalled();
  });
  it('not where there is no list', async () => {
    await world({ b: { grants: all }, lock: { network: network() } });
    expect(sent).not.toHaveBeenCalled();
  });
  it.each([
    ['removed here', { members: ['m_a', 'm_b'] }],
    ['removed here, and there under another key', { members: ['m_b'], rekeyed: ['m_a'] }],
  ])('not while the list has a machine that was %s', async (_, over) => {
    await world({ b: { grants: all }, lock: { network: network(over) }, removed: new Set(['m_a']) });
    expect(sent).not.toHaveBeenCalled();
  });
});

describe('nothing is renewed for a machine that is gone', () => {
  const b = { grants: [grant()] };
  it('removed here, whatever the list says', async () => {
    await world({ b, removed: new Set(['m_a']) });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(kinds()).not.toContain('m_b link.renew');
  });
  it('dropped by the newest list', async () => {
    await world({ b, lock: { network: network({ members: ['m_b'], dropped: ['m_a'] }) } });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(kinds()).not.toContain('m_b link.renew');
  });
  it('that the account no longer has', async () => {
    await world({ b, listed: [machine('m_b', 'devbox')] });
    expect(sent).not.toHaveBeenCalled();
  });
  it.each([
    ['under another key', pinned('other')],
    ['under a later version of its key', { keyVersion: 2, keyId: 'k' }],
    ['under a key nobody here knows', null],
  ])('%s', async (_, was) => {
    await world({
      lock: {
        machines: new Map([
          ['m_a', at('locked', { pinned: was })],
          ['m_b', at('locked', { pinned: pinned(), inStep: true, links: [], ...b })],
        ]),
      },
    });
    expect(sent).not.toHaveBeenCalled();
  });
});

describe('what names a machine that was removed here', () => {
  const removed = new Set(['m_a']);
  it("is taken away by the machine's word", async () => {
    await world({ b: { grants: [grant()], links: [link('m_a')] }, removed });
    expect(docs()).toMatchObject([
      {
        at: 'm_b',
        kind: 'link.revoke',
        target: { kind: 'service', id: 'svc_1' },
        args: { grant_id: 'mgr_1' },
      },
      { at: 'm_b', kind: 'link.remove', target: { kind: 'machine', id: 'm_b' }, args: { link_id: 'mgr_9' } },
    ]);
  });
  it('and with Lock on not by that of the control plane, which could give any access its name', async () => {
    const far = { not_after: NOW + 90 * DAY };
    await world({
      b: {
        grants: [grant({ grantee: { kind: 'machine', ...key('m_c') }, ...far })],
        links: [link('m_c')],
      },
      list: { machine_grants: [grant()], links: [link('m_a')] },
      removed,
    });
    expect(sent).not.toHaveBeenCalled();
  });
  it('again where that was refused', async () => {
    sent.mockResolvedValueOnce({ ok: false, error: { code: 'internal', message: '' } } as never);
    await world({ b: { grants: [grant()] }, removed });
    await vi.advanceTimersByTimeAsync(EVERY_MS);
    expect(kinds()).toEqual(['m_b link.revoke', 'm_b link.revoke']);
  });
  it('with Lock off too, from a browser that is not trusted too, and once', async () => {
    const w = await world({
      list: { machine_grants: [grant()], links: [link('m_a')] },
      removed,
      trusted: false,
    });
    expect(kinds()).toEqual(['m_b link.revoke', 'm_b link.remove']);
    await vi.advanceTimersByTimeAsync(EVERY_MS);
    expect(sent).toHaveBeenCalledTimes(2);
    expect(w.api.resources.mock.calls.filter(([id]) => id === 'm_b').length).toBeGreaterThan(1);
  });
  it('once its holder is there', async () => {
    const w = await world({ online: false, list: { machine_grants: [grant()] }, removed });
    expect(sent).not.toHaveBeenCalled();
    await w.up();
    expect(kinds()).toEqual(['m_b link.revoke']);
  });
  it('at once after it is removed', async () => {
    const w = await world({ list: { machine_grants: [grant({ not_after: NOW + 90 * DAY })] } });
    expect(sent).not.toHaveBeenCalled();
    w.removed.add('m_a');
    await w.inventory.reload();
    await settle();
    expect(kinds()).toEqual(['m_b link.revoke']);
  });
  it('and nothing else is', async () => {
    const far = { not_after: NOW + 90 * DAY };
    await world({
      b: {
        grants: [
          grant({ grantee: { kind: 'network' }, ...far }),
          grant({ id: 'mgr_3', grantee: { kind: 'machine', ...key('m_c') }, ...far }),
        ],
        links: [link('m_c')],
      },
      removed,
    });
    expect(sent).not.toHaveBeenCalled();
  });
});

const FAR = NOW + 90 * DAY;
const service = (id: string, label: string): ServiceItem =>
  ({
    ref: { kind: 'service', id },
    label,
    upstream: { scheme: 'tcp', host: '127.0.0.1', port: 5432 },
  }) as never;
const POSTGRES = service('svc_1', 'postgres');

describe('a machine that was given access is told of it', () => {
  const given = { machine_grants: [grant({ not_after: FAR })], services: [POSTGRES] };
  const aList = { access_rev: 'ra' };
  const set = () => docs().filter((d) => d.kind === 'link.set');
  /** As a machine that keeps what it is told. */
  const both = { list: given, aList };

  it('once, by the names of now, to the key of now, and with no port', async () => {
    const devbox = { ...machine('m_b', 'Dev Box!'), key: { alg: 'Ed25519', key_id: 'kb' } };
    await world({ ...both, listed: [machine('m_a', 'laptop'), devbox] });
    expect(docs()).toEqual([
      {
        at: 'm_a',
        kind: 'link.set',
        key: expect.any(String),
        target: { kind: 'machine', id: 'm_a' },
        args: {
          rev: 'ra',
          link_id: 'mgr_1',
          host: key('m_b', 'kb'),
          resource: 'svc_1',
          name: 'postgres',
          machine_name: 'dev-box',
          not_after: FAR - END_MARGIN_MS,
        },
      },
    ]);
  });

  const locked = {
    b: { grants: [grant({ not_after: FAR })] },
    a: { grants: [], links: [] as HeldLink[], inStep: true },
    list: { services: [POSTGRES] },
    aList,
  };
  it('with Lock on, to the key that this browser holds it to', async () => {
    const lying = { ...machine('m_b', 'devbox'), key: { alg: 'Ed25519', key_id: 'evil' } };
    await world({ ...locked, listed: [machine('m_a', 'laptop'), lying] });
    expect(set().map((d) => d.args)).toMatchObject([{ host: key('m_b', 'k') }]);
  });
  it('with Lock on, of no access that only the list has', async () => {
    await world({ ...locked, b: { grants: [] }, list: { ...given } });
    expect(set()).toEqual([]);
  });
  it('and names no key where all machines have access', async () => {
    const all = [grant({ not_after: FAR, grantee: { kind: 'network' } })];
    await world({ ...locked, b: { grants: all } });
    expect(set().map((d) => d.args)).toMatchObject([{ host: { machine: 'm_b' } }]);
  });
  it.each([
    ['it is not in the network', { lock: { network: network({ members: ['m_b'] }) } }],
    ['it is behind on the list', { a: { ...locked.a, inStep: false } }],
  ])('not where all machines have access and %s', async (_, over) => {
    const all = [grant({ not_after: FAR, grantee: { kind: 'network' } })];
    const w: World = { ...locked, b: { grants: all }, ...over };
    if (w.lock !== undefined)
      w.lock.machines = new Map([
        ['m_a', at('locked', { pinned: pinned(), ...w.a })],
        ['m_b', at('locked', { pinned: pinned(), inStep: true, links: [], ...w.b })],
      ]);
    await world(w);
    expect(set()).toEqual([]);
  });
  it.each<[string, Partial<World>]>([
    ['by a browser that is not trusted', { trusted: false }],
    ['of a machine that was removed here', { removed: new Set(['m_b']) }],
    ['of access that is over', { list: { ...given, machine_grants: [grant({ not_after: NOW })] } }],
    ['of a service whose name nobody here could read', { list: { ...given, services: [] } }],
    ['below the version that has it', { aList: {} }],
  ])('not %s', async (_, over) => {
    await world({ ...both, ...over });
    expect(set()).toEqual([]);
  });
  it('with Lock on, not of access that is ending', async () => {
    await world({
      ...locked,
      list: { services: [POSTGRES], machine_grants: [{ ...grant(), ending: true }] },
    });
    expect(set()).toEqual([]);
  });
  it('not twice for one service', async () => {
    const other = {
      ...link('m_b'),
      id: 'mgr_0',
      resource: 'svc_1',
      not_after: FAR,
      label: 'devbox/postgres',
    };
    await world({
      list: { ...given, machine_grants: [grant({ not_after: FAR }), grant({ id: 'mgr_0', not_after: FAR })] },
      aList: { ...aList, links: [other] },
    });
    expect(set()).toEqual([]);
  });
  it('where all machines have access, though Lock ended what it had of its own', async () => {
    const was = { ...link('m_b'), id: 'mgr_0', resource: 'svc_1', ended: true as const, not_after: FAR };
    const all = [
      grant({ id: 'mgr_0', not_after: FAR, ended: true }),
      grant({ not_after: FAR, grantee: { kind: 'network' } }),
    ];
    await world({ ...locked, a: { ...locked.a, links: [was] }, b: { grants: all } });
    expect(set().map((d) => d.args)).toMatchObject([{ link_id: 'mgr_1', host: { machine: 'm_b' } }]);
  });
  it('under a name that no other machine or service has there', async () => {
    const taken = [
      { ...link('m_c'), id: 'mgr_7', not_after: FAR, label: 'devbox/postgres' },
      { ...link('m_b'), id: 'mgr_8', resource: 'svc_8', not_after: FAR, label: 'devbox-2/postgres' },
    ];
    await world({
      list: {
        ...given,
        machine_grants: [
          grant({ not_after: FAR }),
          grant({ id: 'mgr_8', resource: 'svc_8', not_after: FAR }),
        ],
      },
      aList: { ...aList, links: taken },
      listed: [LAPTOP, machine('m_b', 'devbox', { key: K }), machine('m_c', 'other', { key: K })],
    });
    expect(set().map((d) => d.args)).toMatchObject([{ name: 'postgres-2', machine_name: 'devbox-2' }]);
  });
  it('again where what it had ended by its date, without its port', async () => {
    const was = {
      ...link('m_b'),
      id: 'mgr_1',
      resource: 'svc_1',
      not_after: NOW - 1,
      listen: { port: 15432, kind: 'tcp' },
    };
    await world({ list: given, aList: { ...aList, links: [{ ...was, label: 'old/db' }] } });
    expect(set().map((d) => d.args)).toMatchObject([{ link_id: 'mgr_1', name: 'db', machine_name: 'old' }]);
    expect(set()[0]?.args).not.toHaveProperty('listen');
  });
  it('not of what it had no room to sign that it has, which would turn the port off', async () => {
    const a = { ...locked.a, accessCut: true };
    const has = { ...link('m_b'), id: 'mgr_1', resource: 'svc_1', label: 'devbox/postgres' };
    await world({ ...locked, a, aList: { ...aList, links: [{ ...has, not_after: FAR }] } });
    expect(set()).toEqual([]);
    await world({ ...locked, a });
    expect(set()).toMatchObject([{ args: { link_id: 'mgr_1' } }]);
  });
  it('not where Lock ended what it had', async () => {
    const was = {
      ...link('m_b'),
      id: 'mgr_1',
      resource: 'svc_1',
      ended: true as const,
      not_after: NOW - 1,
      name: 'S',
    };
    await world({ ...locked, a: { ...locked.a, links: [was] }, sealed: { S: 'devbox/postgres' } });
    expect(set()).toEqual([]);
  });
  it('with Lock on where it is only, of no key that nobody here knows', async () => {
    const a = at('unlocked', { pinned: pinned() });
    const b = at('locked', { pinned: null, inStep: true, links: [], grants: [grant({ not_after: FAR })] });
    await world({
      list: { services: [POSTGRES] },
      aList,
      lock: {
        machines: new Map([
          ['m_a', a],
          ['m_b', b],
        ]),
      },
    });
    expect(set()).toEqual([]);
  });
  it('not of what another machine was given, nor of a service still without its name', async () => {
    const other = grant({ not_after: FAR, grantee: { kind: 'machine', ...key('m_c') } });
    const unnamed = grant({ id: 'mgr_2', resource: 'svc_2', not_after: FAR });
    const listed = [LAPTOP, machine('m_b', 'devbox', { key: K }), machine('m_c', 'old', { key: K })];
    await world({
      list: { machine_grants: [other, unnamed], services: [POSTGRES, service('svc_2', 'Service · vc_2')] },
      aList,
      listed,
    });
    expect(set()).toEqual([]);
  });
  it('of two, the second by the state that the first left', async () => {
    sent.mockResolvedValueOnce({ ok: true, rev: 'ra2' } as never);
    const two = [grant({ not_after: FAR }), grant({ id: 'mgr_2', resource: 'svc_2', not_after: FAR })];
    await world({ list: { machine_grants: two, services: [POSTGRES, service('svc_2', 'ssh')] }, aList });
    expect(set().map((d) => d.args)).toMatchObject([{ rev: 'ra' }, { rev: 'ra2' }]);
  });
  it('and not over and over where it refuses', async () => {
    sent.mockImplementation((): Promise<never> =>
      sent.mock.calls.length > 5
        ? new Promise(() => {})
        : Promise.resolve({ ok: false, error: { code: 'refused', message: '' } } as never),
    );
    const w = await world(both);
    await w.inventory.reload();
    for (let i = 0; i < 10; i++) await settle();
    expect(set()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(EVERY_MS);
    expect(set()).toHaveLength(2);
  });
});

describe('what a machine holds of another is renewed there', () => {
  const held = (over: Partial<HeldLink> = {}): HeldLink => ({
    ...link('m_b'),
    id: 'mgr_1',
    resource: 'svc_1',
    name: 'SIGNED',
    listen: { port: 15432, kind: 'tcp' },
    ...over,
  });
  const base = {
    b: { grants: [grant({ not_after: FAR })] },
    list: { services: [POSTGRES] },
    sealed: { SIGNED: 'devbox/postgres', LISTED: 'evil/ssh' },
  };
  it("with Lock on, by the port and the names of the machine's word and not the list's", async () => {
    await world({
      ...base,
      a: { grants: [], links: [held()] },
      aList: {
        access_rev: 'ra',
        links: [held({ name: 'LISTED', listen: { port: 22222, kind: 'http' } }) as LinkItem],
      },
    });
    expect(docs()).toMatchObject([
      {
        at: 'm_a',
        kind: 'link.set',
        args: {
          rev: 'ra',
          link_id: 'mgr_1',
          name: 'postgres',
          machine_name: 'devbox',
          listen: { port: 15432, kind: 'tcp' },
          not_after: FAR - END_MARGIN_MS,
        },
      },
    ]);
  });
  it.each<[string, Partial<World>]>([
    ['not of a machine removed here', { removed: new Set(['m_b']) }],
    ['not of one with another key', { a: { grants: [], links: [held({ host: key('m_b', 'old') })] } }],
    ['not one that Lock ended', { a: { grants: [], links: [held({ ended: true })] } }],
    ['not with 83 days left', { a: { grants: [], links: [held({ not_after: NOW + 83 * DAY })] } }],
  ])('%s', async (_, over) => {
    await world({ ...base, a: { grants: [], links: [held()] }, aList: { access_rev: 'ra' }, ...over });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(kinds()).not.toContain('m_a link.set');
  });
});

describe('what was taken away at the other end goes', () => {
  const links = [
    { ...link('m_b'), id: 'mgr_1', resource: 'svc_1', not_after: FAR, label: 'devbox/postgres' },
  ];
  const aList = { access_rev: 'ra', links };
  it.each<[string, Partial<ResourceListResponse>]>([
    ['once it is gone there', {}],
    ['while that waits for the machine', { machine_grants: [{ ...grant(), ending: true }] }],
  ])('%s', async (_, l) => {
    await world({ list: l, aList });
    expect(docs()).toMatchObject([{ at: 'm_a', kind: 'link.remove', args: { link_id: 'mgr_1' } }]);
  });
  it.each<[string, Partial<World>]>([
    ['not while it stands', { list: { machine_grants: [grant({ not_after: FAR })] } }],
    ['not where the other end has not said', { list: { access_rev: undefined } }],
    [
      'not by the list alone, with Lock on',
      { a: { links: links as HeldLink[] }, b: { grants: [grant({ not_after: FAR })] } },
    ],
    ['not where its word was cut short', { a: { links: links as HeldLink[] }, b: { accessCut: true } }],
  ])('%s', async (_, over) => {
    await world({ aList, ...over });
    expect(kinds()).toEqual([]);
  });
  it('not where the other end has it by now', async () => {
    let isRead = false;
    const w = await world({
      list: { machine_grants: [grant({ not_after: FAR })] },
      aList: { access_rev: 'ra' },
    });
    const read = w.api.resources.getMockImplementation();
    sent.mockClear();
    w.api.resources.mockImplementation(async (id) => {
      const r = { ...list(id, []), ...(await read?.(id)) };
      if (id === 'm_a') return { ...r, links };
      const isOld = !isRead;
      isRead = true;
      return isOld ? { ...r, machine_grants: [] } : r;
    });
    await w.inventory.reload();
    await vi.advanceTimersByTimeAsync(EVERY_MS);
    expect(isRead).toBe(true);
    expect(kinds()).toEqual([]);
  });
});

describe('a removed machine', () => {
  const gone = { ...link('m_a'), id: 'mgr_9', label: 'laptop/ssh' };
  const removed = new Set(['m_a']);
  it('is taken away though the control plane says nothing of it', async () => {
    await world({ b: { links: [link('m_a')] }, list: {}, removed });
    expect(kinds()).toEqual(['m_b link.remove']);
  });
  const away = {
    ...machine('m_a', 'laptop', { key: K }),
    status: 'revoked' as const,
    online: false,
  };
  const DEVBOX = machine('m_b', 'devbox', { key: K });
  it('is taken away from any browser of the owner, and not only from the one that removed it', async () => {
    await world({
      list: { machine_grants: [grant()], links: [{ ...gone, not_after: FAR }] },
      listed: [away, DEVBOX],
      trusted: false,
    });
    expect(kinds()).toEqual(['m_b link.revoke', 'm_b link.remove']);
  });
  it('and once the other browser has removed it, or it has left', async () => {
    const listed = [LAPTOP, DEVBOX];
    const w = await world({ list: { links: [{ ...gone, not_after: FAR }] }, listed });
    expect(sent).not.toHaveBeenCalled();
    listed[0] = away;
    await w.inventory.reload();
    await settle();
    expect(kinds()).toEqual(['m_b link.remove']);
  });
  it('and once it is listed as removed, where it was not listed at all', async () => {
    const listed = [DEVBOX];
    const w = await world({ list: { links: [{ ...gone, not_after: FAR }] }, listed });
    expect(sent).not.toHaveBeenCalled();
    listed.unshift(away);
    await w.inventory.reload();
    await settle();
    expect(kinds()).toEqual(['m_b link.remove']);
  });
  const signed = { grants: [], links: [{ ...link('m_a'), not_after: FAR }] };
  it('with Lock on, where the signed list dropped it', async () => {
    await world({
      b: signed,
      lock: { network: network({ members: ['m_b'], dropped: ['m_a'] }) },
      listed: [LAPTOP, DEVBOX],
    });
    expect(kinds()).toEqual(['m_b link.remove']);
  });
  it('and not where only the control plane has it as removed', async () => {
    await world({ b: signed, listed: [away, DEVBOX] });
    expect(sent).not.toHaveBeenCalled();
  });
  const cut = { ...signed, accessCut: true };
  const rest = {
    machine_grants: [grant({ id: 'mgr_7' })],
    links: [
      { ...link('m_a'), id: 'mgr_8', label: 'laptop/ssh' },
      { ...link('m_c'), id: 'mgr_6', label: 'old/ssh' },
    ],
  };
  it('with Lock on, also of what the machine had no room to sign', async () => {
    await world({ b: cut, list: rest, removed });
    expect(docs().map((d) => d.args)).toEqual([
      { grant_id: 'mgr_7' },
      { link_id: 'mgr_9' },
      { link_id: 'mgr_8' },
    ]);
  });
  it('but by the list alone where nothing was left out, or against what was signed, not', async () => {
    await world({ b: { ...signed, links: [] }, list: rest, removed });
    expect(sent).not.toHaveBeenCalled();
    const other = { ...link('m_c'), not_after: FAR };
    await world({ b: { ...cut, links: [other] }, list: { links: [gone] }, removed });
    expect(sent).not.toHaveBeenCalled();
  });
  it('is tried again where the machine was not told', async () => {
    sent.mockRejectedValueOnce(new Error('dropped'));
    await world({ list: { links: [gone, { ...gone, id: 'mgr_8' }] }, removed });
    expect(docs().map((d) => d.args)).toEqual([{ link_id: 'mgr_9' }, { link_id: 'mgr_8' }]);
    await vi.advanceTimersByTimeAsync(EVERY_MS);
    expect(docs().map((d) => d.args)).toEqual([
      { link_id: 'mgr_9' },
      { link_id: 'mgr_8' },
      { link_id: 'mgr_9' },
    ]);
  });
});
