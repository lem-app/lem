// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProblemError } from '@/api/client';
import type { TabMeResponse } from '@/api/types';
import type { FrameHost } from '@/runtime/frame-host';
import { originCore } from '@lem/runtime/lem-label.js';
import { TAB_FETCH_MS, TabApi } from './api';
import { CLEAR_MARK } from './clear';
import type { TabConfig } from './config';
import { FakeLocks, FakeTabCp } from './fake-cp';
import type { LandGrant } from './address';
import { TabDevice } from './grant';
import { grantMembers, packGrant } from '@/device/delegation';
import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { land, startOpen } from './open';
import { LOCK_HOLD_MS, LockHeldTooLong, TabSession, locked, type Locks } from './session';
import { AT_KEY } from './address';
import { FAILED_TEXT, TabShell, UNAVAILABLE_ROUNDS, watchShown, type Screen } from './shell';
import { MemoryTabStore } from './store';

const CP = 'https://app.lem.test';
const SUFFIX = 'u.lem.test';

const APP: TabMeResponse = {
  user_id: 'u_01JDX5Q0Z8K3M4N5P6R7S8T9U1',
  owner_id: 'u_01JDX5Q0Z8K3M4N5P6R7S8T9U1',
  machine_id: 'm_01JDX5Q0Z8K3M4N5P6R7S8T9MC',
  resource: 'app_01JDX5Q0Z8K3M4N5P6R7S8T9A1',
  kind: 'app',
  upstream: { port: 8080, family: 'v4' },
  account_name: 'Account',
  copy: 'off',
};

class MemStorage {
  m = new Map<string, string>();
  getItem(k: string) {
    return this.m.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.m.set(k, v);
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
}

const notFound = () =>
  new ProblemError({ type: 'about:blank', title: 'Not found', status: 404, code: 'not_found' });

async function world(me: TabMeResponse = APP) {
  const core = await originCore({
    cpOrigin: CP,
    userId: me.user_id,
    machineId: me.machine_id,
    resourceId: me.resource,
  });
  const origin = `https://t${core}.${SUFFIX}`;
  const cfg: TabConfig = {
    cpOrigin: CP,
    suffix: SUFFIX,
    port: '',
    build: '0123456789ab',
    origin,
    core,
    label: `t${core}`,
  };
  const cp = new FakeTabCp(origin);
  cp.meBody = me;
  const store = new MemoryTabStore();
  const locks = new FakeLocks() as unknown as Locks;
  return { cfg, cp, store, locks };
}

type World = Awaited<ReturnType<typeof world>>;

/** A whole open: start, the dashboard's mint, the land. */
async function opened(w: World, grant = false): Promise<void> {
  const url = await startOpen(w.store, {
    cpOrigin: CP,
    label: w.cfg.label,
    path: null,
    w: null,
    now: Date.now(),
  });
  const f = Object.fromEntries(
    new URL(url).hash
      .slice(1)
      .split('&')
      .map((p) => p.split('=')),
  );
  const session = new TabSession({ origin: w.cfg.origin, api: w.cp, store: w.store, locks: w.locks });
  const r = await land(
    { origin: w.cfg.origin, api: w.cp, store: w.store, locks: w.locks, session, now: Date.now() },
    f.i ?? null,
    w.cp.mint(f.b ?? ''),
    grant ? await sealedGrant(f.n ?? '') : null,
  );
  if (r.state !== 'live') throw new Error('not opened');
}

// What the dashboard hands the owner's tab, sealed with the open's n.
async function sealedGrant(n: string): Promise<LandGrant> {
  const d = packGrant({
    sig: new Uint8Array(64).fill(1),
    notAfterMs: 0,
    dk: new Uint8Array(32).fill(2),
    seq: 0,
    head: new Uint8Array(32).fill(3),
    machinePub: encodeBase64Url(new Uint8Array(32).fill(7)),
    keyVersion: 1,
  });
  const f = Object.fromEntries(
    (await grantMembers(d, ['{"seq":0}'], n))
      .slice(1)
      .split('&')
      .map((p) => p.split('=') as [string, string]),
  );
  return { d: f.d ?? '', r: f.r ?? '', m: f.m ?? '' };
}

function fakeHost(): FrameHost {
  return {
    mount: vi.fn(),
    post: vi.fn(),
    reload: vi.fn(),
    blank: vi.fn(),
    unmount: vi.fn(),
    rearm: vi.fn(),
    el: {},
    onMessage: null,
    onKeys: null,
  } as unknown as FrameHost;
}

function shellOf(
  w: World,
  landing: ConstructorParameters<typeof TabShell>[0]['landing'] = { kind: 'front' },
) {
  const storage = new MemStorage();
  const tabStorage = new MemStorage();
  const loc = { hash: '' };
  // replaceState alone: a shell that made a new entry would have no pushState to call.
  const hist = {
    replaceState: vi.fn((_s: unknown, _t: string, url: string) => {
      loc.hash = new URL(url, 'https://t.test').hash;
    }),
  };
  const clear = vi.fn(async () => true);
  const frameHost = vi.fn(() => fakeHost());
  const go = vi.fn();
  const shell = new TabShell({
    cfg: w.cfg,
    landing,
    store: w.store,
    api: w.cp,
    locks: w.locks,
    storage: storage as unknown as Storage,
    go,
    clear,
    frameHost,
    tabStorage: tabStorage as unknown as Storage,
    hist,
    loc,
  });
  const screens: Screen[] = [];
  shell.subscribe(() => screens.push(shell.screen));
  return { shell, storage, clear, frameHost, screens, go, tabStorage, hist, loc };
}

beforeEach(() => {
  // The connection and presence listen for visibility; nothing else of the
  // document is used here.
  vi.stubGlobal('document', {
    visibilityState: 'visible',
    title: '',
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: () => null,
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("a 404 that is not the token route's unknown_key ends nothing", () => {
  it('a 404 from the nonce route clears nothing, keeps the key, and recovers by itself', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const w = await world();
    await opened(w);
    const cur = await w.store.current();
    if (cur !== null) await w.store.setKind(cur.jkt, 'app');
    // Own tabs switched off: every /__lem/tab/* route answers not_found.
    const off = vi.spyOn(w.cp, 'nonce').mockRejectedValue(notFound());
    const { shell, clear, storage } = shellOf(w);
    await shell.run();
    expect(shell.screen).toEqual({ s: 'failed', text: FAILED_TEXT.unavailable });
    expect(clear, 'a 404 from the nonce route cleared the app').not.toHaveBeenCalled();
    expect(storage.getItem(CLEAR_MARK), 'a 404 from the nonce route marked a clear').toBe(null);
    expect((await w.store.current())?.jkt, 'a 404 from the nonce route dropped the key').toBe(cur?.jkt);
    expect(shell.session.ended).toBe(null);
    off.mockRestore();
    // Its one timer is the next try; then real time, since the try signs
    // with WebCrypto.
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersToNextTimerAsync();
    vi.useRealTimers();
    await vi.waitFor(() => expect(shell.screen.s).toBe('live'));
    expect(clear).not.toHaveBeenCalled();
  });

  it('a not_found from the token route (a signature it no longer takes) ends nothing', async () => {
    const w = await world();
    await opened(w);
    vi.spyOn(w.cp, 'token').mockRejectedValue(notFound());
    const { shell, clear, storage } = shellOf(w);
    await shell.run();
    expect(shell.screen).toEqual({ s: 'failed', text: FAILED_TEXT.unavailable });
    expect(clear, 'a token not_found cleared').not.toHaveBeenCalled();
    expect(storage.getItem(CLEAR_MARK)).toBe(null);
    expect(await w.store.current(), 'a token not_found dropped the key').not.toBe(null);
  });

  it('switched off while live, then on: the tab and its app data survive', async () => {
    const w = await world();
    await opened(w);
    const { shell, clear, storage } = shellOf(w);
    await shell.run();
    expect(shell.screen.s).toBe('live');
    const nonce = vi.spyOn(w.cp, 'nonce').mockRejectedValue(notFound());
    vi.spyOn(w.cp, 'me').mockRejectedValue(notFound());
    // The token's renewal, while off.
    await expect(shell.session.refresh()).rejects.toBeInstanceOf(ProblemError);
    expect(shell.session.ended, 'own tabs off ended the tab session').toBe(null);
    expect(clear, 'own tabs off cleared the app').not.toHaveBeenCalled();
    expect(storage.getItem(CLEAR_MARK)).toBe(null);
    expect(shell.screen.s).toBe('live');
    nonce.mockRestore();
    expect(await shell.session.refresh()).toEqual({ state: 'live' });
    expect(clear).not.toHaveBeenCalled();
  });

  it('unavailable a few times in a row also offers Open again, and keeps trying', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const w = await world();
    await opened(w);
    // A key whose signature the CP no longer takes answers not_found for
    // good; for the shell that is the same as own tabs off.
    const off = vi.spyOn(w.cp, 'nonce').mockRejectedValue(notFound());
    const { shell, clear } = shellOf(w);
    await shell.run();
    expect(shell.screen).toEqual({ s: 'failed', text: FAILED_TEXT.unavailable });
    for (let round = 2; round <= UNAVAILABLE_ROUNDS; round++) {
      await vi.advanceTimersToNextTimerAsync();
      await vi.waitFor(() => expect(shell.screen.s).toBe('failed'));
    }
    expect(shell.screen).toEqual({ s: 'failed', text: FAILED_TEXT.stillUnavailable, openAgain: true });
    expect(vi.getTimerCount(), 'it stopped trying').toBe(1);
    expect(clear).not.toHaveBeenCalled();
    off.mockRestore();
    await vi.advanceTimersToNextTimerAsync();
    vi.useRealTimers();
    await vi.waitFor(() => expect(shell.screen.s).toBe('live'));
  });

  it('Open again stops the retries: the leaving page asks nothing more', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const w = await world();
    await opened(w);
    const off = vi.spyOn(w.cp, 'nonce').mockRejectedValue(notFound());
    const { shell, go } = shellOf(w);
    await shell.run();
    expect(shell.screen.s).toBe('failed');
    expect(vi.getTimerCount(), 'a retry is due').toBe(1);
    const asked = off.mock.calls.length;
    await shell.open();
    expect(go).toHaveBeenCalled();
    expect(vi.getTimerCount(), 'a retry outlived Open again').toBe(0);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(off.mock.calls.length, 'the leaving page asked again').toBe(asked);
    expect(shell.screen.s).toBe('busy');
  });

  it('the bounce to the dashboard goes through bounce, not go; never left, it says so and offers Open again', async () => {
    const w = await world();
    const storage = new MemStorage();
    const go = vi.fn();
    const bounce = vi.fn<(url: string, stuck: () => void) => void>();
    const shell = new TabShell({
      cfg: w.cfg,
      landing: { kind: 'front' },
      store: w.store,
      api: w.cp,
      locks: w.locks,
      storage: storage as unknown as Storage,
      go,
      bounce,
      clear: vi.fn(async () => true),
      frameHost: vi.fn(() => fakeHost()),
    });
    await shell.open();
    expect(go).not.toHaveBeenCalled();
    expect(bounce).toHaveBeenCalledTimes(1);
    expect(bounce.mock.calls[0]?.[0]).toMatch(/\/tab\/t[a-z2-7]{20}#i=/);
    bounce.mock.calls[0]?.[1]();
    expect(shell.screen).toEqual({ s: 'failed', text: FAILED_TEXT.stuck, openAgain: true });
    // retry() reloads / on this origin: no group switch, plain go.
    shell.retry();
    expect(go).toHaveBeenCalledWith('/');
    expect(bounce).toHaveBeenCalledTimes(1);
  });

  it("the token route's unknown_key alone ends as unknown, and clears", async () => {
    const w = await world();
    await opened(w);
    const cur = await w.store.current();
    if (cur !== null) await w.store.setKind(cur.jkt, 'app');
    w.cp.row = null; // the row and its keys deleted, 30 days after its end
    const { shell, clear } = shellOf(w);
    await shell.run();
    await vi.waitFor(() => expect(clear).toHaveBeenCalled());
    expect(await w.store.current()).toBe(null);
  });
});

describe('no unbounded wait under the lock', () => {
  it('a request that never answers is cut at TAB_FETCH_MS', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | null | undefined;
    const api = new TabApi((_, init) => {
      signal = init?.signal;
      return new Promise<Response>(() => {});
    });
    const p = api.nonce().catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(TAB_FETCH_MS);
    expect(await p, 'a hung request was waited on past TAB_FETCH_MS').toBeInstanceOf(Error);
    expect(signal?.aborted).toBe(true);
  });

  it('the lock is let go at LOCK_HOLD_MS whatever its holder still waits for', async () => {
    vi.useFakeTimers();
    const locks = new FakeLocks();
    const hung = locked(locks as unknown as Locks, 'shared', () => new Promise<never>(() => {})).catch(
      (e: unknown) => e,
    );
    const next = vi.fn(async () => 'ran');
    const after = locked(locks as unknown as Locks, 'exclusive', next);
    await vi.advanceTimersByTimeAsync(LOCK_HOLD_MS);
    expect(await hung, 'the lock was held past LOCK_HOLD_MS').toBeInstanceOf(LockHeldTooLong);
    expect(await after).toBe('ran');
    expect(locks.held).toEqual([]);
  });

  it('an exchange let go at LOCK_HOLD_MS does not make its key current', async () => {
    const w = await world();
    await opened(w);
    const before = await w.store.current();
    // Its exchange answers only after the lock was let go, when another
    // window may have exchanged since.
    const url = await startOpen(w.store, {
      cpOrigin: CP,
      label: w.cfg.label,
      path: null,
      w: null,
      now: Date.now(),
    });
    const f = Object.fromEntries(
      new URL(url).hash
        .slice(1)
        .split('&')
        .map((p) => p.split('=')),
    );
    const real = w.cp.session.bind(w.cp);
    let asked: () => void = () => {};
    const askedP = new Promise<void>((r) => (asked = r));
    let answer: () => void = () => {};
    const late = new Promise<void>((r) => (answer = r));
    vi.spyOn(w.cp, 'session').mockImplementation(async (req) => {
      asked();
      await late;
      return real(req);
    });
    const session = new TabSession({ origin: w.cfg.origin, api: w.cp, store: w.store, locks: w.locks });
    // Fake time only once the key is signed: WebCrypto runs on real time.
    const take = vi.spyOn(session, 'take');
    let landed: Promise<unknown> | null = null;
    const start = () => {
      landed = land(
        { origin: w.cfg.origin, api: w.cp, store: w.store, locks: w.locks, session, now: Date.now() },
        f.i ?? null,
        w.cp.mint(f.b ?? ''),
      ).catch((e: unknown) => e);
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    start();
    await askedP;
    await vi.advanceTimersByTimeAsync(LOCK_HOLD_MS);
    expect(await landed).toBeInstanceOf(LockHeldTooLong);
    vi.useRealTimers();
    answer();
    // Lets the let-go holder finish whatever it still does.
    await new Promise((r) => setTimeout(r, 20));
    expect((await w.store.current())?.jkt, 'a holder let go of the lock made its key current').toBe(
      before?.jkt,
    );
    expect(take).not.toHaveBeenCalled();
  });
});

describe("the connection's key", () => {
  const deviceOf = (shell: TabShell) =>
    (shell.conn as unknown as { d: { device?: unknown } } | null)?.d.device;

  it("the owner's tab with the browser's grant connects with its own key", async () => {
    const w = await world();
    await opened(w, true);
    const { shell } = shellOf(w);
    await shell.run();
    expect(shell.conn).not.toBeNull();
    expect(deviceOf(shell)).toBeInstanceOf(TabDevice);
  });

  it('without a grant it has no key, and connects to nothing', async () => {
    const w = await world();
    await opened(w);
    const { shell } = shellOf(w);
    await shell.run();
    expect(shell.conn).not.toBeNull();
    expect(deviceOf(shell)).toBeUndefined();
  });

  it("a guest's tab has no key, whatever its store holds", async () => {
    const w = await world({ ...APP, share_id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9VW' });
    await opened(w, true);
    expect((await w.store.current())?.grant).toBeDefined();
    const { shell } = shellOf(w);
    await shell.run();
    expect(shell.conn).not.toBeNull();
    expect(deviceOf(shell)).toBeUndefined();
  });
});

describe('its terminal and the keys', () => {
  it('taking the keys, the frame is armed again only while the page names it and no cover is up', async () => {
    const w = await world();
    await opened(w);
    const { shell, frameHost } = shellOf(w);
    await shell.run();
    const host = frameHost.mock.results[0]?.value as FrameHost;
    const rearm = vi.fn();
    host.rearm = rearm;
    // The page's element with the keys (the stubbed document's).
    const doc = document as unknown as { activeElement: unknown };
    doc.activeElement = null;
    host.onKeys?.(true);
    expect(rearm, 'armed while the page named another element').not.toHaveBeenCalled();
    // Back from another window, the frame named.
    doc.activeElement = host.el;
    host.onKeys?.(true);
    expect(rearm).toHaveBeenCalledTimes(1);
    host.onKeys?.(false);
    expect(rearm).toHaveBeenCalledTimes(1);
    // A restore's cover is up while its check runs.
    const check = shell.shown();
    host.onKeys?.(true);
    expect(rearm, 'armed under the cover of a restore').toHaveBeenCalledTimes(1);
    await check;
    host.onKeys?.(true);
    expect(rearm).toHaveBeenCalledTimes(3);
  });

  it('a page the bfcache gives back is armed again once its check is good, if it names the frame: the word refused under the cover is not sent again', async () => {
    const w = await world();
    await opened(w);
    const { shell, frameHost } = shellOf(w);
    await shell.run();
    const host = frameHost.mock.results[0]?.value as FrameHost;
    const rearm = vi.fn();
    host.rearm = rearm;
    const doc = document as unknown as { activeElement: unknown };
    doc.activeElement = host.el;
    const check = shell.shown();
    host.onKeys?.(true);
    expect(rearm).not.toHaveBeenCalled();
    await check;
    expect(shell.screen.s).toBe('live');
    expect(rearm, 'stranded after the restore until a click').toHaveBeenCalledTimes(1);
    doc.activeElement = null;
    await shell.shown();
    expect(rearm, 'armed after a restore while the page named another element').toHaveBeenCalledTimes(1);
  });
});

describe('a page the bfcache gives back', () => {
  it('asks again with its frame and connection kept: no second connection, no init again', async () => {
    const w = await world();
    await opened(w);
    const { shell, frameHost, screens } = shellOf(w);
    await shell.run();
    expect(shell.screen.s).toBe('live');
    const conn = shell.conn;
    const tokens = w.cp.calls.filter((c) => c.route === 'token').length;
    screens.length = 0;
    await shell.shown();
    expect(w.cp.calls.filter((c) => c.route === 'token').length, 'it asked again').toBe(tokens + 1);
    expect(
      screens.map((s) => s.s),
      'a restore left the live page (which remounts the frame and connects again)',
    ).toEqual(['live', 'live']);
    expect(screens[0]).toEqual({ s: 'live', checking: true });
    expect(shell.screen).toEqual({ s: 'live' });
    expect(shell.conn).toBe(conn);
    expect(frameHost).toHaveBeenCalledTimes(1);
  });

  it('two restores within one check leave the page uncovered', async () => {
    const w = await world();
    await opened(w);
    const { shell } = shellOf(w);
    await shell.run();
    expect(shell.screen.s).toBe('live');
    await Promise.all([shell.shown(), shell.shown()]);
    expect(shell.screen, 'the cover stayed up with no check pending').toEqual({ s: 'live' });
  });

  it('a pageshow from the bfcache asks again; an ordinary load does not', () => {
    let fn: ((e: PageTransitionEvent) => void) | null = null;
    const target = {
      addEventListener: (type: string, f: (e: PageTransitionEvent) => void) => {
        if (type === 'pageshow') fn = f;
      },
    } as unknown as Pick<Window, 'addEventListener'>;
    const shown = vi.fn(async () => {});
    watchShown(target, { shown });
    const fire = (persisted: boolean) =>
      (fn as ((e: PageTransitionEvent) => void) | null)?.({ persisted } as PageTransitionEvent);
    fire(false);
    expect(shown).not.toHaveBeenCalled();
    fire(true);
    expect(shown, 'a page the bfcache gave back did not ask again').toHaveBeenCalledTimes(1);
  });
});

describe("an end's clear needs the kind", () => {
  it('an end before the kind is known clears nothing and leaves no mark', async () => {
    const w = await world();
    await opened(w);
    w.cp.end('signed_out');
    const { shell, clear, storage } = shellOf(w);
    await shell.run();
    await vi.waitFor(() => expect(shell.screen.s).toBe('ended'));
    expect(clear, 'a clear was framed for a kind never known').not.toHaveBeenCalled();
    expect(storage.getItem(CLEAR_MARK), 'a clear that can never finish was marked').toBe(null);
  });

  it('a kind read under an earlier key holds for the next, so its end still clears', async () => {
    const w = await world();
    await opened(w);
    const first = await w.store.current();
    if (first !== null) await w.store.setKind(first.jkt, 'app');
    await opened(w); // a new open: a new key, the same host and resource
    expect((await w.store.current())?.kind, 'a new key lost the kind').toBe('app');
    w.cp.end('signed_out');
    const { shell, clear } = shellOf(w);
    await shell.run();
    await vi.waitFor(() => expect(clear).toHaveBeenCalled());
  });

  it('a kind that disagrees with the host is not stored', async () => {
    const w = await world();
    await opened(w);
    w.cp.meBody = { ...APP, kind: 'terminal' };
    const { shell } = shellOf(w);
    await shell.run();
    expect(shell.screen).toEqual({ s: 'failed', text: FAILED_TEXT.mismatch });
    expect((await w.store.current())?.kind, 'a mismatched answer stored its kind').toBe(undefined);
  });
});

describe('no frame once the session ended', () => {
  it('an end while the resource is read mounts no frame', async () => {
    const w = await world();
    await opened(w);
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    const setKind = w.store.setKind.bind(w.store);
    vi.spyOn(w.store, 'setKind').mockImplementation(async (jkt, kind) => {
      await held;
      return setKind(jkt, kind);
    });
    const { shell, frameHost } = shellOf(w);
    const running = shell.run();
    await vi.waitFor(() => expect(w.store.setKind).toHaveBeenCalled());
    w.cp.end('signed_out');
    await shell.session.refresh();
    release();
    await running;
    await vi.waitFor(() => expect(shell.screen.s).toBe('ended'));
    expect(frameHost, 'a frame was mounted after the session ended').not.toHaveBeenCalled();
    expect(shell.conn).toBe(null);
  });
});

describe("an app tab's address: #at", () => {
  const firstPage = (shell: TabShell) => {
    const c = shell.conn as unknown as { path?: string; hash?: string } | null;
    return { path: c?.path, hash: c?.hash };
  };

  it("this tab's own #at opens its page without the question", async () => {
    const w = await world();
    await opened(w);
    const { shell, screens } = shellOf(w, { kind: 'deep', path: '/setup?token=1#step-2', restore: true });
    await shell.run();
    expect(shell.screen.s).toBe('live');
    expect(screens.some((x) => x.s === 'interstitial')).toBe(false);
    expect(firstPage(shell)).toEqual({ path: '/setup?token=1', hash: '#step-2' });
  });

  it('any other #at asks, and sends no path before the click', async () => {
    const w = await world();
    await opened(w);
    const { shell, frameHost } = shellOf(w, { kind: 'deep', path: '/setup?token=1#step-2' });
    void shell.run();
    await vi.waitFor(() =>
      expect(shell.screen).toEqual({ s: 'interstitial', path: '/setup?token=1#step-2' }),
    );
    expect(frameHost).not.toHaveBeenCalled();
    shell.choose(true);
    await vi.waitFor(() => expect(shell.screen.s).toBe('live'));
    expect(firstPage(shell)).toEqual({ path: '/setup?token=1', hash: '#step-2' });
  });

  it("mirrors where the app is into the address's fragment and this tab's storage, replacing the entry", async () => {
    const w = await world();
    await opened(w);
    const { shell, frameHost, hist, tabStorage, loc } = shellOf(w);
    await shell.run();
    const host = frameHost.mock.results[0]?.value as FrameHost;
    const at = (page: { path: string; hash?: string }) => host.onAt?.(page);
    at({ path: '/a?b=1', hash: '#c' });
    expect(loc.hash).toBe('#at=%2Fa%3Fb%3D1%23c');
    expect(tabStorage.getItem(AT_KEY)).toBe('%2Fa%3Fb%3D1%23c');
    // The same again writes nothing.
    at({ path: '/a?b=1', hash: '#c' });
    expect(hist.replaceState).toHaveBeenCalledTimes(1);
    // A reserved or over-long page is dropped, and the last good one stays.
    for (const page of [
      { path: '/__bb/start' },
      { path: '/__lem/tab/me' },
      { path: `/${'a'.repeat(2048)}` },
      { path: '/', hash: `#${'a'.repeat(512)}` },
    ])
      at(page);
    expect(loc.hash).toBe('#at=%2Fa%3Fb%3D1%23c');
    expect(hist.replaceState).toHaveBeenCalledTimes(1);
    // Back at the front page: nothing kept.
    at({ path: '/' });
    expect(loc.hash).toBe('');
    expect(tabStorage.getItem(AT_KEY)).toBeNull();
  });

  it('an ended tab clears #at from the address and from storage', async () => {
    const w = await world();
    await opened(w);
    const { shell, frameHost, tabStorage, loc } = shellOf(w);
    await shell.run();
    (frameHost.mock.results[0]?.value as FrameHost).onAt?.({ path: '/a' });
    expect(tabStorage.getItem(AT_KEY)).not.toBeNull();
    w.cp.end('signed_out');
    await shell.session.refresh().catch(() => {});
    await vi.waitFor(() => expect(shell.screen.s).toBe('ended'));
    expect(loc.hash).toBe('');
    expect(tabStorage.getItem(AT_KEY)).toBeNull();
  });
});
