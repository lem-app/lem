// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What is kept of a terminal's last screen, and each event that ends it. The frame's side is
// internal/control/web/test/saved-screen.test.mjs, and both together saved-screen.spec.ts.

import { decodeBase64Url, encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MachineView } from '@/lock/keeper';
import { noteTrust, type BrowserTrust } from '@/lock/trust';
import { AccountStore, forgetAccounts, NAMES_DB, SCREENS_DB, type KeptScreen } from '@/machine/names-store';
import { SCREEN_HOLD_MS, SCREENS_MAX, SavedScreens, type TerminalScreen } from '@/runtime/saved-screens';
import { setKeepsScreens } from '@/runtime/screens-pref';
import type { InventoryState } from '@/runtime/workspace';
import { FakeIdb } from '@/test-idb';
import { fakeLock } from '@/test-lock';

const account = { cpOrigin: 'https://app.lem.test', id: 'u_1' };
const M = 'm_01JDX5Q0Z8K3M4N5P6R7S8T9VA';
const T = 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9VA';
const T2 = 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9VB';
const HALF = 'B'.repeat(42) + 'A';
const SEALED = 'A'.repeat(38);
const passEnd = () => Math.floor(Date.now() / 1000) + 600;
const locked = (over: Partial<MachineView> = {}) =>
  new Map([[M, { on: true, off: false, other: false, stands: 'locked', ...over } as MachineView]]);

let idb: FakeIdb;
beforeEach(() => {
  idb = new FakeIdb();
  vi.stubGlobal('indexedDB', idb.asFactory());
  localStorage.clear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const told = (session = 's_1'): BrowserTrust => ({ session, asked: 1, is: 'trusted' });
const isShort = (session = 's_1'): BrowserTrust => ({ session, asked: 2, is: 'short', endsAt: passEnd() });

function page({ first = told(), id = account.id, lock = fakeLock(), half = HALF as string | null } = {}) {
  let trust = first;
  const watching = new Set<() => void>();
  const store = new AccountStore({ ...account, id });
  const screens = new SavedScreens({
    account: { ...account, id },
    store,
    lock,
    half: half ?? undefined,
    trust: {
      now: () => trust,
      watch: (fn) => {
        watching.add(fn);
        return () => watching.delete(fn);
      },
    },
  });
  return {
    screens,
    store,
    lock,
    tell: (t: BrowserTrust) => {
      trust = t;
      for (const fn of watching) fn();
    },
  };
}
// The fake IndexedDB works in microtasks alone.
const settle = () => new Promise((r) => setImmediate(r));
const onDisk = () =>
  [...(idb.dbs.get(SCREENS_DB)?.get('screens') ?? new Map<unknown, unknown>())] as [string[], KeptScreen][];

async function saveOn(s: TerminalScreen, at = Date.now()): Promise<string> {
  const given = await s.open();
  if (given === null) throw new Error('no key was given');
  s.keep(at, SEALED);
  await settle();
  return given.key;
}
const inventory = (over: { status?: 'active' | 'revoked'; terminals?: string[]; machines?: boolean } = {}) =>
  ({
    machines: {
      state: 'ok',
      value:
        over.machines === false
          ? []
          : [{ machine_id: M, alias: 'a', status: over.status ?? 'active', online: true, key_version: 1 }],
    },
    resources: {
      [M]: {
        state: 'ok',
        value: { resources: (over.terminals ?? [T]).map((id) => ({ ref: { kind: 'terminal', id } })) },
      },
    },
  }) as unknown as InventoryState;

describe('a screen kept', () => {
  it('is there for the next page of the sign-in, under the same key, which nothing can read off the disk', async () => {
    const key = await saveOn(page().screens.of(M, T));
    expect(await page().screens.of(M, T).open()).toMatchObject({ key, saved: { sealed: SEALED } });
    const [[, kept]] = onDisk() as [[string[], KeptScreen]];
    expect(kept.half.extractable).toBe(false);
    expect(decodeBase64Url(key)).toHaveLength(32);
    expect(JSON.stringify(kept)).not.toContain(key);
  });

  it('opens under a key of its own: not another terminal’s, nor another sign-in’s', async () => {
    const { screens } = page();
    const key = await saveOn(screens.of(M, T));
    const [[, kept]] = onDisk() as [[string[], KeptScreen]];
    idb.dbs.get(SCREENS_DB)?.get('screens')?.set([account.id, M, T2], kept);
    const swapped = await page().screens.of(M, T2).open();
    expect(swapped?.saved?.sealed, 'the record was not put in the other place').toBe(SEALED);
    expect(swapped?.key).not.toBe(key);
    const next = page({ first: told('s_2') });
    await settle();
    idb.dbs
      .get(SCREENS_DB)
      ?.get('screens')
      ?.set([account.id, M, T], { ...kept, session: 's_2' });
    const moved = await next.screens.of(M, T).open();
    expect(moved?.saved?.sealed).toBe(SEALED);
    expect(moved?.key).not.toBe(key);
  });

  it('opens for nobody without the control plane’s half, which rests nowhere here', async () => {
    const key = await saveOn(page().screens.of(M, T));
    const other = await page({ half: 'C'.repeat(42) + 'A' })
      .screens.of(M, T)
      .open();
    expect(other?.saved?.sealed).toBe(SEALED);
    expect(other?.key).not.toBe(key);
    const [[, kept]] = onDisk() as [[string[], KeptScreen]];
    expect(JSON.stringify([Object.entries(kept), { ...localStorage }])).not.toContain(HALF);
    expect(await page({ half: null }).screens.of(M, T).open()).toBeNull();
  });

  it('has a key made for this alone: what it is for, whose it is and where, each at its own length', async () => {
    const key = await saveOn(page().screens.of(M, T));
    const [[, kept]] = onDisk() as [[string[], KeptScreen]];
    const parts = [account.cpOrigin, account.id, 's_1', M, T].map(
      (s) => `\0${String.fromCharCode(s.length)}${s}`,
    );
    const how = {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(decodeBase64Url(HALF)),
      info: new TextEncoder().encode(`lem-screen-v1\0${parts.join('')}`),
    };
    expect(key).toBe(encodeBase64Url(new Uint8Array(await crypto.subtle.deriveBits(how, kept.half, 256))));
  });

  it('is apart from the names, which a dashboard from before it opens at the version it knows', async () => {
    await saveOn(page().screens.of(M, T));
    await new AccountStore(account).load();
    expect(idb.versions).toEqual(
      new Map([
        [SCREENS_DB, 1],
        [NAMES_DB, 3],
      ]),
    );
    expect(await forgetAccounts()).toBe(true);
    expect([...idb.dbs.keys()]).toEqual([]);
  });

  it('is one of the newest', async () => {
    const { screens } = page();
    const ids = Array.from({ length: SCREENS_MAX + 1 }, (_, i) => `${T.slice(0, -1)}${i}`);
    for (const [i, id] of ids.entries()) await saveOn(screens.of(M, id), Date.now() - 1000 + i);
    expect(
      onDisk()
        .map(([k]) => k[2])
        .sort(),
    ).toEqual(ids.slice(1));
  });
});

describe('is gone, and not shown', () => {
  const gone = async (p = page()) => {
    expect((await p.screens.of(M, T).open())?.saved).toBeUndefined();
    await settle();
    expect(onDisk()).toEqual([]);
  };

  it('after sign-out', async () => {
    const p = page();
    await saveOn(p.screens.of(M, T));
    p.screens.close();
    await p.store.forget();
    expect(onDisk()).toEqual([]);
    await forgetAccounts();
    await gone();
  });

  it('after a sign-out that could not delete it, in the next sign-in', async () => {
    await saveOn(page().screens.of(M, T));
    await gone(page({ first: told('s_2') }));
  });

  it('after a write that a page of the ended sign-in still had under way', async () => {
    const p = page();
    await p.screens.of(M, T).open();
    await saveOn(p.screens.of(M, T));
    await gone(page({ first: told('s_2') }));
    p.screens.of(M, T).keep(Date.now(), SEALED);
    await settle();
    await gone(page({ first: told('s_2') }));
  });

  it('once the page’s own sign-in ended, whatever comes from its frames', async () => {
    const p = page();
    const s = p.screens.of(M, T);
    await s.open();
    p.store.end();
    s.keep(Date.now(), SEALED);
    await settle();
    expect(onDisk()).toEqual([]);
  });

  it('as another user signs in', async () => {
    await saveOn(page().screens.of(M, T));
    const other = page({ id: 'u_2', first: told('s_2') });
    await settle();
    expect(onDisk()).toEqual([]);
    expect((await other.screens.of(M, T).open())?.saved).toBeUndefined();
  });

  it('after Stop trusting, also for a page that has not heard of it', async () => {
    const [here, there] = [page(), page()];
    await saveOn(here.screens.of(M, T));
    const late = there.screens.of(M, T);
    await late.open();
    const shows = vi.fn();
    here.screens.of(M, T).watch(shows);
    noteTrust(account.id, isShort());
    here.tell(isShort());
    await settle();
    expect(onDisk()).toEqual([]);
    late.keep(Date.now(), SEALED);
    await settle();
    expect(onDisk(), 'the other page wrote it again').toEqual([]);
    expect(await late.open()).toBeNull();
    expect(late.lets()).toBe(false);
    expect(shows, 'the pane that shows one is told').toHaveBeenCalledTimes(1);
  });

  it('in a browser that is not trusted, where none is ever kept', async () => {
    await saveOn(page().screens.of(M, T));
    const p = page({ first: isShort() });
    expect(await p.screens.of(M, T).open()).toBeNull();
    p.screens.of(M, T).keep(Date.now(), SEALED);
    await settle();
    expect(onDisk()).toEqual([]);
  });

  it('once turned off in Settings, here or in another page, and none is kept until it is on again', async () => {
    for (const off of [
      () => setKeepsScreens(false),
      () => {
        localStorage.setItem('lem.saved-screens.v1', 'off');
        window.dispatchEvent(new StorageEvent('storage'));
      },
    ]) {
      const p = page();
      const s = p.screens.of(M, T);
      await saveOn(s);
      off();
      await settle();
      expect(onDisk()).toEqual([]);
      s.keep(Date.now(), SEALED);
      await settle();
      expect(onDisk(), 'a late write').toEqual([]);
      expect(await s.open()).toBeNull();
      setKeepsScreens(true);
      expect(s.lets()).toBe(true);
      p.screens.close();
    }
  });

  it('an hour after it was taken, with a page open and without', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const first = page();
    await saveOn(first.screens.of(M, T));
    first.screens.close();
    await vi.advanceTimersByTimeAsync(SCREEN_HOLD_MS - 1);
    expect((await page().screens.of(M, T).open())?.saved).toBeDefined();
    vi.setSystemTime(Date.now() + 1);
    await gone();

    const { screens } = page();
    await saveOn(screens.of(M, T));
    await vi.advanceTimersByTimeAsync(SCREEN_HOLD_MS / 2);
    await saveOn(screens.of(M, T2));
    await vi.advanceTimersByTimeAsync(SCREEN_HOLD_MS / 2);
    await settle();
    expect(
      onDisk().map(([k]) => k[2]),
      'the other is not due yet',
    ).toEqual([T2]);
  });

  it('an hour after it was taken though no timer ran, as the page is seen again', async () => {
    await saveOn(page().screens.of(M, T));
    const until = Date.now() + SCREEN_HOLD_MS;
    const now = vi.spyOn(Date, 'now').mockReturnValue(until);
    document.dispatchEvent(new Event('visibilitychange'));
    await settle();
    now.mockRestore();
    expect(onDisk()).toEqual([]);
  });

  it('that says it was taken later than now', async () => {
    const s = page().screens.of(M, T);
    await s.open();
    s.keep(Date.now() + 60_000, SEALED);
    await settle();
    expect(onDisk()).toEqual([]);
  });

  for (const [what, inv] of [
    ['its machine was removed', inventory({ machines: false })],
    ['its machine was revoked', inventory({ status: 'revoked' })],
    ['its terminal ended or was replaced', inventory({ terminals: [T2] })],
  ] as const)
    it(`once ${what}`, async () => {
      const p = page();
      await saveOn(p.screens.of(M, T));
      p.screens.listed(inventory());
      await settle();
      expect(onDisk()).toHaveLength(1);
      p.screens.listed(inv);
      await settle();
      expect(onDisk()).toEqual([]);
      p.screens.of(M, T).keep(Date.now(), SEALED);
      await settle();
      expect(onDisk(), 'a late write').toEqual([]);
    });

  it('stays while a list could not be read', async () => {
    const p = page();
    await saveOn(p.screens.of(M, T));
    p.screens.listed({ machines: { state: 'error' }, resources: {} } as unknown as InventoryState);
    p.screens.listed({ ...inventory(), resources: { [M]: { state: 'error' } } } as unknown as InventoryState);
    await settle();
    expect(onDisk()).toHaveLength(1);
  });

  it('as its frame says that the terminal ended', async () => {
    const p = page();
    const s = p.screens.of(M, T);
    await saveOn(s);
    s.keep(Date.now(), undefined);
    await settle();
    expect(onDisk()).toEqual([]);
  });
});

describe('Lock', () => {
  const open = () =>
    fakeLock({ kept: 'known', state: 'open', until: passEnd(), machines: locked({ stands: 'unlocked' }) });

  it('a machine with Lock on: kept and shown while this browser is let in', async () => {
    await saveOn(page({ lock: open() }).screens.of(M, T));
    expect((await page({ lock: open() }).screens.of(M, T).open())?.saved).toBeDefined();
  });

  for (const [what, view] of [
    ['no pass', { state: 'locked' }],
    ['a pass that ended', { until: Date.now() / 1000 - 1 }],
    ['another lock on the machine', { machines: locked({ other: true }) }],
    ['what is kept of Lock unreadable', { kept: 'unreadable', machines: new Map() }],
    [
      'a lock of another account known here',
      { kept: 'none', state: 'off', account: true, machines: new Map() },
    ],
  ] as const)
    it(`${what}: gone, not shown, and none is kept`, async () => {
      const lock = open();
      const p = page({ lock });
      const s = p.screens.of(M, T);
      await saveOn(s);
      lock.show(view as Parameters<typeof lock.show>[0]);
      await settle();
      expect(onDisk()).toEqual([]);
      s.keep(Date.now(), SEALED);
      await settle();
      expect(onDisk(), 'a late write').toEqual([]);
      expect(s.lets()).toBe(false);
      expect(await s.open()).toBeNull();
    });

  it('still being read: nothing is shown or kept, and nothing goes', async () => {
    await saveOn(page({ lock: open() }).screens.of(M, T));
    const lock = fakeLock({ kept: 'loading' });
    const s = page({ lock }).screens.of(M, T);
    let answer: unknown = 'waits';
    void s.open().then((a) => (answer = a));
    await settle();
    expect(answer).toBe('waits');
    expect(s.lets()).toBe(false);
    expect(onDisk()).toHaveLength(1);
    lock.show({ kept: 'known', state: 'locked', until: null, machines: locked() });
    await settle();
    expect(answer).toBeNull();
    expect(onDisk()).toEqual([]);
  });
});
