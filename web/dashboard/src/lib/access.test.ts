// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runOperation } from '@/api/operations';
import type { HeldGrant, HeldLink, MachineGrantee, ResourceListResponse } from '@/api/types';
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
            ['m_a', at('locked', { pinned: pinned() })],
            ['m_b', at('locked', { pinned: pinned(), inStep: true, grants: [], links: [], ...w.b })],
          ]),
          ...w.lock,
        }
      : {},
  );
  let online = w.online ?? true;
  const api = {
    machines: async () => ({
      machines: w.listed ?? [machine('m_a', 'laptop'), machine('m_b', 'devbox', { online })],
    }),
    resources: vi.fn(async (id: string): Promise<ResourceListResponse> => ({
      ...list(id, []),
      ...(id === 'm_b' && { access_rev: 'r1', ...w.list }),
    })),
  };
  const inventory = new InventoryStore(api);
  const removed = w.removed ?? new Set<string>();
  const loop = new AccessLoop({
    lem: { api, signaling: {}, workspace: fakeWorkspace(), lock } as never,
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
    expect(kinds()).not.toContain('m_b link.renew');
  });
  it('dropped by the newest list', async () => {
    await world({ b, lock: { network: network({ members: ['m_b'], dropped: ['m_a'] }) } });
    expect(sent).not.toHaveBeenCalled();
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
