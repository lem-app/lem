// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpApi, ProblemError } from '@/api/client';
import { Actions, MachineSecrets, TURN_MS, type HeldSecret } from '@/api/operations';
import type { ResourceListResponse, TerminalItem } from '@/api/types';
import { InventoryStore } from '@/lib/inventory';
import { sessionTitle } from '@/lib/session-text';
import { LockStop } from '@/lock/stop';
import type { MachineChannels } from '@/runtime/machine-channel';
import { SessionsStore } from '@/runtime/sessions';
import { aMachine } from '@/runtime/test-sessions';
import { FakeIdb } from '@/test-idb';
import { FakeMachine } from '@/test-machine';
import { nameKey, nameKeyBytes, sealName, type Account } from './names';
import { AccountStore } from './names-store';
import {
  ASK_AGAIN_MAX_MS,
  ASK_AGAIN_MS,
  ASKS_A_MINUTE,
  isPlaceholder,
  Names,
  READ_AGAIN_MS,
  type NamesDeps,
} from './open-names';

const ACCOUNT: Account = { cpOrigin: 'https://app.lem.test', id: 'u_1' };
const A = 'trm_01JDX5Q0Z8K3M4N5P6R7S8A1B2';
const B = 'trm_01JDX5Q0Z8K3M4N5P6R7S8C3D4';
const HIDDEN_A = 'Terminal · a1b2';

const terminal = (id: string, label: string): TerminalItem => ({
  ref: { kind: 'terminal', id },
  label,
  created_at: 1,
  updated_at: 1,
  state: 'running',
  attached: 0,
});
const list = (machine_id: string, resources: TerminalItem[]): ResourceListResponse => ({
  machine_id,
  state_id: 'AAAAAAAAAAAAAAAAAAAAAA',
  seq: 1,
  resources,
  unknown: [],
});

async function sealed(m: FakeMachine, id: string, name: string): Promise<string> {
  const ref = { machineId: m.b.machineId, keyVersion: m.b.keyVersion, epoch: m.b.epoch };
  const key = await nameKey(await nameKeyBytes(ACCOUNT, { ...ref, km: (await m.held()).key }), 'encrypt');
  return sealName(key, ACCOUNT, ref, 'terminal', id, name);
}

async function report(m: FakeMachine, names: Record<string, string | null>, seq = 1) {
  const items = await Promise.all(
    Object.entries(names).map(async ([id, name]) => ({
      ...terminal(id, 'Terminal'),
      ...(name === null ? {} : { name: await sealed(m, id, name) }),
    })),
  );
  return { ...list(m.b.machineId, items), seq };
}

const labels = (r: ResourceListResponse) => r.resources.map((x) => x.label);
const settled = () => new Promise((r) => setTimeout(r, 20));

describe('the names a machine sealed', () => {
  let id: string;
  let made = 0;
  let m: FakeMachine;
  let now: number;
  let may: boolean;
  let ask: ReturnType<typeof vi.fn<(id: string) => Promise<HeldSecret>>>;
  let secrets: MachineSecrets;
  let actions: Actions;
  let store: AccountStore;
  beforeEach(async () => {
    vi.stubGlobal('indexedDB', new FakeIdb().asFactory());
    // Its own in every test: an asking that one leaves under way keeps its key a moment later.
    id = `m_${++made}`;
    m = await FakeMachine.make(id);
    now = 1_000_000;
    may = true;
    ask = vi.fn(() => m.held());
    secrets = new MachineSecrets();
    actions = new Actions();
    store = new AccountStore(ACCOUNT);
  });
  const page = (over: Partial<NamesDeps> = {}) => {
    const names = new Names({
      account: ACCOUNT,
      store,
      secrets,
      ask,
      mayAsk: () => may,
      idle: () => actions.idle(),
      alone: (_, run) => run(),
      now: () => now,
      ...over,
    });
    const told: string[] = [];
    names.subscribe((x) => told.push(x));
    return { names, told };
  };

  it('are shown once the machine gave its secret, and until then as what they are', async () => {
    const { names, told } = page();
    const r = await report(m, { [A]: 'build', [B]: 'logs' });
    const first = await names.open(r);
    expect(labels(first)).toEqual([HIDDEN_A, 'Terminal · c3d4']);
    expect(first.resources.every(isPlaceholder)).toBe(true);
    await vi.waitFor(() => expect(told).toEqual([id]));
    const next = await names.open(r);
    expect(labels(next)).toEqual(['build', 'logs']);
    expect(next.resources.some(isPlaceholder)).toBe(false);
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('are "Terminal" for each terminal of an engine that seals none', async () => {
    const r = list(id, [terminal(A, 'Terminal'), terminal(B, 'Terminal')]);
    expect(labels(await page().names.open(r))).toEqual(['Terminal', 'Terminal']);
    expect(ask).not.toHaveBeenCalled();
  });

  it('are never the labels of a machine that is known to seal them, on the next page too', async () => {
    const { names } = page();
    secrets.keep(id, await m.held());
    const bare = list(id, [terminal(A, 'made up'), terminal(B, 'Terminal')]);
    // Every engine gives its secret to an operation, one that seals no names too.
    expect(await names.open(bare)).toBe(bare);
    await names.open(await report(m, { [A]: 'build' }));
    const hidden = [HIDDEN_A, 'Terminal · c3d4'];
    expect(labels(await names.open(bare))).toEqual(hidden);
    expect(labels(await page().names.open(bare))).toEqual(hidden);
  });

  it('left out by the engine: a placeholder, for which nobody is asked', async () => {
    secrets.keep(id, await m.held());
    const { names } = page();
    expect(labels(await names.open(await report(m, { [A]: null, [B]: 'logs' })))).toEqual([HIDDEN_A, 'logs']);
    await settled();
    expect(ask).not.toHaveBeenCalled();
  });

  it('open with the secret an operation asked for, and on the next page with none', async () => {
    secrets.keep(id, await m.held());
    const r = await report(m, { [A]: 'build' });
    expect(labels(await page().names.open(r))).toEqual(['build']);
    secrets = new MachineSecrets();
    expect(labels(await page().names.open(r))).toEqual(['build']);
    expect(ask).not.toHaveBeenCalled();
  });

  it('one shown as another terminal’s, or made up, does not open, and the machine is asked once for it', async () => {
    secrets.keep(id, await m.held());
    const { names, told } = page();
    const r = await report(m, { [A]: 'build', [B]: 'logs' });
    const swapped = {
      ...r,
      resources: r.resources.map((x, i) => ({ ...x, name: r.resources[1 - i]?.name })),
    };
    const forged = swapped as ResourceListResponse;
    expect(labels(await names.open(forged))).toEqual([HIDDEN_A, 'Terminal · c3d4']);
    await vi.waitFor(() => expect(told).toHaveLength(1));
    now += 10 * ASK_AGAIN_MS;
    await names.open(forged);
    await settled();
    expect(ask).toHaveBeenCalledTimes(1);
    await names.open({ ...forged, seq: 2 });
    await settled();
    expect(ask).toHaveBeenCalledTimes(1);
    const other = await FakeMachine.make(id);
    await names.open({ ...(await report(other, { [A]: 'made up' })), seq: 3 });
    await vi.waitFor(() => expect(told).toHaveLength(2));
    expect(ask).toHaveBeenCalledTimes(2);
    expect(ask).toHaveBeenCalledTimes(2);
  });

  describe('once the machine has another secret', () => {
    it('the new names open, and the ones from before no longer do', async () => {
      const old = await report(m, { [A]: 'before' });
      secrets.keep(id, await m.held());
      const { names, told } = page();
      expect(labels(await names.open(old))).toEqual(['before']);
      m = m.renewed();
      const r = await report(m, { [A]: 'after' }, 2);
      expect(labels(await names.open(r))).toEqual([HIDDEN_A]);
      await vi.waitFor(() => expect(told).toHaveLength(1));
      expect(labels(await names.open(r))).toEqual(['after']);
      expect(labels(await names.open(old)), 'an old name played back').toEqual([HIDDEN_A]);
      expect(labels(await page().names.open(old)), 'and on the next page').toEqual([HIDDEN_A]);
    });

    it('the key before the names sealed under it: the list is read once more, and only once', async () => {
      const old = await report(m, { [A]: 'build' });
      m = m.renewed();
      const { names, told } = page();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        await names.open(old);
        await vi.waitFor(() => expect(told).toHaveLength(1));
        expect(labels(await names.open(old))).toEqual([HIDDEN_A]);
        await vi.advanceTimersByTimeAsync(READ_AGAIN_MS);
        expect(told).toHaveLength(2);
        for (let i = 0; i < 3; i++) {
          await names.open(old);
          await vi.advanceTimersByTimeAsync(10 * READ_AGAIN_MS);
        }
        expect(told, 'names that never open').toHaveLength(2);
      } finally {
        vi.useRealTimers();
      }
      expect(labels(await names.open(await report(m, { [A]: 'build' }, 1)))).toEqual(['build']);
      expect(ask).toHaveBeenCalledTimes(1);
    });

    it('told so: the old key is gone at once, from this browser too', async () => {
      const old = await report(m, { [A]: 'before' });
      secrets.keep(id, await m.held());
      const { names } = page();
      expect(labels(await names.open(old))).toEqual(['before']);
      expect(await store.nameKey(id)).not.toBeNull();
      secrets.drop(id);
      names.drop(id);
      await settled();
      expect(await store.nameKey(id)).toBeNull();
      may = false;
      expect(labels(await names.open(old))).toEqual([HIDDEN_A]);
    });

    it('told so while the old key is read from this browser: it opens nothing', async () => {
      const old = await report(m, { [A]: 'before' });
      secrets.keep(id, await m.held());
      await page().names.open(old);
      secrets.drop(id);
      const kept = await store.nameKey(id);
      let give: () => void = () => {};
      vi.spyOn(store, 'nameKey').mockImplementationOnce(() => new Promise((r) => (give = () => r(kept))));
      may = false;
      const { names } = page();
      const opening = names.open(old);
      await settled();
      names.drop(id);
      give();
      expect(labels(await opening)).toEqual([HIDDEN_A]);
      expect(labels(await names.open(old))).toEqual([HIDDEN_A]);
    });

    it('told so during both askings: neither answer is kept, for operations either', async () => {
      const { names, told } = page();
      const was = await m.held();
      ask.mockImplementation(async () => {
        names.drop(id);
        return was;
      });
      await names.open(await report(m, { [A]: 'before' }));
      await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(2));
      await settled();
      expect(secrets.get(id)).toBeNull();
      expect(await store.nameKey(id)).toBeNull();
      expect(told).toEqual([]);
    });

    it('told so while it is asked: the answer for the old one is not kept, and it is asked again', async () => {
      const was = m;
      let give: (s: HeldSecret) => void = () => {};
      ask.mockImplementationOnce(() => new Promise((r) => (give = r)));
      const { names, told } = page();
      const old = await report(was, { [A]: 'before' });
      await names.open(old);
      await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
      m = m.renewed();
      names.drop(id);
      give(await was.held());
      await vi.waitFor(() => expect(told).toHaveLength(1));
      expect(ask).toHaveBeenCalledTimes(2);
      expect((await store.nameKey(id))?.epoch).toBe(m.b.epoch);
      expect(labels(await names.open(old))).toEqual([HIDDEN_A]);
    });
  });

  it('are what a session goes by, or a placeholder is, and never the label the control plane gave', async () => {
    secrets.keep(id, await m.held());
    const r = await report(m, { [A]: 'build', [B]: null });
    const given = { ...r, resources: r.resources.map((x) => ({ ...x, label: 'made up' })) };
    const answers = async (url: RequestInfo | URL) =>
      Response.json(
        String(url).endsWith('/machines?removed_by=1&held=1&keys=1&outdated=1')
          ? { machines: [aMachine('a', { machine_id: id })] }
          : String(url).endsWith(`/machines/${id}/resources?names=1&terminals=1&machines=1`)
            ? given
            : null,
      );
    const api = new HttpApi(answers).forUser('u_1', () => {});
    api.names = page().names;
    const inventory = new InventoryStore(api);
    const row = { title: '', folder: '', state: 'idle', since: 1 } as const;
    const ask: MachineChannels['ask'] = (_, __, to) => {
      to.is('open');
      to.said({ s: 'list', sessions: [A, B].map((x) => ({ ...row, terminal: x })), more: false } as never);
      return () => {};
    };
    const sessions = new SessionsStore({ ask }, inventory);
    await inventory.reload();
    await vi.waitFor(() => expect(sessions.getSnapshot().sessions).toHaveLength(2));
    expect(sessions.getSnapshot().sessions.map(sessionTitle).sort()).toEqual(['Terminal · c3d4', 'build']);
    sessions.close();
  });

  it('while this browser is locked nobody is asked, and once it is not the list is read again', async () => {
    may = false;
    const { names, told } = page();
    const r = await report(m, { [A]: 'build' });
    expect(labels(await names.open(r))).toEqual([HIDDEN_A]);
    names.retry();
    await settled();
    expect(ask).not.toHaveBeenCalled();
    expect(told).toEqual([]);
    may = true;
    names.retry();
    expect(told).toEqual([id]);
    await names.open(r);
    await vi.waitFor(() => expect(told).toHaveLength(2));
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('one machine opens while the others stay locked: only its list is read again, and only it is asked', async () => {
    const other = await FakeMachine.make(`m_${++made}`);
    const open = new Set<string>();
    const { names, told } = page({ mayAsk: (x) => open.has(x) });
    const r = await report(m, { [A]: 'build' });
    const shut = await report(other, { [B]: 'logs' });
    await names.open(r);
    await names.open(shut);
    open.add(id);
    names.retry();
    expect(told).toEqual([id]);
    await names.open(r);
    await names.open(shut);
    await vi.waitFor(() => expect(told).toEqual([id, id]));
    expect(ask.mock.calls).toEqual([[id]]);
    expect(labels(await names.open(r))).toEqual(['build']);
    open.add(other.b.machineId);
    names.retry();
    expect(told).toEqual([id, id, other.b.machineId]);
  });

  it('a machine that gives nothing is left alone for a while, unless it was the lock that ended', async () => {
    ask.mockRejectedValueOnce(new Error('no answer'));
    const { names, told } = page();
    const r = await report(m, { [A]: 'build' });
    await names.open(r);
    await settled();
    await names.open(r);
    await settled();
    expect(ask).toHaveBeenCalledTimes(1);
    now += ASK_AGAIN_MS;
    ask.mockImplementationOnce(async () => {
      may = false;
      throw new LockStop('unlock');
    });
    await names.open(r);
    await settled();
    expect(ask).toHaveBeenCalledTimes(2);
    may = true;
    names.retry();
    expect(told).toEqual([id]);
    await names.open(r);
    await vi.waitFor(() => expect(told).toEqual([id, id]));
    expect(labels(await names.open(r))).toEqual(['build']);
  });

  describe('what it costs of the allowance', () => {
    const several = async (n: number) => {
      const ms = await Promise.all(Array.from({ length: n }, () => FakeMachine.make(`m_${++made}`)));
      const by = new Map(ms.map((x) => [x.b.machineId, x]));
      ask.mockImplementation((x) => (by.get(x) as FakeMachine).held());
      return Promise.all(ms.map((x) => report(x, { [A]: 'build', [B]: 'logs' })));
    };
    const load = async (names: Names, lists: ResourceListResponse[]) =>
      (await Promise.all(lists.map((r) => names.open(r)))).flatMap(labels);

    it('one request for each machine on a first load, and none on any load after it', async () => {
      const lists = await several(8);
      const first = page();
      await load(first.names, lists);
      await load(first.names, lists);
      await vi.waitFor(() => expect(first.told).toHaveLength(8));
      expect(ask).toHaveBeenCalledTimes(8);
      ask.mockClear();
      const newer = lists.map((r) => ({ ...r, seq: 2 }));
      for (const { names } of [first, page(), page()]) {
        const shown = await load(names, newer);
        expect(shown).toEqual(lists.flatMap(() => ['build', 'logs']));
      }
      await settled();
      expect(ask).not.toHaveBeenCalled();
    });

    it('a third of it in a minute at most, however many machines there are', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
      try {
        const lists = await several(ASKS_A_MINUTE + 3);
        const { names, told } = page({ now: undefined });
        await load(names, lists);
        await vi.advanceTimersByTimeAsync(59_000);
        expect(ask).toHaveBeenCalledTimes(ASKS_A_MINUTE);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(ask).toHaveBeenCalledTimes(ASKS_A_MINUTE + 3);
        await vi.waitFor(() => expect(told).toHaveLength(ASKS_A_MINUTE + 3));
      } finally {
        vi.useRealTimers();
      }
    });

    it('nothing while something a person asked for is under way, nor after it if that brought the secret', async () => {
      const [mine, others] = (await several(2)) as [ResourceListResponse, ResourceListResponse];
      const over = [actions.begin(), actions.begin()];
      const { names, told } = page();
      await load(names, [mine, others]);
      over[0]?.();
      await settled();
      expect(ask).not.toHaveBeenCalled();
      secrets.keep(mine.machine_id, await ask(mine.machine_id));
      ask.mockClear();
      over[1]?.();
      await vi.waitFor(() => expect(told.sort()).toEqual([mine.machine_id, others.machine_id].sort()));
      expect(ask.mock.calls).toEqual([[others.machine_id]]);
      expect(await load(names, [mine])).toEqual(['build', 'logs']);
    });

    it('nothing once this browser is locked, though it began to wait before', async () => {
      const over = actions.begin();
      const { names, told } = page();
      const r = await report(m, { [A]: 'build' });
      await names.open(r);
      may = false;
      over();
      await settled();
      expect(ask).not.toHaveBeenCalled();
      may = true;
      names.retry();
      expect(told).toEqual([id]);
    });

    it('one request for all the tabs that are opened at once', async () => {
      let last: Promise<void> = Promise.resolve();
      const alone: NamesDeps['alone'] = (_, run) => (last = last.then(run));
      const tabs = [page({ alone }), page({ alone }), page({ alone })];
      const r = await report(m, { [A]: 'build' });
      await Promise.all(tabs.map(({ names }) => names.open(r)));
      await vi.waitFor(() => expect(tabs.map((t) => t.told)).toEqual([[id], [id], [id]]));
      expect(ask).toHaveBeenCalledTimes(1);
      for (const { names } of tabs) expect(labels(await names.open(r))).toEqual(['build']);
    });

    it('nothing for a machine that is offline, until it is back', async () => {
      const { names, told } = page();
      const r = await report(m, { [A]: 'build' });
      names.machines([{ machine_id: id, online: false }]);
      await names.open(r);
      await settled();
      expect(ask).not.toHaveBeenCalled();
      names.machines([{ machine_id: id, online: true }]);
      await names.open(r);
      await vi.waitFor(() => expect(told).toEqual([id]));
    });

    it('less and less for a machine that stays silent, however often its list is read', async () => {
      ask.mockImplementation(() => Promise.reject(new Error('no answer')));
      const { names } = page();
      const r = await report(m, { [A]: 'build' });
      const asked: number[] = [];
      const from = now;
      for (; now < from + 30 * 60_000; now += 5_000) {
        const n = ask.mock.calls.length;
        await names.open(r);
        await new Promise((done) => setTimeout(done, 0));
        if (ask.mock.calls.length > n) asked.push((now - from) / 1000);
      }
      expect(asked.slice(0, 5)).toEqual([0, 15, 45, 105, 225]);
      expect(ask.mock.calls.length).toBeLessThan(5 + (30 * 60_000) / ASK_AGAIN_MAX_MS);
    });
  });

  it("refused for the user's allowance: asked again by itself, for no other failure", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const refused = new ProblemError({ type: 'about:blank', title: '', status: 429, code: 'rate_limited' });
      ask.mockRejectedValueOnce(refused).mockRejectedValueOnce(new Error('no answer'));
      const { names, told } = page();
      const r = await report(m, { [A]: 'build' });
      await names.open(r);
      await vi.advanceTimersByTimeAsync(TURN_MS - 1);
      expect(told).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(told).toEqual([id]);
      await names.open(r);
      await vi.advanceTimersByTimeAsync(10 * ASK_AGAIN_MS);
      expect(ask).toHaveBeenCalledTimes(2);
      expect(told).toEqual([id]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a sign-in that ended keeps no key, and gives none', async () => {
    secrets.keep(id, await m.held());
    store.end();
    await page().names.open(await report(m, { [A]: 'build' }));
    expect(await new AccountStore(ACCOUNT).nameKey(id)).toBeNull();
  });
});
