// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DELEGATED_KEY, OPENED_KEY } from '@/lib/own-tab';
import { AccountStore, NAMES_DB } from '@/machine/names-store';
import { railKey } from '@/runtime/persist';
import { FakeIdb } from '@/test-idb';

// The prefix of every workspace key in this browser; only the rail's state is kept.
const WORKSPACE_KEY = 'lem.workspace';
import { readNote, writeNote } from '@/lock/news';
import { flagOf, IdbLockStore, keepOffAt, offAt, setFlag, signOuts, type Me } from '@/lock/store';
import { noteTrust } from '@/lock/trust';
import {
  BACKOFF_KEY,
  CLEAR_KEY,
  LOGOUT_KEY,
  type OriginEntry,
  ORIGINS_KEY,
  markFramed,
  pendingClears,
  readOrigins,
  recordOrigin,
} from './origins';
import {
  CLEAR_PARALLEL,
  MAX_LOGOUT_ATTEMPTS,
  clearPending,
  clearOthers,
  clearOnLoad,
  forgetEnded,
  hasPendingLogout,
  keepClearing,
  keepClearingOthers,
  resumeSignOut,
  signOut,
  unpend,
  type SessionProbe,
  type SignOutDeps,
} from './signout';
import { markTrusted, markUntrusted } from './untrusted';

const A = 'a'.repeat(20);
const B = 'b'.repeat(20);
const C = 'c'.repeat(20);

interface Opts {
  status?: number | null;
  session?: SessionProbe;
  clearable?: (e: OriginEntry) => boolean;
  clock?: { t: number };
}

function deps(
  log: string[],
  {
    status = 204,
    session = { kind: 'session', id: 's1' },
    clearable = () => true,
    clock = { t: 1_000_000 },
  }: Opts = {},
): SignOutDeps {
  return {
    storage: localStorage,
    logout: (bound) => {
      sessions.push(bound);
      log.push(`logout(marker=${localStorage.getItem(LOGOUT_KEY) !== null})`);
      return Promise.resolve(status);
    },
    session: () => {
      log.push('me');
      return Promise.resolve(session);
    },
    broadcast: () => log.push('broadcast'),
    teardownLocal: () => log.push('teardown'),
    waitForTabs: async () => {
      log.push('locks');
    },
    clearOrigin: async (e) => {
      log.push(`clear:${e.core[0]}`);
      return clearable(e);
    },
    now: () => clock.t,
  };
}

const sessions: (string | null)[] = [];
const logouts = (log: string[]) => log.filter((l) => l.startsWith('logout')).length;

beforeEach(() => localStorage.clear());

describe('in a browser that is not trusted', () => {
  // One of each kind Lem keeps, and one it does not know of yet.
  const keep = () => {
    recordOrigin(localStorage, { user_id: 'u1', core: A });
    markFramed(localStorage, { user_id: 'u1', core: A });
    for (const k of [
      railKey('u1'),
      'lem.look.v1',
      'lem-shared-seen:u1',
      'lem.renderer.v1',
      'lem.tab.intent.v1.x',
      'something.new.v9',
    ])
      localStorage.setItem(k, 'u1');
  };
  const left = () => Object.keys(localStorage).sort();

  it('sign-out leaves nothing in localStorage', async () => {
    keep();
    markUntrusted(localStorage, 'u1');
    await signOut(deps([]), 's1');
    expect(left()).toEqual(['lem.lock-outs.v1']);
  });

  it('and nothing that another tab wrote before it heard of it', async () => {
    markUntrusted(localStorage, 'u1');
    await signOut({ ...deps([]), waitForTabs: async () => localStorage.setItem('lem.look.v1', '{}') }, 's1');
    expect(left()).toEqual(['lem.lock-outs.v1']);
  });

  it('a session that ended by itself: the next visit clears, and has the apps cleared', () => {
    keep();
    markUntrusted(localStorage, 'u1');
    forgetEnded(localStorage);
    expect(left()).toEqual([CLEAR_KEY, 'lem.lock-outs.v1']);
    expect(pendingClears(localStorage)).toEqual([{ user_id: 'u1', core: A }]);
  });

  it('what is there to say of own tabs, and the flags of Lock, stay', () => {
    for (const k of [OPENED_KEY, DELEGATED_KEY, 'lem.lock.v1:u1']) localStorage.setItem(k, '1');
    markUntrusted(localStorage, 'u1');
    forgetEnded(localStorage);
    expect(left()).toEqual([DELEGATED_KEY, OPENED_KEY, 'lem.lock-outs.v1', 'lem.lock.v1:u1'].sort());
  });

  it('a trusted one keeps the look of its terminals, and an ended session clears nothing', async () => {
    keep();
    markUntrusted(localStorage, 'u1');
    markTrusted(localStorage);
    const before = left();
    forgetEnded(localStorage);
    expect(left()).toEqual(before);
    await signOut(deps([]), 's1');
    expect(left()).toContain('lem.look.v1');
  });
});

describe('sign-out', () => {
  it('removes the account keys this browser keeps, and on a resumed sign-out too', async () => {
    for (const run of [() => signOut(deps([]), 's1'), () => resumeSignOut(deps([]))]) {
      const idb = new FakeIdb();
      vi.stubGlobal('indexedDB', idb.asFactory());
      try {
        await new AccountStore({ cpOrigin: 'https://app.lem.test', id: 'u1' }).load();
        expect(idb.dbs.has(NAMES_DB)).toBe(true);
        // A sign-out another tab began: resumed from its marker.
        localStorage.setItem(LOGOUT_KEY, '{}');
        await run();
        expect(idb.dbs.has(NAMES_DB)).toBe(false);
      } finally {
        vi.unstubAllGlobals();
      }
    }
  });

  it('removes the account keys before it waits for other tabs, and what one wrote meanwhile', async () => {
    const idb = new FakeIdb();
    vi.stubGlobal('indexedDB', idb.asFactory());
    try {
      const store = new AccountStore({ cpOrigin: 'https://app.lem.test', id: 'u1' });
      await store.load();
      let gone = false;
      const waitForTabs = async () => {
        await vi.waitFor(() => expect(idb.dbs.has(NAMES_DB)).toBe(false));
        gone = true;
        await store.load();
      };
      await signOut({ ...deps([]), waitForTabs }, 's1');
      expect(gone).toBe(true);
      expect(idb.dbs.has(NAMES_DB)).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('marker first, logout first, then teardown, the lock wait and clearing; both markers gone', async () => {
    recordOrigin(localStorage, { user_id: 'u1', core: A });
    recordOrigin(localStorage, { user_id: 'u1', core: B });
    const log: string[] = [];
    expect(await signOut(deps(log), 's1')).toEqual({ kind: 'done' });
    expect(log.slice(0, 4)).toEqual(['logout(marker=true)', 'broadcast', 'teardown', 'locks']);
    expect(log.slice(4).sort()).toEqual(['clear:a', 'clear:b']);
    expect(hasPendingLogout(localStorage)).toBe(false);
    expect(pendingClears(localStorage)).toEqual([]);
    expect(localStorage.getItem(ORIGINS_KEY)).toBeNull();
  });

  it('the workspace state of every user (the rail) is removed at sign-out, before anything is awaited', async () => {
    localStorage.setItem(railKey('u1'), 'hidden');
    localStorage.setItem(railKey('u2'), 'hidden');
    localStorage.setItem('lem.other', 'kept');
    const log: string[] = [];
    const done = signOut(deps(log), 's1');
    expect(Object.keys(localStorage).filter((k) => k.startsWith(WORKSPACE_KEY))).toEqual([]);
    // Another tab writes before it hears the broadcast: removed at the end too.
    localStorage.setItem(railKey('u1'), 'hidden');
    await done;
    expect(Object.keys(localStorage).filter((k) => k.startsWith(WORKSPACE_KEY))).toEqual([]);
    expect(localStorage.getItem('lem.other')).toBe('kept');
  });

  it('a pass of Lock counts for nothing from the first moment, and what this browser knows of a lock stays', async () => {
    setFlag('u1', 'on');
    const before = signOuts();
    const done = signOut(deps([]), 's1');
    expect(signOuts()).not.toBe(before);
    const during = signOuts();
    await done;
    // Again at the end: a touch may have ended in another tab before it heard.
    expect(signOuts()).not.toBe(during);
    expect(flagOf('u1')).toBe('on');
  });

  it('leaves nothing of Lock where the person does not trust the browser, but a Change that may not have arrived', async () => {
    const bytes = new Uint8Array(32).fill(1);
    const chain = { account: 'u1', lockId: bytes, first: bytes, genesis: bytes, changes: [] };
    const me: Me = {
      key: {} as CryptoKey,
      browserKey: bytes,
      pass: bytes,
      outs: signOuts(),
      session: 'sd_1',
    };
    const machine = (account: string) =>
      ({ account, machineId: 'mch_1', machineKey: bytes, keyVersion: 1, state: 'locked', at: 0 }) as never;
    for (const waiting of [false, true]) {
      localStorage.clear();
      vi.stubGlobal('indexedDB', new FakeIdb().asFactory());
      try {
        const store = new IdbLockStore();
        for (const u of ['u1', 'u2']) setFlag(u, 'on');
        await store.keepChain(chain);
        await store.keepMachine(machine('u1'));
        await store.keepMachine(machine('u2'));
        await store.keepMe('u1', me, chain);
        writeNote('u1', '{}');
        keepOffAt(bytes, 1);
        if (waiting)
          expect(await store.keepPending('u1', bytes, { lockId: bytes, changes: [] })).toBe('kept');
        noteTrust('u1', { is: 'short', session: 'sd_1', asked: 1, endsAt: 2_000_000_000 });
        await signOut(deps([]), 's1');
        expect(await store.me('u1')).toBeNull();
        expect(await store.chain('u1')).toEqual(waiting ? chain : null);
        expect(await store.pending('u1')).toEqual(waiting ? bytes : null);
        expect(await store.machines('u1')).toHaveLength(waiting ? 1 : 0);
        expect(flagOf('u1')).toBe(waiting ? 'on' : null);
        expect(readNote('u1')).toBe(waiting ? '{}' : null);
        expect(offAt(bytes)).toBe(waiting ? 1 : null);
        expect(await store.machines('u2'), 'another account’s').toHaveLength(1);
        expect(flagOf('u2')).toBe('on');
      } finally {
        vi.unstubAllGlobals();
      }
    }
  });

  it('a session that ended by itself takes no pass away; a sign-out finished on a later load does', async () => {
    const before = signOuts();
    await resumeSignOut(deps([], { session: { kind: 'none' } }));
    expect(signOuts()).toBe(before);
    await signOut(deps([], { status: null }), 's1');
    const signedOut = signOuts();
    await resumeSignOut(deps([], { status: 204 }));
    expect(signOuts()).not.toBe(signedOut);
  });

  it('a sign-out finished on a later load removes the workspace state', async () => {
    await signOut(deps([], { status: null }), 's1');
    localStorage.setItem(railKey('u1'), 'hidden');
    expect((await resumeSignOut(deps([], { status: 204 }))).signedOut).toBe(true);
    expect(localStorage.getItem(railKey('u1'))).toBeNull();
  });

  it('the logout is sent before anything is awaited (a tab closed at 100 ms has still revoked)', () => {
    const log: string[] = [];
    void signOut(deps(log), 's1');
    expect(log[0]).toBe('logout(marker=true)');
  });

  it('a failed logout keeps its marker, and the next load retries it for the same session', async () => {
    expect(await signOut(deps([], { status: 503 }), 's1')).toEqual({ kind: 'pending', status: 503 });
    expect(hasPendingLogout(localStorage), 'a failed logout was forgotten').toBe(true);
    const again: string[] = [];
    expect(await resumeSignOut(deps(again, { status: null }))).toEqual({
      signedOut: true,
      outcome: { kind: 'pending', status: null },
    });
    expect(again.slice(0, 2)).toEqual(['me', 'logout(marker=true)']);
    const third: string[] = [];
    expect((await resumeSignOut(deps(third, { status: 204 }))).outcome).toEqual({ kind: 'done' });
    expect(hasPendingLogout(localStorage)).toBe(false);
  });

  it('a pending logout never ends a newer session: another session drops the marker, nothing sent', async () => {
    await signOut(deps([], { status: 503 }), 's1');
    const log: string[] = [];
    const r = await resumeSignOut(deps(log, { session: { kind: 'session', id: 's2' } }));
    expect(logouts(log), 'the logout was sent with the newer session').toBe(0);
    expect(r).toEqual({ signedOut: false, outcome: { kind: 'other-session' } });
    expect(hasPendingLogout(localStorage)).toBe(false);
  });

  it('every logout names the session it is for; a 409 (the cookie names another) drops the marker', async () => {
    sessions.length = 0;
    expect(await signOut(deps([], { status: 503 }), 's1')).toEqual({ kind: 'pending', status: 503 });
    const log: string[] = [];
    // /v1/me could not answer, so the retry goes ahead, bound to s1.
    const r = await resumeSignOut(deps(log, { status: 409, session: { kind: 'unknown' } }));
    expect(sessions, 'a logout left unbound').toEqual(['s1', 's1']);
    expect(r).toEqual({ signedOut: false, outcome: { kind: 'other-session' } });
    expect(hasPendingLogout(localStorage)).toBe(false);
  });

  it('no session left in this browser: the marker goes, nothing sent', async () => {
    await signOut(deps([], { status: 503 }), 's1');
    const log: string[] = [];
    expect((await resumeSignOut(deps(log, { session: { kind: 'none' } }))).outcome).toEqual({ kind: 'done' });
    expect(logouts(log)).toBe(0);
    expect(hasPendingLogout(localStorage)).toBe(false);
  });

  it(`retries are bounded: ${MAX_LOGOUT_ATTEMPTS} attempts, then given up with the last status`, async () => {
    await signOut(deps([], { status: 503 }), 's1');
    for (let i = 2; i < MAX_LOGOUT_ATTEMPTS; i++) {
      expect((await resumeSignOut(deps([], { status: 503 }))).outcome.kind).toBe('pending');
    }
    const last = await resumeSignOut(deps([], { status: 503 }));
    expect(last.outcome).toEqual({ kind: 'gave-up', status: 503, attempts: MAX_LOGOUT_ATTEMPTS });
    expect(hasPendingLogout(localStorage), 'the dashboard stays signed out forever').toBe(false);
  });

  it('a final 4xx gives up at once; 408 and 429 are retried; 401 means already gone', async () => {
    expect(await signOut(deps([], { status: 404 }), 's1')).toEqual({
      kind: 'gave-up',
      status: 404,
      attempts: 1,
    });
    expect(hasPendingLogout(localStorage)).toBe(false);
    for (const s of [408, 429]) {
      expect((await signOut(deps([], { status: s }), 's1')).kind).toBe('pending');
      localStorage.clear();
    }
    expect(await signOut(deps([], { status: 401 }), 's1')).toEqual({ kind: 'done' });
  });

  it('a CP that names no session: the retry goes ahead (the user asked to sign out)', async () => {
    await signOut(deps([], { status: 503 }), null);
    const log: string[] = [];
    await resumeSignOut(deps(log, { session: { kind: 'session', id: null } }));
    expect(logouts(log)).toBe(1);
  });

  it('resuming never clears: clears are the caller’s, in the background', async () => {
    recordOrigin(localStorage, { user_id: 'u1', core: A });
    await signOut(deps([], { clearable: () => false }), 's1');
    const log: string[] = [];
    await resumeSignOut(deps(log));
    expect(
      log.filter((l) => l.startsWith('clear')),
      'a load waited on a clear',
    ).toEqual([]);
  });

  it('a failed clear stays pending and is retried without logging anyone out', async () => {
    recordOrigin(localStorage, { user_id: 'u1', core: A });
    recordOrigin(localStorage, { user_id: 'u1', core: B });
    const clock = { t: 1_000_000 };
    await signOut(deps([], { clearable: (e) => e.core === A, clock }), 's1');
    expect(pendingClears(localStorage)).toEqual([{ user_id: 'u1', core: B }]);
    const log: string[] = [];
    clock.t += 31_000;
    await clearPending(deps(log, { clock }));
    expect(log, 'a pending clear logged the new session out').toEqual(['clear:b']);
    expect(localStorage.getItem(CLEAR_KEY)).toBeNull();
    expect(localStorage.getItem(BACKOFF_KEY)).toBeNull();
  });

  it('an origin that keeps failing backs off across loads: 30 s, then doubling', async () => {
    recordOrigin(localStorage, { user_id: 'u1', core: A });
    const clock = { t: 1_000_000 };
    await signOut(deps([], { clearable: () => false, clock }), 's1');
    const tries = async () => {
      const log: string[] = [];
      await clearPending(deps(log, { clearable: () => false, clock }));
      return log.length;
    };
    expect(await tries(), 'within 30 s of the failure').toBe(0);
    clock.t += 30_000;
    expect(await tries()).toBe(1);
    clock.t += 59_000;
    expect(await tries(), 'the second wait is 60 s').toBe(0);
    clock.t += 1_000;
    expect(await tries()).toBe(1);
    // A forced run (a sign-out) ignores the wait.
    const log: string[] = [];
    await clearPending(deps(log, { clearable: () => false, clock }), { force: true });
    expect(log).toEqual(['clear:a']);
  });

  it(`clears run ${CLEAR_PARALLEL} at a time`, async () => {
    for (const core of [A, B, C]) recordOrigin(localStorage, { user_id: 'u1', core });
    await signOut(deps([], { clearable: () => false }), 's1');
    let open = 0;
    let most = 0;
    const d = deps([]);
    d.clearOrigin = async () => {
      open++;
      most = Math.max(most, open);
      await new Promise((r) => setTimeout(r, 10));
      open--;
      return true;
    };
    await clearPending(d, { force: true });
    expect(most).toBe(CLEAR_PARALLEL);
    expect(pendingClears(localStorage)).toEqual([]);
  });

  it('a signed-out page keeps clearing what is left: 1 s, then doubling to 30 s, until none is left', async () => {
    vi.useFakeTimers();
    try {
      recordOrigin(localStorage, { user_id: 'u1', core: A });
      recordOrigin(localStorage, { user_id: 'u1', core: B });
      const clock = { t: 1_000_000 };
      // Something outside Lem holds A open (as Firefox can): it fails until released.
      let held = true;
      await signOut(deps([], { clearable: (e) => e.core === B, clock }), 's1');
      expect(pendingClears(localStorage)).toEqual([{ user_id: 'u1', core: A }]);
      const backoff = localStorage.getItem(BACKOFF_KEY);
      const log: string[] = [];
      const seen: number[] = [];
      const { stop } = keepClearing(deps(log, { clearable: () => !held, clock }), (n) => seen.push(n));
      const tries = () => log.filter((l) => l.startsWith('clear')).length;
      await vi.advanceTimersByTimeAsync(999);
      expect(tries()).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(tries()).toBe(1);
      await vi.advanceTimersByTimeAsync(2000);
      expect(tries()).toBe(2);
      await vi.advanceTimersByTimeAsync(4000 + 8000 + 16_000 + 30_000 + 30_000);
      expect(tries(), 'the wait doubles, at most 30 s').toBe(7);
      expect(seen).toEqual([1, 1, 1, 1, 1, 1, 1]);
      expect(
        localStorage.getItem(BACKOFF_KEY),
        'the across-loads backoff is left as the sign-out set it',
      ).toBe(backoff);
      held = false;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(tries()).toBe(8);
      expect(seen.at(-1)).toBe(0);
      expect(pendingClears(localStorage)).toEqual([]);
      expect(localStorage.getItem(BACKOFF_KEY)).toBeNull();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(tries(), 'nothing left: it stops').toBe(8);
      expect(logouts(log), 'retrying a clear logged someone out').toBe(0);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keepClearing does nothing with nothing pending, and stops when told', async () => {
    vi.useFakeTimers();
    try {
      const log: string[] = [];
      keepClearing(deps(log), () => log.push('pending'));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(log).toEqual([]);
      recordOrigin(localStorage, { user_id: 'u1', core: A });
      await signOut(deps([], { clearable: () => false }), 's1');
      const { stop } = keepClearing(deps(log, { clearable: () => false }), () => {});
      await vi.advanceTimersByTimeAsync(1000);
      stop();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(log).toEqual(['clear:a']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('an origin its user opened again during a pass is not cleared', async () => {
    for (const core of [A, B, C]) recordOrigin(localStorage, { user_id: 'u1', core });
    await signOut(deps([], { clearable: () => false }), 's1');
    expect(pendingClears(localStorage).length).toBe(3);
    const log: string[] = [];
    const d = deps(log);
    // While A and B clear (2 at a time), the user opens C again in another tab.
    d.clearOrigin = async (e) => {
      log.push(`clear:${e.core[0]}`);
      if (e.core === A) unpend(localStorage, { user_id: 'u1', core: C });
      await Promise.resolve();
      return true;
    };
    await clearPending(d, { force: true, backoff: false });
    expect(log.sort(), 'a reopened origin was wiped').toEqual(['clear:a', 'clear:b']);
    expect(pendingClears(localStorage)).toEqual([]);
  });

  it('the loop skips a pass while any tab holds frames', async () => {
    vi.useFakeTimers();
    try {
      recordOrigin(localStorage, { user_id: 'u1', core: A });
      await signOut(deps([], { clearable: () => false }), 's1');
      const log: string[] = [];
      let frames = true;
      const seen: number[] = [];
      const d = {
        ...deps(log),
        whenNoFrames: async (pass: () => Promise<void>) => {
          if (frames) return false;
          await pass();
          return true;
        },
      };
      const { stop } = keepClearing(d, (n) => seen.push(n));
      await vi.advanceTimersByTimeAsync(1000 + 2000 + 4000);
      expect(log, 'a pass ran while another tab had frames').toEqual([]);
      expect(seen, 'still pending, and said so').toEqual([1, 1, 1]);
      frames = false;
      await vi.advanceTimersByTimeAsync(8000);
      expect(log).toEqual(['clear:a']);
      expect(seen.at(-1)).toBe(0);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('an entry added after the loop went idle starts it again', async () => {
    vi.useFakeTimers();
    try {
      const log: string[] = [];
      const seen: number[] = [];
      const loop = keepClearing(deps(log), (n) => seen.push(n));
      await vi.advanceTimersByTimeAsync(5000);
      expect(log).toEqual([]);
      // Another tab signs out and its clear fails: the entry arrives by storage event.
      recordOrigin(localStorage, { user_id: 'u1', core: B });
      await signOut(deps([], { clearable: () => false }), 's2');
      loop.kick();
      loop.kick(); // a second event while armed: still one pass
      await vi.advanceTimersByTimeAsync(1000);
      expect(log, 'restarted, from 1 s').toEqual(['clear:b']);
      expect(seen).toEqual([0]);
      loop.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a pass that throws does not end the loop; stop during a pass reports nothing after', async () => {
    vi.useFakeTimers();
    try {
      recordOrigin(localStorage, { user_id: 'u1', core: A });
      await signOut(deps([], { clearable: () => false }), 's1');
      const log: string[] = [];
      const seen: number[] = [];
      let throws = true;
      let release: () => void = () => {};
      const d = {
        ...deps(log),
        whenNoFrames: async (pass: () => Promise<void>) => {
          if (throws) {
            throws = false;
            throw new Error('storage');
          }
          await new Promise<void>((r) => (release = r));
          await pass();
          return true;
        },
      };
      const loop = keepClearing(d, (n) => seen.push(n));
      await vi.advanceTimersByTimeAsync(1000);
      expect(seen, 'the throwing pass still reports, and the loop goes on').toEqual([1]);
      await vi.advanceTimersByTimeAsync(2000);
      loop.stop(); // the second pass is in flight
      release();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(seen, 'nothing reported after stop').toEqual([1]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sign-out clears a batch only while no tab holds frames; a skipped one stays pending', async () => {
    for (const core of [A, B, C]) recordOrigin(localStorage, { user_id: 'u1', core });
    const log: string[] = [];
    const gated: string[][] = [];
    const d = deps(log);
    let calls = 0;
    // The first batch finds no frames; a tab still holds them for the second.
    d.whenNoFrames = async (run) => {
      calls++;
      if (calls > 1) return false;
      gated.push(['batch']);
      await run();
      return true;
    };
    await signOut(d, 's1');
    expect(
      log.filter((l) => l.startsWith('clear')).sort(),
      'one batch of CLEAR_PARALLEL, under the gate',
    ).toEqual(['clear:a', 'clear:b']);
    expect(calls, 'the gate is taken per batch, not for the whole pass').toBe(2);
    expect(pendingClears(localStorage), 'a skipped origin was dropped').toEqual([{ user_id: 'u1', core: C }]);
    expect(localStorage.getItem(BACKOFF_KEY), 'a skipped batch was not tried, so no backoff').toBeNull();
  });

  it("another user's entries are cleared before this user is let in: put off or not, recorded or pending, and this user's stay", async () => {
    recordOrigin(localStorage, { user_id: 'u1', core: A });
    await signOut(deps([], { clearable: () => false }), 's1');
    expect(localStorage.getItem(BACKOFF_KEY), 'precondition: the next try is put off').not.toBeNull();
    recordOrigin(localStorage, { user_id: 'u3', core: B });
    recordOrigin(localStorage, { user_id: 'u2', core: C });
    const log: string[] = [];
    await clearOthers(deps(log), 'u2');
    expect(log.sort()).toEqual(['clear:a', 'clear:b']);
    expect(pendingClears(localStorage)).toEqual([]);
    expect(readOrigins(localStorage)).toEqual([{ user_id: 'u2', core: C }]);
  });

  it("another user's origin that will not clear is tried again while this user's page is there, and this user's own is not", async () => {
    vi.useFakeTimers();
    try {
      recordOrigin(localStorage, { user_id: 'u1', core: A });
      recordOrigin(localStorage, { user_id: 'u2', core: B });
      await signOut(deps([], { clearable: () => false }), 's1');
      const log: string[] = [];
      let held = true;
      const page = new AbortController();
      const d = deps(log, { clearable: () => !held });
      await clearOthers(d, 'u2');
      keepClearingOthers(d, 'u2', page.signal);
      await vi.advanceTimersByTimeAsync(1000);
      expect(log).toEqual(['clear:a', 'clear:a']);
      held = false;
      await vi.advanceTimersByTimeAsync(2000);
      expect(pendingClears(localStorage)).toEqual([{ user_id: 'u2', core: B }]);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(log, 'nothing left of another user: it stops').toEqual(['clear:a', 'clear:a', 'clear:a']);
    } finally {
      vi.useRealTimers();
    }
  });

  it("no try for another user outlives this user's page", async () => {
    vi.useFakeTimers();
    try {
      recordOrigin(localStorage, { user_id: 'u1', core: A });
      await signOut(deps([], { clearable: () => false }), 's1');
      const log: string[] = [];
      const page = new AbortController();
      keepClearingOthers(deps(log), 'u2', page.signal);
      page.abort();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(log).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a load clears its own user's entries, and a signed-out one anybody's, only without frames", async () => {
    recordOrigin(localStorage, { user_id: 'u2', core: B });
    await signOut(deps([], { clearable: () => false }), 's1');
    const framesHeld = async () => false;
    for (const user of ['u2', null]) {
      localStorage.removeItem(BACKOFF_KEY);
      const log: string[] = [];
      await clearOnLoad(deps(log, { clearable: () => false }), user, framesHeld);
      expect(log).toEqual([]);
      await clearOnLoad(deps(log, { clearable: () => false }), user, async (run) => {
        await run();
        return true;
      });
      expect(log).toEqual(['clear:b']);
    }
  });

  it('the same user opening a pending origin again takes it off the list', async () => {
    recordOrigin(localStorage, { user_id: 'u1', core: A });
    await signOut(deps([], { clearable: () => false }), 's1');
    expect(pendingClears(localStorage).length).toBe(1);
    unpend(localStorage, { user_id: 'u1', core: A });
    expect(pendingClears(localStorage)).toEqual([]);
    expect(localStorage.getItem(BACKOFF_KEY)).toBeNull();
  });

  it('nothing pending: a load does nothing', async () => {
    const log: string[] = [];
    expect(await resumeSignOut(deps(log))).toEqual({ signedOut: false, outcome: { kind: 'none' } });
    expect(log).toEqual([]);
  });

  it('a corrupt bookkeeping entry is ignored, never trusted', () => {
    localStorage.setItem(
      ORIGINS_KEY,
      JSON.stringify([{ user_id: 'u', core: 'NOT-A-CORE' }, 5, null, { user_id: 'u', core: A }]),
    );
    expect(readOrigins(localStorage)).toEqual([{ user_id: 'u', core: A }]);
  });
});
