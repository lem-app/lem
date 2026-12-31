// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runOperation } from '@/api/operations';
import type { HeldGrant, LinkItem, OperationDoc, ResourceListResponse } from '@/api/types';
import type { MachineView } from '@/lock/keeper';
import { fakeLock } from '@/test-lock';
import { at, network } from '@/test-lock-screens';
import { fakeWorkspace, list, machine } from '@/test-utils';
import { reachRows } from './access-view';
import { listsOf } from './access-ops';
import { AccessLoop, EVERY_MS } from './access-loop';
import { InventoryStore } from './inventory';

vi.mock('@/api/operations', async (real) => ({
  ...(await real<typeof import('@/api/operations')>()),
  runOperation: vi.fn(),
}));
const sent = vi.mocked(runOperation);
const DAY = 86_400_000;
const NOW = Date.UTC(2030, 0, 1);

const toAll = (id: string, resource: string): HeldGrant => ({
  id,
  resource,
  grantee: { kind: 'network' },
  not_after: NOW + 89 * DAY,
});

interface Own {
  grants: HeldGrant[];
  links: LinkItem[];
  services: { id: string; label: string }[];
  rev: number;
  // Lock is off at this one, whatever the others have.
  off?: true;
  // It has not taken the newest list.
  behind?: true;
  offline?: true;
}
const own = (over: Partial<Own> = {}): Own => ({ grants: [], links: [], services: [], rev: 1, ...over });

const stops: (() => void)[] = [];
const settle = async () => {
  for (let i = 0; i < 400; i++) await Promise.resolve();
};

/** Machines that keep what they are told, and sign it where Lock is on. devbox has a postgres open to all. */
async function world(isLocked: boolean, more: Record<string, Partial<Own>> = {}, members = ['m_a', 'm_b']) {
  const all = new Map<string, Own>([
    ['m_a', own(more.m_a)],
    [
      'm_b',
      own({
        services: [{ id: 'svc_1', label: 'postgres' }],
        grants: [toAll('mgr_1', 'svc_1')],
        ...more.m_b,
      }),
    ],
  ]);
  for (const [id, o] of Object.entries(more)) if (!all.has(id)) all.set(id, own(o));
  let listed: string[] | null = null;
  let signed = 0;
  let net = network({ members, may: [...all.keys()] });
  const lock = fakeLock(isLocked ? { kept: 'known', state: 'open' } : {});
  const says = (): Map<string, MachineView> =>
    new Map(
      [...all].map(([id, o]) => [
        id,
        o.off
          ? at('unlocked')
          : at('locked', {
              pinned: { keyVersion: 1, keyId: 'k' },
              inStep: o.behind !== true,
              grants: [...o.grants],
              links: [...o.links],
            }),
      ]),
    );
  const show = () => {
    if (isLocked) lock.show({ machines: says(), network: net });
  };
  lock.answer('taken', async () => show());
  show();
  sent.mockImplementation(async (_a, _s, _w, id, doc) => {
    await during(id, doc);
    const m = all.get(id);
    if (m === undefined || m.offline) throw new Error('offline');
    return obey(m, doc) as never;
  });
  let during: (id: string, doc: OperationDoc) => Promise<void> | void = () => {};
  const api = {
    machines: async () => ({
      machines: [...all]
        .filter(([id]) => listed === null || listed.includes(id))
        .map(([id, o]) => machine(id, `box-${id.slice(2)}`, { online: o.offline !== true, key: K })),
    }),
    resources: async (id: string): Promise<ResourceListResponse> => {
      const m = all.get(id);
      return {
        ...list(id, []),
        access_rev: `${id} ${m?.rev}`,
        machine_grants: [...(m?.grants ?? [])],
        links: [...(m?.links ?? [])],
        services: m?.services.map((s) => ({ ref: { kind: 'service', id: s.id }, label: s.label })) as never,
      };
    },
  };
  const inventory = new InventoryStore(api);
  const removed = new Set<string>();
  stops.push(
    new AccessLoop({
      lem: {
        api,
        signaling: {},
        workspace: fakeWorkspace(),
        lock,
        names: { link: async () => null },
      } as never,
      inventory,
      removed: () => removed,
      trusted: true,
    }).start(),
  );
  const settled = async () => {
    await inventory.reload();
    for (let i = 0; i < 40; i++) {
      await settle();
      await vi.advanceTimersByTimeAsync(250);
    }
  };
  await settled();
  const now = (id: string): Own => {
    const m = all.get(id);
    if (m === undefined) throw new Error(`no ${id}`);
    return m;
  };
  return {
    now,
    settled,
    /** What it can name: machine/service. */
    holds: (id: string) => now(id).links.map((l) => l.label),
    opensPort: (id: string) => {
      now(id).links = now(id).links.map((l) => ({ ...l, listen: { port: 15432, kind: 'tcp' } }));
    },
    /** The owner's passkey signs a list. */
    signs: (ids: string[], over: Parameters<typeof network>[0] = {}) => {
      net = network({ head: `list ${++signed}`, members: ids, may: [...all.keys()], ...over });
      show();
    },
    adds: (id: string, o: Partial<Own> = {}) => {
      all.set(id, own(o));
      show();
    },
    changes: (id: string, o: Partial<Own>) => {
      Object.assign(now(id), o);
      show();
    },
    lists: (ids: string[]) => {
      listed = ids;
    },
    meanwhile: (fn: typeof during) => {
      during = fn;
    },
    row: (id: string) => {
      const { machines } = inventory.getSnapshot();
      const known = {
        lock: lock.view,
        machines: machines.state === 'ok' ? machines.value : [],
        removed,
      };
      return reachRows(known, listsOf(inventory), id, true, Date.now()).map((r) => r.state);
    },
  };
}
const K = { alg: 'Ed25519', key_id: 'k' };

function obey(m: Own, doc: OperationDoc) {
  const was = `${m.rev}`;
  switch (doc.kind) {
    case 'link.set': {
      const { rev, link_id: id, host, resource, not_after, listen, machine_name, name } = doc.args;
      if (rev.split(' ')[1] !== was) return { ok: false, error: { code: 'changed', message: '' } };
      m.links = [
        ...m.links.filter((l) => l.id !== id),
        { id, host, resource, not_after, label: `${machine_name}/${name}`, ...(listen && { listen }) },
      ];
      return { ok: true };
    }
    case 'link.remove':
      m.links = m.links.filter((l) => l.id !== doc.args.link_id);
      m.rev++;
      return { ok: true };
    case 'link.renew':
      for (const g of m.grants) if (g.id === doc.args.grant_id) g.not_after = doc.args.not_after;
      return { ok: true };
    default:
      return { ok: false, error: { code: 'refused', message: '' } };
  }
}
const told = (id: string) => sent.mock.calls.filter(([, , , m]) => m === id).map(([, , , , doc]) => doc.kind);

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  sent.mockReset();
});
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.useRealTimers();
});

describe('a service open to all machines, with Lock on', () => {
  it('is told to a machine that joins later, once a passkey has said so, and without a key', async () => {
    const w = await world(true);
    expect(w.holds('m_a')).toEqual(['box-b/postgres']);
    w.adds('m_c');
    await w.settled();
    expect(told('m_c')).toEqual([]);
    w.signs(['m_a', 'm_b', 'm_c']);
    await w.settled();
    expect(w.holds('m_c')).toEqual(['box-b/postgres']);
    expect(w.now('m_c').links[0]?.host).toEqual({ machine: 'm_b' });
    expect(told('m_a')).toEqual(['link.set']);
  });

  it.each<[string, Partial<Own>]>([
    ['with Lock on', {}],
    ['with Lock off', { off: true }],
  ])('is not told to one that only a sign-in added, %s', async (_, o) => {
    const w = await world(true);
    w.adds('m_x', o);
    await w.settled();
    await vi.advanceTimersByTimeAsync(EVERY_MS);
    await w.settled();
    expect(told('m_x')).toEqual([]);
  });

  it('and nobody is told of what such a one opens to all', async () => {
    const services = [{ id: 'svc_x', label: 'postgres' }];
    const w = await world(true, { m_x: { off: true, services, grants: [toAll('mgr_x', 'svc_x')] } });
    expect(w.holds('m_a')).toEqual(['box-b/postgres']);
    expect(told('m_b')).toEqual([]);
  });

  it('goes from a machine that leaves, with its port, and reads as ending until it has', async () => {
    const w = await world(true);
    w.opensPort('m_a');
    w.changes('m_a', { offline: true });
    await w.settled();
    w.signs(['m_b']);
    expect(w.row('m_a')).toEqual(['ending']);
    expect(w.holds('m_a')).toHaveLength(1);
    w.changes('m_a', { offline: undefined });
    await w.settled();
    expect(w.holds('m_a')).toEqual([]);
  });

  it('goes from the others when the machine that has it leaves', async () => {
    const w = await world(true);
    w.signs(['m_a']);
    await w.settled();
    expect(w.holds('m_a')).toEqual([]);
  });

  it('and what one machine alone was given stays', async () => {
    const key = { machine: 'm_a', key_version: 1, ...K };
    const one = { ...toAll('mgr_2', 'svc_2'), grantee: { kind: 'machine' as const, ...key } };
    const held = { id: 'mgr_2', host: { ...key, machine: 'm_b' }, resource: 'svc_2' };
    const w = await world(true, {
      m_a: { links: [{ ...held, not_after: one.not_after, label: 'box-b/ssh' }] },
      m_b: { grants: [one], services: [{ id: 'svc_2', label: 'ssh' }] },
    });
    w.signs(['m_b']);
    await w.settled();
    expect(told('m_a')).toEqual([]);
    expect(w.holds('m_a')).toEqual(['box-b/ssh']);
  });

  it('is there again for one that comes back, as often as it does, and without its port', async () => {
    const w = await world(true);
    for (let i = 0; i < 3; i++) {
      w.opensPort('m_a');
      w.signs(['m_b']);
      await w.settled();
      expect(w.holds('m_a')).toEqual([]);
      w.signs(['m_a', 'm_b']);
      await w.settled();
      expect(w.holds('m_a')).toEqual(['box-b/postgres']);
      expect(w.now('m_a').links[0]).not.toHaveProperty('listen');
    }
  });

  it('is there for one that comes back under a new key once a passkey has said so', async () => {
    const w = await world(true);
    w.changes('m_a', { links: [] });
    w.signs(['m_b'], { rekeyed: ['m_a'] });
    await w.settled();
    expect(w.holds('m_a')).toEqual([]);
    w.signs(['m_a', 'm_b']);
    await w.settled();
    expect(w.holds('m_a')).toEqual(['box-b/postgres']);
  });

  it('stays while the other machine is listed under the key it had', async () => {
    const w = await world(true);
    w.signs(['m_a'], { rekeyed: ['m_b'] });
    await w.settled();
    expect(w.holds('m_a')).toEqual(['box-b/postgres']);
  });

  it.each(['m_a', 'm_b'])('waits for the newest list at %s, and comes with it', async (id) => {
    const w = await world(true, { [id]: { behind: true } });
    expect(w.holds('m_a')).toEqual([]);
    w.changes(id, { behind: undefined });
    await w.settled();
    expect(w.holds('m_a')).toEqual(['box-b/postgres']);
  });

  it('stays where there is no list, as after a new epoch, and goes with one that names nobody', async () => {
    const w = await world(true);
    w.signs([], { head: undefined, were: ['m_a', 'm_b'] });
    await w.settled();
    expect(w.holds('m_a')).toEqual(['box-b/postgres']);
    w.signs([]);
    await w.settled();
    expect(w.holds('m_a')).toEqual([]);
  });

  it('stays while the one that connects has Lock off and the other has not the newest list', async () => {
    const w = await world(true, { m_a: { off: true } });
    expect(w.holds('m_a')).toEqual(['box-b/postgres']);
    w.changes('m_b', { behind: true });
    w.signs(['m_b']);
    await w.settled();
    expect(w.holds('m_a')).toHaveLength(1);
    w.changes('m_b', { behind: undefined });
    w.signs(['m_b'], { waiting: [] });
    await vi.advanceTimersByTimeAsync(EVERY_MS);
    await w.settled();
    expect(w.holds('m_a')).toEqual([]);
  });

  it('ends as the last list has it, whatever a machine was being told meanwhile', async () => {
    const w = await world(true, {}, ['m_b']);
    w.meanwhile((id, doc) => {
      if (id !== 'm_a' || doc.kind !== 'link.set') return;
      w.meanwhile(() => {});
      w.signs(['m_b']);
    });
    w.signs(['m_a', 'm_b']);
    await w.settled();
    expect(told('m_a')).toEqual(['link.set', 'link.remove']);
    expect(w.holds('m_a')).toEqual([]);
  });

  it('is there where a machine left and came back while it was being told', async () => {
    const w = await world(true);
    w.meanwhile((id, doc) => {
      if (id !== 'm_a' || doc.kind !== 'link.remove') return;
      w.meanwhile(() => {});
      w.signs(['m_a', 'm_b']);
    });
    w.signs(['m_b']);
    await w.settled();
    expect(told('m_a')).toEqual(['link.set', 'link.remove', 'link.set']);
    expect(w.holds('m_a')).toEqual(['box-b/postgres']);
  });

  it('is not renewed by a machine that has yet to hear who left, and is once it has', async () => {
    const soon = { ...toAll('mgr_1', 'svc_1'), not_after: NOW + 80 * DAY };
    const w = await world(true, { m_b: { grants: [soon], behind: true } });
    expect(told('m_b')).toEqual([]);
    w.changes('m_b', { behind: undefined });
    w.signs(['m_b']);
    await w.settled();
    expect(told('m_b')).toEqual(['link.renew']);
  });
});

describe('a service open to all machines, with Lock off', () => {
  it("is every machine's of the account, and goes when one of the two leaves that", async () => {
    const w = await world(false);
    expect(w.holds('m_a')).toEqual(['box-b/postgres']);
    w.adds('m_c');
    await w.settled();
    expect(w.holds('m_c')).toEqual(['box-b/postgres']);
    w.lists(['m_a', 'm_c']);
    await w.settled();
    expect([w.holds('m_a'), w.holds('m_c')]).toEqual([[], []]);
  });
});
