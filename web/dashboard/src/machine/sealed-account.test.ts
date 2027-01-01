// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeBase64Url, encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { HttpApi, ProblemError } from '@/api/client';
import type {
  LinkClaim,
  MachineSummary,
  SealedPutRequest,
  SealedResponse,
  WorkspaceState,
} from '@/api/types';
import { FakeIdb } from '@/test-idb';
import { FakeMachine, must } from '@/test-machine';
import { unlock, wrapRefs, type Account } from './names';
import { AccountStore } from './names-store';
import { SEALED_FROM, SealedAccount } from './sealed-account';

const ACCOUNT: Account = { cpOrigin: 'https://app.lem.test', id: 'u_1' };
const M1 = 'm_01JDX5Q0Z8K3M4N5P6R7S8A1B2';
const M2 = 'm_01JDX5Q0Z8K3M4N5P6R7S8C3D4';
const HIDDEN = 'Machine · a1b2';
const READ_AGE = 16_000;

const layout = (name: string): WorkspaceState => ({
  v: 2,
  workspaces: [{ id: 'ws_00001', name }],
  panes: [],
  cells: [{ workspace: 0, weight: 10000 }],
});

// The control plane, with all that it was ever sent.
class Host {
  aliases = new Map<string, string>();
  readable = { revision: 3, state: layout('Taxes') };
  sealed: Omit<SealedResponse, 'user_id'> = {};
  heard: string[] = [];
  down = false;
  before: (() => Promise<void>) | null = null;

  private json = (status: number, body: object) => new Response(JSON.stringify(body), { status });

  private put(req: SealedPutRequest): Response {
    const { names, workspace, wraps } = req;
    const now = this.sealed;
    const generation = (w?: string) => (w === undefined ? 0 : new DataView(bytes(w)).getUint32(0));
    const next = names !== undefined && wraps !== now.wraps && generation(wraps) > generation(now.wraps);
    const ok =
      (names === undefined || names.revision === (now.names?.revision ?? 0)) &&
      (workspace === undefined || workspace.revision === (now.workspace?.revision ?? 0)) &&
      (names === undefined || generation(wraps) >= generation(now.wraps)) &&
      (!next || now.workspace === undefined || workspace !== undefined);
    if (!ok)
      return this.json(409, {
        type: 'about:blank',
        title: 'Changed',
        status: 409,
        code: 'conflict',
        user_id: 'u_1',
        ...now,
      });
    const out: Record<string, number> = {};
    if (names !== undefined) {
      this.sealed = { ...this.sealed, wraps, names: { ...names, revision: names.revision + 1 } };
      out.names_revision = names.revision + 1;
    }
    if (workspace !== undefined) {
      this.sealed = { ...this.sealed, workspace: { ...workspace, revision: workspace.revision + 1 } };
      out.workspace_revision = workspace.revision + 1;
    }
    return this.json(200, out);
  }

  fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const method = init?.method ?? 'GET';
    if (typeof init?.body === 'string') this.heard.push(`${method} ${url} ${init.body}`);
    if (this.down) throw new Error('offline');
    if (url === '/v1/sealed' && method === 'GET') return this.json(200, { user_id: 'u_1', ...this.sealed });
    if (url === '/v1/sealed') {
      const first = this.before;
      this.before = null;
      await first?.();
      return this.put(JSON.parse(init?.body as string) as SealedPutRequest);
    }
    if (url === '/v1/workspace' && method === 'GET')
      return this.json(200, { user_id: 'u_1', ...this.readable });
    if (url === '/v1/workspace') {
      const { state } = JSON.parse(init?.body as string) as { state: WorkspaceState };
      this.readable = { revision: this.readable.revision + 1, state };
      return this.json(200, { revision: this.readable.revision });
    }
    const id = /^\/v1\/machines\/(.+)\/rename$/.exec(url)?.[1];
    if (id !== undefined) {
      this.aliases.set(id, (JSON.parse(init?.body as string) as { alias: string }).alias);
      return new Response(null, { status: 204 });
    }
    if (url.startsWith('/v1/machines?')) return this.json(200, { machines: this.list() });
    throw new Error(`unexpected ${method} ${url}`);
  };

  offline = new Set<string>();
  list = (): MachineSummary[] =>
    [...this.aliases].map(([machine_id, alias]) => ({
      machine_id,
      alias,
      status: 'active',
      online: !this.offline.has(machine_id),
      key_version: 1,
    }));
}

const bytes = (b64: string): ArrayBuffer => new Uint8Array(decodeBase64Url(b64)).buffer;

interface LockWord {
  open: boolean;
  may: (id: string) => boolean;
  nothing: (id: string) => boolean;
  vouched: (id: string) => boolean;
  known: boolean;
  said: boolean;
  // Unless it is given, another each time that the machine's secret is: Lock going on or off renews that.
  now?: () => Uint8Array | null;
}
const NO_LOCK: LockWord = {
  open: false,
  may: () => true,
  nothing: () => false,
  vouched: () => true,
  known: false,
  said: false,
};

describe('the names and the layout that the control plane is given sealed', () => {
  let host: Host;
  let machines: Map<string, FakeMachine>;
  let now: number;

  beforeEach(async () => {
    vi.stubGlobal('indexedDB', new FakeIdb());
    host = new Host();
    host.aliases.set(M1, 'attic');
    machines = new Map([[M1, await FakeMachine.make(M1)]]);
    now = 1_000_000;
  });

  // One page: the account as it reads it, through the client that the rest of the page uses.
  const page = ({
    asked = true,
    lock = NO_LOCK,
    keep = (): boolean => true,
    late = async (): Promise<void> => {},
  } = {}) => {
    const had = new Map<string, Awaited<ReturnType<FakeMachine['held']>>>();
    const asks: string[] = [];
    const api = new HttpApi(host.fetch).forUser('u_1', () => {});
    const store = new AccountStore(ACCOUNT, keep);
    const sealed = new SealedAccount({
      account: ACCOUNT,
      asked,
      store,
      api,
      had: (id) => had.get(id) ?? null,
      secret: async (id) => {
        asks.push(id);
        const m = machines.get(id);
        if (m === undefined || host.offline.has(id)) throw new Error('no answer');
        const s = await m.held();
        had.set(id, s);
        await late();
        return s;
      },
      room: async () => {},
      mayOpen: (id) => lock.may(id),
      mayHold: (id) => lock.may(id) && lock.vouched(id),
      holdsNothing: (id) => lock.nothing(id),
      lockOpen: () => lock.open,
      lockKnown: () => lock.known,
      lockNow: lock.now ?? (() => (lock.known ? Uint8Array.of(must(machines.get(M1)).b.epoch) : null)),
      locked: async () => lock.said,
      now: () => now,
    });
    api.account = sealed;
    const names = async () => {
      now += READ_AGE;
      await api.machines();
      await settle(sealed);
      now += READ_AGE;
      return (await api.machines()).machines.map((m) => m.alias);
    };
    return { api, sealed, names, asks, had, store };
  };
  // What it asks for by itself is over.
  const settle = (s: SealedAccount) =>
    vi.waitFor(() => expect((s as unknown as { reaching: boolean }).reaching).toBe(false));
  // Another browser, or this one after a sign-out.
  const fresh = () => vi.stubGlobal('indexedDB', new FakeIdb());
  const last = () => must(host.heard.at(-1));
  const sealedText = () => JSON.stringify(host.sealed);

  it('off, everything is as ever and nothing is asked', async () => {
    const p = page({ asked: false });
    expect(await p.names()).toEqual(['attic']);
    await p.api.renameMachine(M1, 'cellar');
    expect(await p.sealed.workspace()).toEqual({ user_id: 'u_1', ...host.readable });
    await p.sealed.putWorkspace('u_1', 3, layout('Rent'));
    expect(p.asks).toEqual([]);
    expect(host.sealed).toEqual({});
    expect(host.aliases.get(M1)).toBe('cellar');
    expect(last()).toBe(
      `PUT /v1/workspace ${JSON.stringify({ user_id: 'u_1', revision: 3, state: layout('Rent') })}`,
    );
  });

  it('seals what was readable, and from there on sends nothing that can be read', async () => {
    const p = page();
    expect(await p.names()).toEqual(['attic']);
    const from = host.heard.length;
    await p.api.renameMachine(M1, 'moonbase');
    const { revision } = await p.sealed.workspace();
    expect(await p.sealed.putWorkspace('u_1', revision, layout('Divorce'))).toEqual({
      kind: 'stored',
      revision: revision + 1,
    });
    host.aliases.set(M2, 'machine');
    machines.set(M2, await FakeMachine.make(M2));
    const claimed = await p.sealed.claim('moonbase', async (alias): Promise<LinkClaim> => {
      host.heard.push(alias);
      return { machine_id: M2, key_version: 1, alias };
    });
    expect(claimed.alias).toBe('moonbase 2');
    expect(await p.names()).toEqual(['moonbase', 'moonbase 2']);
    expect(host.heard.slice(from).join('\n')).not.toMatch(
      /moonbase|Divorce|attic|Taxes|\/rename|\/v1\/workspace/,
    );
    expect(host.heard.length).toBeGreaterThan(from + 2);
    expect(host.aliases.get(M1)).toBe('attic');
    expect(host.readable).toEqual({ revision: 3, state: layout('Taxes') });
  });

  it('a second browser, and this one after a sign-out, open it through any one machine', async () => {
    const p = page();
    await p.names();
    host.aliases.set(M2, 'shed');
    machines.set(M2, await FakeMachine.make(M2));
    expect(await p.names()).toEqual(['attic', 'shed']);
    await p.api.renameMachine(M1, 'moonbase');
    host.aliases.set(M1, 'what the host says');
    for (const off of [M1, M2]) {
      fresh();
      host.offline = new Set([off]);
      const q = page();
      expect(await q.names(), `without ${off}`).toEqual(['moonbase', 'shed']);
      expect((await q.sealed.workspace()).state).toEqual(layout('Taxes'));
    }
  });

  it('a browser that no machine answers shows placeholders, writes nothing and opens it later', async () => {
    await page().names();
    fresh();
    host.offline = new Set([M1]);
    host.aliases.set(M1, 'what the host says');
    const q = page();
    expect(await q.names()).toEqual([HIDDEN]);
    const heard = host.heard.length;
    await expect(q.sealed.workspace()).rejects.toThrow('Nothing was changed');
    await expect(q.sealed.putWorkspace('u_1', 3, layout('Rent'))).rejects.toThrow('Nothing was changed');
    await expect(q.api.renameMachine(M1, 'cellar')).rejects.toThrow('Nothing was changed');
    expect(host.heard).toHaveLength(heard);
    let told = 0;
    q.sealed.subscribe(() => told++);
    host.offline.clear();
    expect(await q.names()).toEqual(['attic']);
    expect(told).toBe(1);
  });

  it('keeps the key, so the names show with every machine off', async () => {
    await page().names();
    host.offline = new Set([M1]);
    host.aliases.set(M1, 'what the host says');
    const again = page();
    expect(await again.names()).toEqual(['attic']);
    expect(again.asks).toEqual([]);
  });

  it('two browsers that begin at once end with one key', async () => {
    const p = page();
    const theirs = new FakeIdb();
    host.before = async () => {
      const ours = globalThis.indexedDB;
      vi.stubGlobal('indexedDB', theirs);
      await page().names();
      vi.stubGlobal('indexedDB', ours);
    };
    expect(await p.names()).toEqual(['attic']);
    await p.api.renameMachine(M1, 'moonbase');
    vi.stubGlobal('indexedDB', theirs);
    expect(await page().names()).toEqual(['moonbase']);
  });

  it('a change made elsewhere meanwhile is kept beside this one', async () => {
    host.aliases.set(M2, 'shed');
    machines.set(M2, await FakeMachine.make(M2));
    const [p, q] = [page(), page()];
    await p.names();
    await q.names();
    host.before = () => q.api.renameMachine(M2, 'barn');
    await p.api.renameMachine(M1, 'moonbase');
    expect(await p.names()).toEqual(['moonbase', 'barn']);
    await expect(p.api.renameMachine(M1, 'Barn')).rejects.toBeInstanceOf(ProblemError);
  });

  describe('a layout', () => {
    it('is never written over by one that was made without reading it', async () => {
      const p = page();
      host.offline = new Set([M1]);
      const readable = await p.sealed.workspace();
      expect(readable.revision).toBe(3);
      host.offline.clear();
      await p.names();
      expect(await p.sealed.putWorkspace('u_1', readable.revision, layout('Rent'))).toEqual({
        kind: 'conflict',
        userId: 'u_1',
        revision: SEALED_FROM + 1,
        state: layout('Taxes'),
      });
    });

    it('goes out before the page is gone once it was made ready', async () => {
      const p = page();
      await p.names();
      const { revision } = await p.sealed.workspace();
      p.sealed.prepare(layout('Rent'));
      p.sealed.prepare(layout('Divorce'));
      await vi.waitFor(() => {
        const { ahead, tail } = p.sealed as unknown as { ahead: { text: string } | null; tail: unknown };
        expect([ahead?.text, tail]).toEqual([JSON.stringify(layout('Divorce')), null]);
      });
      const heard = host.heard.length;
      const put = p.sealed.putWorkspace('u_1', revision, layout('Divorce'));
      expect(host.heard).toHaveLength(heard + 1);
      await put;
      expect((await p.sealed.workspace()).state).toEqual(layout('Divorce'));
    });

    it('changed in another browser is a conflict that shows it', async () => {
      const p = page();
      await p.names();
      const { revision } = await p.sealed.workspace();
      const q = page();
      await q.names();
      await q.sealed.putWorkspace('u_1', revision, layout('Rent'));
      expect(await p.sealed.putWorkspace('u_1', revision, layout('Divorce'))).toMatchObject({
        kind: 'conflict',
        revision: revision + 1,
        state: layout('Rent'),
      });
    });
  });

  describe('a control plane that cheats', () => {
    it('is not written to readable again by saying that nothing is sealed', async () => {
      const p = page();
      await p.names();
      host.sealed = {};
      for (const q of [p, page({ asked: false })]) {
        const heard = host.heard.length;
        now += READ_AGE;
        await expect(q.api.renameMachine(M1, 'moonbase')).rejects.toThrow('Nothing was changed');
        await expect(q.sealed.putWorkspace('u_1', 3, layout('Rent'))).rejects.toThrow('Nothing was changed');
        await q.names();
        expect(host.heard).toHaveLength(heard);
      }
    });

    it('shows no older document than one seen here, in this page or the next', async () => {
      const p = page();
      await p.names();
      const old = host.sealed;
      await p.api.renameMachine(M1, 'moonbase');
      const { revision } = await p.sealed.workspace();
      await p.sealed.putWorkspace('u_1', revision, layout('Rent'));
      const good = host.sealed;
      host.sealed = { ...good, names: { revision: 9, sealed: must(old.names).sealed } };
      expect(await p.names()).toEqual(['moonbase']);
      expect(await page().names()).toEqual([HIDDEN]);
      host.sealed = { ...good, workspace: { revision: 9, sealed: must(old.workspace).sealed } };
      await expect(page().sealed.workspace()).rejects.toThrow('Nothing was changed');
      host.sealed = good;
      expect(await page().names()).toEqual(['moonbase']);
    });

    it('puts no layout of its own in place of the sealed one by leaving that out', async () => {
      const p = page();
      await p.names();
      const { wraps, names } = host.sealed;
      host.sealed = { wraps, names };
      host.readable = { revision: 99, state: layout('Of the host') };
      await expect(page().sealed.workspace()).rejects.toThrow('Nothing was changed');
      const q = page();
      await q.names();
      q.sealed.revoked(M2);
      await settle(q.sealed);
      await expect(q.sealed.workspace()).rejects.toThrow('Nothing was changed');
      expect(host.sealed).toEqual({ wraps, names });
    });

    it('nor what it calls them by a later set that nothing opens', async () => {
      await page().names();
      const later = new Uint8Array(22);
      later[3] = 7;
      host.sealed = { ...host.sealed, wraps: encodeBase64Url(later) };
      host.aliases.set(M1, 'what the host says');
      const was = sealedText();
      expect(await page().names()).toEqual([HIDDEN]);
      expect(sealedText()).toBe(was);
    });

    it('is told nothing readable by a page without the key that saw something sealed', async () => {
      await page().names();
      const all = host.sealed;
      const early = page();
      await early.sealed.drop();
      const forgot = page();
      await forgot.names();
      await forgot.sealed.drop();
      fresh();
      host.offline = new Set([M1]);
      const never = page();
      await never.names();
      for (const q of [forgot, never]) {
        host.sealed = {};
        const heard = host.heard.length;
        now += READ_AGE;
        await expect(q.api.renameMachine(M1, 'moonbase')).rejects.toThrow('Nothing was changed');
        await expect(q.sealed.putWorkspace('u_1', 3, layout('Rent'))).rejects.toThrow('Nothing was changed');
        expect(host.heard).toHaveLength(heard);
      }
      host.sealed = all;
      expect(await early.names()).toEqual([HIDDEN]);
    });

    it('cannot give one machine another’s name, nor the layout for the names', async () => {
      host.aliases.set(M2, 'shed');
      machines.set(M2, await FakeMachine.make(M2));
      const p = page();
      await p.names();
      host.aliases = new Map([
        [M1, 'shed'],
        [M2, 'attic'],
      ]);
      expect(await p.names()).toEqual(['attic', 'shed']);
      host.sealed = {
        ...host.sealed,
        names: { ...must(host.sealed.names), sealed: must(host.sealed.workspace).sealed },
      };
      expect(await page().names()).toEqual([HIDDEN, 'Machine · c3d4']);
    });

    it('cannot put another account’s documents in place of these', async () => {
      await page().names();
      host.sealed = { ...host.sealed };
      const p = page();
      const real = host.fetch;
      const api = new HttpApi(async (url, init) => {
        const r = await real(url, init);
        if (url !== '/v1/sealed') return r;
        return new Response(JSON.stringify({ ...((await r.json()) as object), user_id: 'u_2' }));
      }).forUser('u_1', () => {});
      const q = new SealedAccount({
        ...(p.sealed as unknown as { d: ConstructorParameters<typeof SealedAccount>[0] }).d,
        api,
      });
      expect((await q.machines(host.list())).map((m) => m.alias)).toEqual([HIDDEN]);
    });
  });

  describe('under Lock', () => {
    const open = (over: Partial<LockWord> = {}): LockWord => ({
      ...NO_LOCK,
      open: true,
      known: true,
      ...over,
    });
    const refs = () => wrapRefs(decodeBase64Url(must(host.sealed.wraps)));
    const generation = () => new DataView(bytes(must(host.sealed.wraps))).getUint32(0);

    it('a machine that is not locked is never given the key', async () => {
      host.aliases.set(M2, 'shed');
      machines.set(M2, await FakeMachine.make(M2));
      const p = page({ lock: open({ may: (id) => id === M1 }) });
      expect(await p.names()).toEqual(['attic', 'shed']);
      expect(refs().map((r) => r.machineId)).toEqual([M1]);
      expect(p.asks).toEqual([M1]);
    });

    it('a locked browser asks no machine, and still reads and writes with the key it kept', async () => {
      await page({ lock: open() }).names();
      const p = page({ lock: open({ open: false, may: () => false }) });
      expect(await p.names()).toEqual(['attic']);
      await p.api.renameMachine(M1, 'moonbase');
      expect(await p.names()).toEqual(['moonbase']);
      fresh();
      const q = page({ lock: open({ open: false, may: () => false }) });
      expect(await q.names()).toEqual([HIDDEN]);
      expect([...p.asks, ...q.asks]).toEqual([]);
    });

    it('a new secret of a machine takes a new key, which who had the old one cannot open', async () => {
      const shutOut = new FakeIdb();
      vi.stubGlobal('indexedDB', shutOut);
      await page().names();
      fresh();
      const p = page({ lock: open({ now: () => Uint8Array.of(1) }) });
      await p.names();
      machines.set(M1, must(machines.get(M1)).renewed());
      p.had.set(M1, await must(machines.get(M1)).held());
      await p.names();
      expect(generation()).toBe(2);
      expect(refs()).toEqual([{ machineId: M1, keyVersion: 1, epoch: 2 }]);
      await p.api.renameMachine(M1, 'moonbase');
      expect((await p.sealed.workspace()).state).toEqual(layout('Taxes'));
      vi.stubGlobal('indexedDB', shutOut);
      expect(await page({ lock: open({ may: () => false }) }).names()).toEqual([HIDDEN]);
      expect(generation()).toBe(2);
    });

    it('a machine where Lock is off loses its wrap, with the key', async () => {
      host.aliases.set(M2, 'shed');
      machines.set(M2, await FakeMachine.make(M2));
      await page().names();
      expect(refs()).toHaveLength(2);
      const lock = open({ may: (id) => id === M1, nothing: (id) => id === M2 });
      expect(await page({ lock }).names()).toEqual(['attic', 'shed']);
      expect(generation()).toBe(2);
      expect(refs().map((r) => r.machineId)).toEqual([M1]);
    });
  });

  describe('a machine that nobody vouched for on a locked account, which says that it is locked', () => {
    const theirs = async () => {
      host.aliases.set(M2, 'shed');
      machines.set(M2, await FakeMachine.make(M2));
    };
    const lock = (vouched: string[]): LockWord => ({
      ...NO_LOCK,
      open: true,
      known: true,
      vouched: (id) => vouched.includes(id),
    });
    const wrapped = () => wrapRefs(decodeBase64Url(must(host.sealed.wraps))).map((r) => r.machineId);

    it('gets no wrap, alone or beside another', async () => {
      await theirs();
      host.offline = new Set([M1]);
      await page({ lock: lock([M1]) }).names();
      expect(host.sealed).toEqual({});
      host.offline.clear();
      const p = page({ lock: lock([M1]) });
      expect(await p.names()).toEqual(['attic', 'shed']);
      await p.api.renameMachine(M2, 'barn');
      expect(await p.names()).toEqual(['attic', 'barn']);
      expect(wrapped()).toEqual([M1]);
    });

    it('nor from a browser that knows no lock, where a machine says there is one', async () => {
      await theirs();
      await page({ lock: { ...NO_LOCK, said: true } }).names();
      expect(host.sealed).toEqual({});
    });

    it('loses the wrap it had once Lock is on, with the key', async () => {
      await theirs();
      await page().names();
      expect(wrapped()).toEqual([M1, M2]);
      machines.set(M1, must(machines.get(M1)).renewed());
      await page({ lock: lock([M1]) }).names();
      await page({ lock: lock([M1]) }).names();
      expect(wrapped()).toEqual([M1]);
      expect(new DataView(bytes(must(host.sealed.wraps))).getUint32(0)).toBe(2);
    });

    it('loses the wrap it was given while Lock was off, by this browser or another', async () => {
      for (const elsewhere of [false, true]) {
        host = new Host();
        host.aliases.set(M1, 'attic');
        fresh();
        await page({ lock: lock([M1]) }).names();
        await theirs();
        const ours = globalThis.indexedDB;
        const renew = () => machines.set(M1, must(machines.get(M1)).renewed());
        if (elsewhere) fresh();
        else renew();
        await page().names();
        expect(wrapped()).toEqual([M1, M2]);
        vi.stubGlobal('indexedDB', ours);
        renew();
        const p = page({ lock: lock([M1]) });
        await p.names();
        await p.api.renameMachine(M1, 'moonbase');
        expect(wrapped()).toEqual([M1]);
      }
    });

    it('nor with a wrap that another browser gave it under the same lock, before a vouched one opens that set', async () => {
      await theirs();
      const same = (vouched: string[]) => ({ ...lock(vouched), now: () => Uint8Array.of(1) });
      await page({ lock: same([M1]) }).names();
      const first = globalThis.indexedDB;
      fresh();
      await page({ lock: same([M1, M2]) }).names();
      expect(wrapped()).toEqual([M1, M2]);
      vi.stubGlobal('indexedDB', first);
      host.offline = new Set([M1]);
      const p = page({ lock: same([M1]) });
      await p.names();
      await expect(p.api.renameMachine(M1, 'moonbase')).rejects.toThrow('Nothing was changed');
      host.offline.clear();
      await p.names();
      await p.api.renameMachine(M1, 'moonbase');
      expect(await p.names()).toEqual(['moonbase', 'shed']);
      expect(wrapped()).toEqual([M1, M2]);
    });

    it('nor the next key, where the one there is has to go', async () => {
      await theirs();
      await page().names();
      fresh();
      const was = sealedText();
      const p = page({ lock: { ...lock([]), may: (id) => id === M2, nothing: (id) => id === M1 } });
      expect(await p.names()).toEqual(['attic', 'shed']);
      expect(sealedText()).toBe(was);
    });

    it('reads nothing written under a set from an earlier lock that the control plane shows again', async () => {
      await theirs();
      const only = must(host.aliases.get(M2));
      host.aliases.delete(M2);
      const renew = () => machines.set(M1, must(machines.get(M1)).renewed());
      await page({ lock: lock([M1]) }).names();
      const closed = globalThis.indexedDB;
      const early = host.sealed;
      fresh();
      await page({ lock: lock([M1]) }).names();
      const kept = [closed, globalThis.indexedDB];
      host.aliases.set(M2, only);
      renew();
      await page().names();
      expect(wrapped()).toEqual([M1, M2]);
      renew();
      const { put } = host as unknown as { put: (r: SealedPutRequest) => Response };
      let stored = 0;
      Object.assign(host, {
        put: (r: SealedPutRequest) => {
          stored++;
          return put.call(host, { ...r, names: { revision: -1, sealed: '' } });
        },
      });
      for (const idb of kept) {
        vi.stubGlobal('indexedDB', idb);
        host.sealed = { ...host.sealed, wraps: must(early.wraps) };
        for (const holds of [false, true]) {
          const p = page({ lock: lock([M1]) });
          if (holds) p.had.set(M1, await must(machines.get(M1)).held());
          else host.offline = new Set([M1]);
          expect(await p.names()).toEqual(['attic', 'shed']);
          const { revision } = await p.sealed.workspace();
          const before = stored;
          await expect(p.api.renameMachine(M1, 'moonbase')).rejects.toThrow('Nothing was changed');
          await expect(p.sealed.putWorkspace('u_1', revision, layout('Rent'))).rejects.toThrow(
            'Nothing was changed',
          );
          expect(stored).toBe(before);
          host.offline.clear();
        }
      }
    });

    describe('and the control plane, which holds an answer back until Lock is on in the page that asked', () => {
      const turnedOn = (word: LockWord, had: Map<string, unknown>) => {
        for (const [id, m] of machines) machines.set(id, m.renewed());
        had.clear();
        Object.assign(word, lock([M1, M2]));
      };
      const gate = () => {
        let open = () => {};
        const opened = new Promise<void>((r) => (open = r));
        const at = { held: false, open: () => open(), wait: async () => ((at.held = true), await opened) };
        return at;
      };
      const before = async (id: string) => {
        const { b, held } = must(machines.get(id));
        const s = await held.call(must(machines.get(id)));
        const by = { machineId: id, keyVersion: b.keyVersion, epoch: b.epoch, km: s.key };
        return async () =>
          (await unlock(ACCOUNT, by, decodeBase64Url(must(host.sealed.wraps)), null)) !== null;
      };

      it.each([
        ['the set', 'GET', 2],
        ['the secret', '', 0],
        ['that it took the first set', 'PUT', 1],
      ])('gets nothing written that the secret from before opens: %s', async (_, method, nth) => {
        const slow = gate();
        if (method !== 'PUT') await page().names();
        fresh();
        const { fetch } = host;
        let n = 0;
        host.fetch = async (url, init) => {
          const r = await fetch(url, init);
          if (url === '/v1/sealed' && (init?.method ?? 'GET') === method && ++n === nth) await slow.wait();
          return r;
        };
        const opensNow = await before(M1);
        const word = { ...NO_LOCK };
        const p = page({
          lock: word,
          late: async () => (method === '' && !slow.held ? slow.wait() : undefined),
        });
        await p.api.machines();
        await vi.waitFor(() => expect(slow.held).toBe(true));
        expect(host.sealed.wraps === undefined || (await opensNow())).toBe(true);
        turnedOn(word, p.had);
        slow.open();
        await settle(p.sealed);
        await p.names();
        await p.api.renameMachine(M1, 'moonbase');
        expect(await p.names()).toEqual(['moonbase']);
        expect(await opensNow()).toBe(false);
      });

      it('nor a wrap for that secret, where another tab has the next key', async () => {
        await theirs();
        const slow = gate();
        const opensNow = await before(M2);
        const word = { ...NO_LOCK };
        host.offline = new Set([M1]);
        const p = page({ lock: word, late: async () => (slow.held ? undefined : slow.wait()) });
        await p.api.machines();
        await vi.waitFor(() => expect(slow.held).toBe(true));
        turnedOn(word, p.had);
        host.offline = new Set([M2]);
        await page({ lock: lock([M1, M2]) }).names();
        expect(wrapped()).toEqual([M1]);
        slow.open();
        host.offline.clear();
        await settle(p.sealed);
        await p.names();
        expect(wrapped()).toEqual([M1, M2]);
        expect(await opensNow()).toBe(false);
      });
    });

    it('is said to be verified first where its name cannot be changed before that', async () => {
      await theirs();
      await page({ lock: lock([M1]) }).names();
      fresh();
      host.offline = new Set([M1]);
      const p = page({ lock: { ...lock([M1]), may: (id) => id === M2 } });
      await p.names();
      await expect(p.api.renameMachine(M2, 'barn')).rejects.toThrow(/^Verify this machine first\.$/);
      await expect(p.api.renameMachine(M1, 'moonbase')).rejects.toThrow('Nothing was changed');
    });

    it('gets nothing by a lock that no machine which was vouched for has confirmed yet', async () => {
      await page({ lock: lock([M1]) }).names();
      const was = sealedText();
      let now: Uint8Array | null = null;
      const p = page({ lock: { ...lock([M1]), now: () => now } });
      expect(await p.names()).toEqual(['attic']);
      let told = 0;
      p.sealed.subscribe(() => told++);
      await expect(p.api.renameMachine(M1, 'moonbase')).rejects.toThrow('Nothing was changed');
      expect(sealedText()).toBe(was);
      now = Uint8Array.of(must(machines.get(M1)).b.epoch);
      await p.sealed.reach();
      expect(told).toBe(1);
      await p.api.renameMachine(M1, 'moonbase');
      expect(await p.names()).toEqual(['moonbase']);
    });

    it('nor, once it was removed, by the control plane refusing the next key', async () => {
      await theirs();
      const p = page({ lock: lock([M1, M2]) });
      await p.names();
      host.before = async () => {
        host.sealed = { ...host.sealed, names: { ...must(host.sealed.names), revision: 9 } };
      };
      p.sealed.revoked(M2);
      await settle(p.sealed);
      expect(wrapped()).toEqual([M1, M2]);
      await expect(p.api.renameMachine(M1, 'moonbase')).rejects.toThrow('Nothing was changed');
      await p.names();
      expect(wrapped()).toEqual([M1]);
      await p.api.renameMachine(M1, 'moonbase');
      expect(await p.names()).toEqual(['moonbase', 'shed']);
      expect(wrapped()).toEqual([M1]);
    });

    it('and a key read through it is not written under where the lock is not known for a while', async () => {
      await theirs();
      host.offline = new Set([M1]);
      await page().names();
      fresh();
      await page({ lock: lock([]) }).names();
      const q = page({ lock: { ...NO_LOCK, may: () => false } });
      await expect(q.api.renameMachine(M1, 'moonbase')).rejects.toThrow('Nothing was changed');
      const r = page();
      await r.names();
      await r.api.renameMachine(M1, 'moonbase');
      expect((await r.names())[0]).toBe('moonbase');
    });

    // Whoever is signed in can store a set of their own, wrapped for their machine alone.
    const plant = async () => {
      const real = host.sealed;
      const mine = globalThis.indexedDB;
      fresh();
      host.sealed = {};
      const kept = machines;
      machines = new Map([[M2, must(kept.get(M2))]]);
      host.offline = new Set([M1]);
      const they = page();
      await they.names();
      machines.set(M2, must(machines.get(M2)).renewed());
      they.had.clear();
      they.sealed.revoked(M1);
      await settle(they.sealed);
      host.offline.clear();
      machines = new Map([...kept, ...machines]);
      expect(wrapped()).toEqual([M2]);
      vi.stubGlobal('indexedDB', mine);
      return real;
    };

    it('takes no vouched key’s place with a set of its own', async () => {
      await theirs();
      const p = page({ lock: lock([M1]) });
      await p.names();
      await p.api.renameMachine(M1, 'moonbase');
      await plant();
      expect(await p.names()).toEqual(['moonbase', 'shed']);
      expect(wrapped()).toEqual([M1]);
    });

    it('is read through by a new browser, which writes nothing before it met one that was vouched for', async () => {
      await theirs();
      await plant();
      fresh();
      const q = page({ lock: lock([]) });
      const heard = host.heard.length;
      expect(await q.names()).toEqual(['attic', 'shed']);
      const { revision } = await q.sealed.workspace();
      await expect(q.api.renameMachine(M1, 'moonbase')).rejects.toThrow('Verify this machine first');
      await expect(q.sealed.putWorkspace('u_1', revision, layout('Divorce'))).rejects.toThrow(
        'Nothing was changed',
      );
      expect(host.heard).toHaveLength(heard);
      const r = page({ lock: lock([M1]) });
      await r.names();
      expect(wrapped()).toEqual([M1]);
      await r.api.renameMachine(M1, 'moonbase');
      expect(await r.names()).toEqual(['moonbase', 'shed']);
    });

    it('and a new browser writes once a vouched machine opens the same key', async () => {
      await page({ lock: lock([M1]) }).names();
      fresh();
      const q = page({ lock: lock([]) });
      expect(await q.names()).toEqual(['attic']);
      await expect(q.api.renameMachine(M1, 'moonbase')).rejects.toThrow('Verify this machine first');
      const before = must(host.sealed.wraps);
      const r = page({ lock: lock([M1]) });
      await r.names();
      await r.api.renameMachine(M1, 'moonbase');
      expect(host.sealed.wraps).toBe(before);
    });
  });

  it('without Lock a new secret only gets a new wrap', async () => {
    const p = page();
    await p.names();
    machines.set(M1, must(machines.get(M1)).renewed());
    p.had.set(M1, await must(machines.get(M1)).held());
    await p.names();
    expect(wrapRefs(decodeBase64Url(must(host.sealed.wraps)))).toEqual([
      { machineId: M1, keyVersion: 1, epoch: 2 },
    ]);
    fresh();
    expect(await page().names()).toEqual(['attic']);
  });

  it('a removed machine takes the key with it', async () => {
    host.aliases.set(M2, 'shed');
    machines.set(M2, await FakeMachine.make(M2));
    const p = page();
    await p.names();
    const before = must(host.sealed.wraps);
    host.aliases.delete(M2);
    await p.names();
    p.sealed.revoked(M2);
    await settle(p.sealed);
    expect(must(host.sealed.wraps).slice(0, 27)).not.toBe(before.slice(0, 27));
    expect(await p.names()).toEqual(['attic']);
  });

  it('nor does it stay where the page is gone before another machine answers', async () => {
    const p = page();
    await p.names();
    const before = must(host.sealed.wraps);
    host.offline = new Set([M1]);
    p.had.clear();
    p.sealed.revoked(M2);
    await settle(p.sealed);
    host.offline.clear();
    await page().names();
    const after = must(host.sealed.wraps);
    expect(after).not.toBe(before);
    await page().names();
    expect(must(host.sealed.wraps)).toBe(after);
  });

  it('starts over where no machine opens it any more, and not while one might', async () => {
    host.aliases.set(M2, 'shed');
    machines.set(M2, await FakeMachine.make(M2));
    await page().names();
    fresh();
    const was = sealedText();
    machines.set(M1, must(machines.get(M1)).renewed());
    host.offline = new Set([M2]);
    expect(await page().names()).toEqual([HIDDEN, 'Machine · c3d4']);
    expect(sealedText()).toBe(was);
    machines.set(M2, must(machines.get(M2)).renewed());
    host.offline.clear();
    expect(await page().names()).toEqual(['attic', 'shed']);
    expect(sealedText()).not.toBe(was);
  });

  it('a browser that is not trusted keeps no key, and forgets the one it had', async () => {
    const p = page();
    await p.names();
    expect(await p.sealed.drop()).toBe(true);
    host.offline = new Set([M1]);
    expect(await p.names()).toEqual([HIDDEN]);
    host.offline.clear();
    const q = page({ keep: () => false });
    expect(await q.names()).toEqual(['attic']);
    expect(await q.store.load()).toBeNull();
  });

  it('a share keeps the sealed name of the owner’s machine, and is left alone on someone else’s', async () => {
    const p = page();
    await p.names();
    await p.api.renameMachine(M1, 'moonbase');
    const share = { machine_id: M1, machine_alias: 'attic' } as Parameters<SealedAccount['share']>[0];
    expect(p.sealed.share({ ...share, owner_id: 'u_1' }).machine_alias).toBe('moonbase');
    expect(p.sealed.share({ ...share, owner_id: 'u_2' }).machine_alias).toBe('attic');
  });

  it('the wraps it is given back broken open nothing', async () => {
    await page().names();
    fresh();
    host.sealed = { ...host.sealed, wraps: encodeBase64Url(new Uint8Array(30)) };
    expect(await page().names()).toEqual([HIDDEN]);
  });
});
