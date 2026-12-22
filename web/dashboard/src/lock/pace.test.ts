// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProblemError } from '@/api/client';
import type { Timers } from '@/api/operations';
import type { MachineSummary } from '@/api/types';
import {
  FakeAuthenticator,
  FakeControlPlane,
  LockedMachine,
  lockPage,
  MemoryLockStore,
  memoryStorage,
} from '@/test-lock';
import type { KeeperDeps } from './keeper';
import { Pace } from './pace';
import { LockStop } from './stop';

// Both clocks move only when a test says so.
class Clock {
  now = 1_800_000_000;
  private readonly due = new Map<object, { at: number; fn: () => void }>();
  readonly timers: Timers = {
    set: (fn, ms) => {
      const t = {};
      this.due.set(t, { at: this.now + ms / 1000, fn });
      return t;
    },
    clear: (t) => void this.due.delete(t as object),
  };
  pass(s: number): void {
    this.now += s;
    for (const [t, d] of [...this.due]) if (d.at <= this.now && this.due.delete(t)) d.fn();
  }
}

const settle = () => new Promise((r) => setTimeout(r, 30));
const stop = (p: Promise<unknown>) =>
  p.then(
    () => 'nothing',
    (e: unknown) => (e instanceof LockStop ? e.what : String(e)),
  );
const limited = () =>
  new ProblemError({ type: 'about:blank', title: 'Too many requests', status: 429, code: 'rate_limited' });

describe('room for requests', () => {
  const setup = () => {
    const c = new Clock();
    const p = new Pace(() => c.now, c.timers);
    const got: string[] = [];
    const want = (level: 'press' | 'page', cost: number, name: string) =>
      void p.room(level, cost).then(
        () => got.push(name),
        () => got.push(`no ${name}`),
      );
    return { c, p, got, want };
  };

  it('is kept for the person by what the page does by itself, and for the next press by a press', async () => {
    const { c, p, got, want } = setup();
    p.count(20);
    want('page', 1, 'page');
    want('press', 30, 'press');
    want('press', 1, 'next');
    await settle();
    expect(got).toEqual(['press']);
    c.pass(59);
    await settle();
    expect(got).toEqual(['press']);
    c.pass(1);
    await settle();
    expect(got).toEqual(['press', 'next']);
  });

  it('is given back once', async () => {
    const { p, got, want } = setup();
    const back = await p.room('press', 50);
    want('press', 50, 'second');
    want('press', 50, 'third');
    await settle();
    expect(got).toEqual([]);
    back();
    back();
    await settle();
    expect(got).toEqual(['second']);
  });

  it('is there for one that wants more than all of it', async () => {
    const { got, want } = setup();
    want('page', 99, 'all');
    await settle();
    expect(got).toEqual(['all']);
  });

  it('is nowhere for a minute once the control plane refused one, and nothing is sent', async () => {
    const { c, p, got, want } = setup();
    expect(p.refused().what).toBe('busy');
    expect(await stop(p.slot())).toBe('busy');
    want('press', 1, 'press');
    c.pass(59);
    await settle();
    expect(got).toEqual([]);
    c.pass(1);
    await settle();
    expect(got).toEqual(['press']);
    expect(await stop(p.slot())).toBe('nothing');
  });

  it('ends for whoever is let through at a number that all of them share', async () => {
    const { c, p, got, want } = setup();
    p.count(20);
    want('press', 30, 'press');
    await settle();
    let gone = 0;
    for (let i = 0; i < 40; i++) void p.slot().then(() => gone++);
    await settle();
    expect(gone).toBe(34);
    // A terminal started meanwhile is not held back, and counts.
    c.pass(30);
    p.count(3);
    c.pass(30);
    await settle();
    expect(gone).toBe(40);
    void p.slot(49).then(() => got.push('late'));
    await settle();
    expect(got).toEqual(['press']);
    c.pass(30);
    await settle();
    expect(got).toEqual(['press']);
    c.pass(30);
    await settle();
    expect(got).toEqual(['press', 'late']);
  });

  it('is refused to those who wait when the control plane says that it takes no more', async () => {
    const { p } = setup();
    p.count(54);
    const waiting = stop(p.slot());
    p.refused();
    expect(await waiting).toBe('busy');
  });

  it('is not waited for where the clock is set back', () => {
    const { c, p } = setup();
    p.refused();
    c.now -= 3600;
    expect(p.busy).toBe(false);
  });

  it('is not waited for any more by a page that closed', async () => {
    const { c, p, got, want } = setup();
    p.count(50);
    const slot = stop(p.slot(5));
    want('press', 1, 'press');
    p.close();
    want('press', 1, 'late');
    c.pass(60);
    await settle();
    expect(got.sort()).toEqual(['no late', 'no press']);
    expect(await slot).toBe('refused');
  });
});

describe('the control plane takes 60 requests a minute', () => {
  let c: Clock;
  beforeEach(() => {
    vi.stubGlobal('localStorage', memoryStorage());
    c = new Clock();
  });

  // Refuses as the real one does, Lock's requests and the operations' together.
  async function world(n: number) {
    const ids = Array.from({ length: n }, (_, i) => `mch_${i + 1}`);
    const machines = await Promise.all(ids.map((id) => LockedMachine.make(id)));
    const cp = new FakeControlPlane(machines, () => c.now);
    const at: number[] = [];
    let refusals = 0;
    // Also by what else the person does.
    const spend = (k: number) => at.push(...Array.from({ length: k }, () => c.now));
    const take = (k = 1) => {
      if (at.filter((t) => c.now - t < 60).length + k > 60) {
        refusals++;
        return false;
      }
      spend(k);
      return true;
    };
    const api: KeeperDeps['api'] = {
      createLock: (q) => (take() ? cp.api.createLock(q) : Promise.reject(limited())),
    };
    const store = new MemoryLockStore();
    const page = () => lockPage(cp, { store, clock: () => c.now, timers: c.timers, api, take });
    const all = ids.map((machine_id) => ({ machine_id, online: true })) as MachineSummary[];
    return { cp, machines, lock: page(), page, all, at, spend, refusals: () => refusals };
  }
  const go = (again: () => void) => again();
  // Lets time go on for as long as it is waited for.
  async function until<T>(p: Promise<T>, most = 400): Promise<{ out: T; took: number }> {
    let done = false;
    const from = c.now;
    void p.then(
      () => (done = true),
      () => (done = true),
    );
    // Machines answer at once, but not in no time.
    const quiet = async () => {
      for (let i = 0; i < 10 && !done; i++) await settle();
    };
    await quiet();
    while (!done && c.now - from < most) {
      c.pass(5);
      await quiet();
    }
    if (!done) throw new Error('still waiting');
    return { out: await p, took: c.now - from };
  }

  it('and turning Lock on takes six for each machine', async () => {
    const { lock, all, at, refusals } = await world(3);
    expect(await lock.look(all)).toBe('none');
    const { out } = await until(lock.turnOn(new FakeAuthenticator(), 'Lem', all, go));
    expect(out).toMatchObject({ locked: ['mch_1', 'mch_2', 'mch_3'], notLocked: [] });
    expect(at).toHaveLength(18);
    expect(refusals()).toBe(0);
  });

  it('so twenty machines are locked over minutes, none left out, and a terminal starts meanwhile', async () => {
    const { lock, all, at, refusals } = await world(20);
    expect(await lock.look(all)).toBe('none');
    const { out, took } = await until(lock.turnOn(new FakeAuthenticator(), 'Lem', all, go));
    expect(out).toMatchObject({ notLocked: [] });
    expect(refusals()).toBe(0);
    expect(took).toBeLessThanOrEqual(240);
    for (const t of at) expect(at.filter((x) => x >= t && x < t + 60).length).toBeLessThanOrEqual(50);
  }, 60_000);

  it('so Lock goes on, off and on again at three machines with no wait at all', async () => {
    const { lock, all, at, refusals } = await world(3);
    const opened = () => lock.look(all, true);
    const phone = new FakeAuthenticator();
    // The clock stands still all through: whoever waited for room would never get it.
    await opened();
    expect(await lock.look(all)).toBe('none');
    expect(await lock.turnOn(phone, 'Lem', all, go)).toMatchObject({ notLocked: [] });
    await opened();
    expect(await lock.look(all)).toBe('locked');
    expect(await lock.change({ off: true }, phone, all)).toBe('done');
    await opened();
    expect(await lock.look(all)).toBe('none');
    expect(await lock.turnOn(new FakeAuthenticator(), 'Lem', all, go)).toMatchObject({ notLocked: [] });
    expect(refusals()).toBe(0);
    expect(at.length).toBeLessThanOrEqual(50);
  }, 20_000);

  it('so nothing Lock does at once at twenty machines keeps a terminal from being started', async () => {
    const { cp, lock, page, all, at, refusals, spend } = await world(20);
    const phone = new FakeAuthenticator();
    await until(lock.turnOn(phone, 'Lem', all, go));
    c.pass(60);
    // A Change that reaches nobody, so that the page has something to hand to all of them.
    cp.drop = (q) => q.request.length > 92;
    await until(lock.change({ signOut: true }, phone, all));
    cp.drop = () => false;
    const next = page();
    await vi.waitFor(() => expect(next.view.kept).toBe('known'));
    c.pass(60);
    at.length = 0;
    // A terminal takes a secret and an operation, whatever is on its way.
    let terminals = 0;
    const terminal = async (id: string) => {
      await next.secret(id, new Uint8Array(65)).catch(() => {});
      await next.operation(id, { requestHash: new Uint8Array(32), key: 'k', notAfter: 1 }).catch(() => {});
      expect(at.filter((t) => c.now - t < 60).length + 2).toBeLessThanOrEqual(60);
      spend(2);
      terminals++;
    };
    // The page by itself, a screen that opens, a press, and what waits for a Change, all together.
    next.online(all);
    const work = [
      next.look(all, true),
      next.look(all),
      next.unlock(phone).then(() => next.change({ signOut: true }, phone, all)),
      ...all.map((m) => next.taken(m.machine_id)),
      ...all.map((m) => next.heed(m.machine_id, 'pass_required')),
    ].map((p) => p.catch(() => {}));
    let most = 0;
    for (let s = 0; s < 300; s += 5) {
      await settle();
      if (s % 20 === 0) await terminal(`mch_${(s % 19) + 1}`);
      most = Math.max(most, at.filter((t) => c.now - t < 60).length);
      c.pass(5);
    }
    await Promise.all(work);
    expect(terminals).toBe(15);
    expect(refusals()).toBe(0);
    // The allowance was used, and never up.
    expect(most).toBeGreaterThan(50);
    expect(most).toBeLessThanOrEqual(56);
  }, 120_000);

  it('and holds with a page that also asks each machine twice, as one that shares does', async () => {
    const { lock, all, at, refusals } = await world(20);
    expect(await lock.look(all)).toBe('none');
    const each = () => Promise.all(all.map((m) => lock.taken(m.machine_id)));
    // Once as soon as there is a lock, and once when it is on.
    let first: Promise<unknown> | null = null;
    lock.subscribe(() => {
      // Which finds machines that are not locked yet.
      if (lock.view.state === 'open') first ??= each().catch(() => {});
    });
    const { out, took } = await until(lock.turnOn(new FakeAuthenticator(), 'Lem', all, go));
    expect(out).toMatchObject({ notLocked: [] });
    await until(Promise.all([first, each()]));
    expect(at).toHaveLength(8 * 20);
    expect(refusals()).toBe(0);
    expect(took).toBeLessThanOrEqual(300);
    for (const t of at) expect(at.filter((x) => x >= t && x < t + 60).length).toBeLessThanOrEqual(50);
  }, 90_000);

  it('so machines that met the limit all the same are locked once it takes more', async () => {
    const { lock, all, spend, refusals } = await world(3);
    expect(await lock.look(all)).toBe('none');
    spend(50);
    const { out } = await until(lock.turnOn(new FakeAuthenticator(), 'Lem', all, go));
    expect(out).toMatchObject({ notLocked: [] });
    expect(refusals()).toBeGreaterThan(0);
  }, 60_000);

  it.each([
    ['its start', 57],
    ['the endorsement after it', 55],
  ])(
    'so a machine is locked in full though %s was the one too many',
    async (_, before) => {
      const { lock, machines, all, spend, refusals } = await world(1);
      expect(await lock.look(all)).toBe('none');
      spend(before);
      const { out } = await until(lock.turnOn(new FakeAuthenticator(), 'Lem', all, go));
      expect(refusals()).toBeGreaterThan(0);
      expect(out).toMatchObject({ locked: ['mch_1'], notLocked: [] });
      expect(machines[0]?.endorsement).not.toBeNull();
    },
    60_000,
  );

  it('so a machine that came back is asked by the page once there is room, and once', async () => {
    const { cp, lock, all, at } = await world(2);
    const late = cp.machines.get('mch_2');
    if (late === undefined) throw new Error('no machine');
    cp.machines.delete('mch_2');
    await until(lock.turnOn(new FakeAuthenticator(), 'Lem', all.slice(0, 1), go));
    c.pass(120);
    cp.machines.set('mch_2', late);
    lock['pace'].count(20);
    const was = at.length;
    lock.online(all);
    lock.online(all);
    await settle();
    expect(at).toHaveLength(was);
    c.pass(60);
    await settle();
    await settle();
    expect(at).toHaveLength(was + 1);
    expect(lock.view.machines.get('mch_2')?.stands).toBe('key');
  }, 20_000);

  it('and past them a press is told to try again, while no machine stands otherwise', async () => {
    const { lock, all, spend } = await world(1);
    const phone = new FakeAuthenticator();
    await until(lock.turnOn(phone, 'Lem', all, go));
    const before = lock.view.machines.get('mch_1');
    expect(before).toMatchObject({ stands: 'locked', reached: true });
    spend(60);
    expect(await stop(lock.look(all))).toBe('busy');
    // At once, and not after a minute.
    expect(await stop(lock.look(all))).toBe('busy');
    expect(await stop(lock.change({ signOut: true }, phone, all))).toBe('busy');
    expect(lock.view.machines.get('mch_1')).toEqual(before);
  });

  it('and unlocking past them says so, without a dialog', async () => {
    const { lock, page, all, spend } = await world(1);
    const phone = new FakeAuthenticator();
    await until(lock.turnOn(phone, 'Lem', all, go));
    const { touches } = phone;
    const next = page();
    spend(60);
    expect(await stop(next.unlock(phone))).toBe('busy');
    expect(phone.touches).toBe(touches);
  });

  it('so what the page asks by itself waits, is asked once, and holds up no press', async () => {
    const { lock, page, all, at } = await world(4);
    await until(lock.turnOn(new FakeAuthenticator(), 'Lem', all, go));
    lock.close();
    c.pass(120);
    const next = page();
    next['pace'].count(20);
    const was = at.length;
    const quiet = next.look(all, true);
    next.online(all);
    next.online(all);
    await settle();
    expect(at).toHaveLength(was);
    expect(await next.look(all)).toBe('locked');
    expect(at).toHaveLength(was + 4);
    expect((await until(quiet)).out).toBe('locked');
  }, 20_000);
});
