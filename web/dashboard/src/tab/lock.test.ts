// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

// The control plane here knows i and the code, answers me as it likes, and may bring a landing of its
// own. What it must not get is a tab that connects to a machine of its choosing.

import { generateKeyPairSync } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MachineSummary, TabMeResponse } from '@/api/types';
import { MAX_LIFE } from '@/lock/state';
import type { LockStop } from '@/lock/stop';
import { writeHandover, type ConnectionLock, type Handover } from '@/lock/tab';
import type { FrameHost } from '@/runtime/frame-host';
import { delegated, pinOnly } from '@/test-handover';
import {
  FakeAuthenticator,
  FakeControlPlane,
  LockedMachine,
  lockPage,
  memoryStorage,
  MemoryLockStore,
} from '@/test-lock';
import { originCore } from '@lem/runtime/lem-label.js';
import { decodeBase64Url, encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { withHandover } from '@/lib/own-tab';
import { readAddress, type Landing } from './address';
import type { TabConfig } from './config';
import { FakeLocks, FakeTabCp } from './fake-cp';
import { startOpen, type LandLock } from './open';
import type { Locks } from './session';
import { FAILED_TEXT, TabShell } from './shell';
import { MemoryTabStore } from './store';

const CP = 'https://app.lem.test';
const W = 'CCCCCCCCCCCCCCCCCCCCCA';
const ME: TabMeResponse = {
  user_id: 'u_01JDX5Q0Z8K3M4N5P6R7S8T9U1',
  owner_id: 'u_01JDX5Q0Z8K3M4N5P6R7S8T9U1',
  machine_id: 'm_01JDX5Q0Z8K3M4N5P6R7S8T9MC',
  resource: 'app_01JDX5Q0Z8K3M4N5P6R7S8T9A1',
  kind: 'app',
  upstream: { port: 8080, family: 'v4' },
  account_name: 'Account',
  copy: 'off',
};
const machineKey = () =>
  decodeBase64Url(generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x ?? '');
const RIGHT = machineKey();
const WRONG = machineKey();

const named = (key: Uint8Array) => ({ key_version: 1, pub: encodeBase64Url(key) }) as never;

async function world() {
  const ids = { cpOrigin: CP, userId: ME.user_id, machineId: ME.machine_id, resourceId: ME.resource };
  const core = await originCore(ids);
  const origin = `https://t${core}.u.lem.test`;
  const cfg: TabConfig = {
    cpOrigin: CP,
    suffix: 'u.lem.test',
    port: '',
    build: '0123456789ab',
    origin,
    core,
    label: `t${core}`,
  };
  const cp = new FakeTabCp(origin);
  cp.meBody = ME;
  return { cfg, cp, store: new MemoryTabStore(), locks: new FakeLocks() as unknown as Locks };
}
type World = Awaited<ReturnType<typeof world>>;

async function start(w: World, lock: { r: string | null } | null = { r: null }, path: string | null = null) {
  const at = { cpOrigin: CP, label: w.cfg.label, path, w: lock === null ? null : W, now: Date.now() };
  const url = await startOpen(w.store, lock === null ? at : { ...at, lock });
  const f = Object.fromEntries(new URLSearchParams(new URL(url).hash.slice(1)));
  return { url, i: f.i ?? '', b: f.b ?? '', k: f.k ?? '', n: f.n ?? '' };
}

const good = (k: string, over: Partial<Handover> = {}): Handover => ({
  ...pinOnly({
    cpOrigin: CP,
    accountId: ME.user_id,
    machineId: ME.machine_id,
    machineKey: RIGHT,
    keyVersion: 1,
    resource: ME.resource,
    tabKey: decodeBase64Url(k),
  }),
  ...over,
});
const coded = (h: Handover) => encodeBase64Url(writeHandover(h));

function shellOf(w: World, landing: Landing) {
  const go = vi.fn();
  const host = {
    mount: vi.fn(),
    post: vi.fn(),
    unmount: vi.fn(),
    blank: vi.fn(),
    reload: vi.fn(),
    el: {},
  };
  const shell = new TabShell({
    ...w,
    api: w.cp,
    landing,
    storage: null,
    go,
    clear: vi.fn(async () => true),
    frameHost: () => host as unknown as FrameHost,
    tabStorage: null,
    hist: { replaceState: vi.fn() },
    loc: { hash: '' },
  });
  return { shell, go };
}

async function landing(w: World, o: { i: string; b: string }, lock?: LandLock) {
  const c = w.cp.mint(o.b);
  const s = shellOf(w, { kind: 'land', i: o.i, c, ...(lock === undefined ? {} : { lock }) });
  w.cp.calls.length = 0;
  await s.shell.run();
  return { ...s, c };
}

const lockOf = (s: TabShell) => (s.conn as unknown as { d: { lock?: ConnectionLock } } | null)?.d.lock;

async function handed(w: World, over: Partial<Handover> = {}) {
  const o = await start(w);
  const s = await landing(w, o, { n: o.n, d: coded(good(o.k, over)) });
  expect(s.shell.screen.s).toBe('live');
  return s;
}

beforeEach(() => {
  vi.stubGlobal('document', {
    cookie: '',
    visibilityState: 'visible',
    title: '',
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: () => null,
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('the name the dashboard gives', () => {
  const arrives = async (w: World, name?: string) => {
    const o = await start(w, null);
    const c = w.cp.mint(o.b);
    const s = shellOf(w, { kind: 'land', i: o.i, c, ...(name === undefined ? {} : { name }) });
    await s.shell.run();
    expect(s.shell.screen.s).toBe('live');
    return s.shell.me?.resource_label;
  };

  it('stands in for what the control plane calls it, on a reload too, until the tab is signed out', async () => {
    const w = await world();
    w.cp.meBody = { ...ME, resource_label: 'App' };
    expect(await arrives(w)).toBe('App');
    expect(await arrives(w, 'the build')).toBe('the build');
    expect(await arrives(w), 'opened again with none').toBe('the build');
    const again = shellOf(w, { kind: 'front' });
    await again.shell.run();
    expect(again.shell.me?.resource_label).toBe('the build');
    await w.store.letGo();
    expect(await w.store.name()).toBeNull();
  });

  it('is never put in place of the name a guest was given', async () => {
    const w = await world();
    w.cp.meBody = {
      ...ME,
      resource_label: 'for Bob',
      share_id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9AB',
      role: 'app.user',
      owner_name: 'Ana',
    };
    expect(await arrives(w, 'the build')).toBe('for Bob');
  });
});

describe('an open that sent a key', () => {
  it('goes live with the dashboard’s answer to it, and holds the machine to the key in it', async () => {
    const w = await world();
    const { shell } = await handed(w);
    await expect(lockOf(shell)?.check(named(RIGHT))).resolves.toBeUndefined();
    await expect(lockOf(shell)?.check(named(WRONG))).rejects.toThrow();
    expect((await w.store.held())?.key?.extractable).toBe(false);
  });

  it('connects to nothing on any other landing: nothing kept, nothing asked, the code burnt', async () => {
    const other = (await start(await world())).k;
    const elsewhere = 'app_01JDX5Q0Z8K3M4N5P6R7S8T9A2';
    const terminal = 'terminal.attach' as const;
    const cases: Record<string, (o: { k: string; n: string }) => LandLock | undefined> = {
      'no answer': () => undefined,
      'a wrong n': (o) => ({ n: W, d: coded(good(o.k)) }),
      'off with a wrong n': () => ({ n: W, word: 'off' }),
      'none with a wrong n': () => ({ n: W, word: 'none' }),
      'bytes that are none': (o) => ({ n: o.n, d: 'AQID' }),
      'broken base64url': (o) => ({ n: o.n, d: 'A' }),
      'another tab’s key': (o) => ({ n: o.n, d: coded(good(other)) }),
      'another machine': (o) => ({ n: o.n, d: coded(good(o.k, { machineId: 'm_evil' })) }),
      'another resource': (o) => ({ n: o.n, d: coded(good(o.k, { resource: elsewhere })) }),
      'another account': (o) => ({ n: o.n, d: coded(good(o.k, { accountId: 'u_evil' })) }),
      'another dashboard': (o) => ({ n: o.n, d: coded(good(o.k, { cpOrigin: 'https://evil.test' })) }),
      'an action not the resource’s': (o) => ({ n: o.n, d: coded(good(o.k, { action: terminal })) }),
    };
    for (const [name, answer] of Object.entries(cases)) {
      const w = await world();
      const o = await start(w);
      const { shell, c } = await landing(w, o, answer(o));
      expect(shell.screen, name).toEqual({ s: 'used' });
      expect(shell.conn, name).toBeNull();
      expect(w.cp.calls, name).toEqual([{ route: 'session', body: { code: c } }]);
      expect(await w.store.current(), name).toBeNull();
      expect(await w.store.held(), name).toBeNull();
    }
  });

  it('an answer to an open that sent no key is nobody’s: refused', async () => {
    const w = await world();
    const o = await start(w, null);
    const { k } = await start(w);
    const { shell } = await landing(w, o, { n: W, d: coded(good(k, { machineKey: WRONG })) });
    expect(shell.screen).toEqual({ s: 'used' });
    expect(await w.store.held()).toBeNull();
  });

  it('keeps nothing and connects to nothing when its answer cannot be saved', async () => {
    const w = await world();
    vi.spyOn(w.store, 'setCurrent').mockRejectedValue(new Error('disk full'));
    const o = await start(w);
    const { shell } = await landing(w, o, { n: o.n, d: coded(good(o.k)) });
    expect(shell.screen.s).toBe('failed');
    expect(shell.conn).toBeNull();
  });

  it('keeps the app’s page of the open before it, which still waits for a click', async () => {
    const w = await world();
    const before = await start(w, null, '/d/1?x=1');
    const o = await start(w, { r: before.i });
    const c = w.cp.mint(o.b);
    const { shell } = shellOf(w, { kind: 'land', i: o.i, c, lock: { n: o.n, d: coded(good(o.k)) } });
    void shell.run();
    await vi.waitFor(() => expect(shell.screen).toEqual({ s: 'interstitial', path: '/d/1?x=1' }));
    expect(shell.conn).toBeNull();
  });

  it('puts the key and n in a fragment alone', async () => {
    const { url } = await start(await world());
    const u = new URL(url);
    expect(u.search).toBe('');
    expect(u.hash).toMatch(/^#i=[^&]+&b=[^&]+&w=[^&]+&k=B[\w-]{86}&n=[\w-]{22}$/);
  });
});

describe('from the dashboard’s lock to the machine', () => {
  it('the tab is let in as itself, for its own resource, by a machine that is locked', async () => {
    vi.stubGlobal('localStorage', memoryStorage());
    const machine = await LockedMachine.make(ME.machine_id, { accountId: ME.user_id });
    const clock = () => 1_800_000_000;
    const lock = lockPage(new FakeControlPlane([machine], clock), {
      store: new MemoryLockStore(),
      clock,
      accountId: ME.user_id,
    });
    const all = [{ machine_id: machine.id, online: true } as unknown as MachineSummary];
    const on = await lock.turnOn(new FakeAuthenticator(), 'Lem', all, (again) => again());
    expect(on).toEqual({ locked: [machine.id], notLocked: [] });

    const w = await world();
    const o = await start(w);
    const at = { machineId: ME.machine_id, resource: ME.resource };
    const got = await lock.delegate(at, decodeBase64Url(o.k));
    if (got === null || got === 'off') throw new Error('no handover');
    const land = `${w.cfg.origin}/__lem/tab/land#i=${o.i}&c=${w.cp.mint(o.b)}`;
    const { shell } = shellOf(w, readAddress(new URL(withHandover(land, got.handover, o.n))));
    await shell.run();
    expect(shell.screen.s).toBe('live');
    const tab = lockOf(shell);
    await expect(tab?.check(machine.hostKey)).resolves.toBeUndefined();
    const ask = {
      cid: 'cid_1',
      permit: 'permit',
      resource: ME.resource,
      action: 'app.open' as const,
      hostFingerprint: new Uint8Array(32),
      browserFingerprint: new Uint8Array(32),
    };
    const shown = await machine.shown((await tab?.answer(ask)) ?? '');
    // A tab's proof, not a member's.
    expect(shown?.[0]).toBe(2);

    const why = () =>
      tab?.refused('pass_required').then(
        () => null,
        (e: unknown) => (e as LockStop).what,
      );
    vi.spyOn(Date, 'now').mockReturnValue(clock() * 1000);
    expect(await why(), 'no reason, for the code is the control plane’s').toBe('refused');
    vi.mocked(Date.now).mockReturnValue((clock() + MAX_LIFE) * 1000);
    expect(await why(), 'the end that its own pass names').toBe('over');
  });
});

describe('the machine’s key, once held', () => {
  it('applies whatever me says: called a share, with another key, the tab still refuses it', async () => {
    const w = await world();
    await handed(w);
    w.cp.meBody = { ...ME, share_id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9S1', role: 'app.user' } as TabMeResponse;
    const { shell } = shellOf(w, { kind: 'front' });
    await shell.run();
    expect(shell.screen.s).toBe('live');
    await expect(lockOf(shell)?.check(named(WRONG))).rejects.toThrow();
  });

  it('is for one machine and one resource: a tab told another connects to nothing', async () => {
    const w = await world();
    await handed(w);
    const h = w.store.lock;
    if (h === null) throw new Error('nothing held');
    w.store.lock = { ...h, handover: { ...h.handover, machineId: 'm_else' } };
    const { shell } = shellOf(w, { kind: 'front' });
    await shell.run();
    expect(shell.screen).toEqual({ s: 'failed', text: FAILED_TEXT.mismatch });
    expect(shell.conn).toBeNull();
  });

  it('outlives every end the control plane can name; the tab’s key goes when it is signed out or unknown', async () => {
    for (const state of ['signed_out', 'unknown', 'expired', 'gone', 'replaced', 'share_ended'] as const) {
      const w = await world();
      await handed(w);
      const held = w.store.lock;
      if (held === null) throw new Error('nothing held');
      w.store.lock = { ...held, handover: { ...held.handover, delegation: RIGHT, lockKey: RIGHT } };
      if (state === 'unknown') w.cp.row = null;
      else w.cp.end(state);
      const { shell, go } = shellOf(w, { kind: 'front' });
      await shell.run();
      await vi.waitFor(() => expect(shell.screen.s === 'ended' || go.mock.calls.length > 0).toBe(true));
      const after = await w.store.held();
      expect(after?.handover.machineKey, state).toEqual(RIGHT);
      const gone = state === 'signed_out' || state === 'unknown';
      expect(after?.key === null, state).toBe(gone);
      expect(after?.handover.delegation === null, state).toBe(gone);
      // Opened again with no word of the lock: the machine is still held to its key.
      w.cp.row = null;
      const o = await start(w, null);
      const again = await landing(w, o);
      await expect(lockOf(again.shell)?.check(named(WRONG)), state).rejects.toThrow();
    }
  });

  it('goes on the dashboard’s word alone that the lock is off', async () => {
    const w = await world();
    await handed(w);
    const o = await start(w);
    const { shell } = await landing(w, o, { n: o.n, word: 'off' });
    expect(shell.screen.s).toBe('live');
    expect(await w.store.held()).toBeNull();
    await expect(lockOf(shell)?.check(named(WRONG))).resolves.toBeUndefined();
  });
});

describe('a dashboard that knows of no lock', () => {
  it('lets the tab go on, which keeps the machine’s key it has', async () => {
    const w = await world();
    const first = await start(w);
    const fresh = await landing(w, first, { n: first.n, word: 'none' });
    expect(fresh.shell.screen.s).toBe('live');
    expect(await w.store.held()).toBeNull();
    await handed(w);
    const o = await start(w);
    const { shell } = await landing(w, o, { n: o.n, word: 'none' });
    expect(shell.screen.s).toBe('live');
    await expect(lockOf(shell)?.check(named(WRONG))).rejects.toThrow();
  });
});

describe('a tab opened in a browser the person does not trust', () => {
  const HOUR = 60 * 60;
  const browser = (cookie = '') => vi.stubGlobal('document', { ...document, cookie });
  const shows = async (shell: TabShell) =>
    (await lockOf(shell)?.answer({
      cid: 'c',
      permit: 'p',
      resource: ME.resource,
      action: 'app.open',
      hostFingerprint: new Uint8Array(32),
      browserFingerprint: new Uint8Array(32),
    })) !== 'AA';
  const letIn = async (w: World, life = 12 * HOUR) => {
    const o = await start(w);
    const s = await landing(w, o, { n: o.n, d: coded(delegated(good(o.k), life)) });
    expect(await shows(s.shell)).toBe(true);
  };
  const later = async (w: World) => {
    const { shell } = shellOf(w, { kind: 'front' });
    await shell.run();
    expect(shell.screen.s).toBe('live');
    return shell;
  };
  const again = async (w: World, lock?: 'none') => {
    const o = await start(w, lock === undefined ? null : { r: null });
    const { shell } = await landing(w, o, lock && { n: o.n, word: lock });
    expect(shell.screen.s).toBe('live');
    return shell;
  };

  it('stays let in until the browser closes, and no longer', async () => {
    const w = await world();
    browser();
    await letIn(w);
    expect(await shows(await later(w))).toBe(true);
    browser();
    const shell = await later(w);
    expect(await shows(shell)).toBe(false);
    await expect(lockOf(shell)?.check(named(WRONG))).rejects.toThrow();
  });

  it('keeps nothing that says which run of the browser it was', async () => {
    const w = await world();
    browser();
    await letIn(w);
    const run = /^__Host-lem-run=([\w-]{22});/.exec(document.cookie)?.[1] ?? 'none';
    expect((await w.store.held())?.run).toHaveLength(43);
    expect(JSON.stringify([w.store.lock, w.store.cur, ...w.store.pending.values()])).not.toContain(run);
  });

  it.each([undefined, 'none'] as const)(
    'is not let in by what an earlier sign-in gave it: %s',
    async (word) => {
      const w = await world();
      browser();
      await letIn(w);
      expect(await shows(await again(w, word))).toBe(true);
      w.cp.end('signed_out');
      w.cp.nextSignIn();
      expect(await shows(await again(w, word))).toBe(false);
    },
  );

  it('outlives the browser where they trust that', async () => {
    const w = await world();
    browser();
    await letIn(w, 30 * 24 * HOUR);
    browser();
    expect(await shows(await later(w))).toBe(true);
    expect(await shows(await again(w))).toBe(true);
  });

  // Closing the browser takes the cookie. The sign-in it named is live for hours yet.
  it.each([12, 30 * 24])(
    'is not let in under the next sign-in by an unlock of %d hours, though the last has not ended',
    async (hours) => {
      const w = await world();
      browser();
      await letIn(w, hours * HOUR);
      browser();
      w.cp.nextSignIn();
      expect(await shows(await again(w, 'none'))).toBe(false);
      expect(await shows(await again(w, 'none'))).toBe(false);
    },
  );

  it('nor where the answer to its first opening there was lost', async () => {
    const w = await world();
    browser();
    await letIn(w, 30 * 24 * HOUR);
    w.cp.nextSignIn();
    const { session } = w.cp;
    vi.spyOn(w.cp, 'session').mockImplementationOnce(async (q) => {
      await session.call(w.cp, q);
      throw new Error('offline');
    });
    const o = await start(w);
    await landing(w, o, { n: o.n, word: 'none' });
    expect(await shows(await again(w, 'none'))).toBe(false);
  });
});

describe('a tab that cannot read what it holds', () => {
  it('connects to nothing, for it may be held to a key', async () => {
    const w = await world();
    await handed(w);
    vi.spyOn(w.store, 'held').mockRejectedValue(new Error('no database'));
    const { shell } = shellOf(w, { kind: 'front' });
    await shell.run();
    expect(shell.screen).toEqual({ s: 'failed', text: FAILED_TEXT.storage });
    expect(shell.conn).toBeNull();
  });
});

describe('with Lock off', () => {
  it('the addresses, the requests and what is kept are as they were', async () => {
    const w = await world();
    const { shell, go } = shellOf(w, { kind: 'start', w: W });
    await shell.run();
    const url = String(go.mock.calls[0]?.[0]);
    expect(url).toMatch(/\/tab\/t[a-z2-7]{20}#i=[\w-]{22}&b=[\w-]{43}&w=[\w-]{22}$/);
    const [rec] = [...w.store.pending.values()];
    expect(Object.keys(rec ?? {}).sort()).toEqual(['i', 'jkt', 'jwk', 'key', 'o', 'path', 'seq', 'time']);
    const f = new URLSearchParams(new URL(url).hash.slice(1));
    const setCurrent = vi.spyOn(w.store, 'setCurrent');
    const live = await landing(w, { i: f.get('i') ?? '', b: f.get('b') ?? '' });
    expect(live.shell.screen.s).toBe('live');
    expect(w.cp.calls.map((c) => c.route)).toEqual(['session', 'me']);
    expect(setCurrent.mock.calls[0]?.[1]).toBeUndefined();
    expect(await w.store.held()).toBeNull();
  });

  it('a guest’s tab is asked for nothing of a lock', async () => {
    const w = await world();
    w.cp.meBody = { ...ME, share_id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9S1', role: 'app.user' } as TabMeResponse;
    const { shell } = await landing(w, await start(w, null));
    expect(shell.screen.s).toBe('live');
    expect(lockOf(shell)).toBeUndefined();
  });
});
