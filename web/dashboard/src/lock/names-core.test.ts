// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { decodeBase64Url, encodeBase64Url, humanFingerprint } from '@lem/runtime/lem-protocol.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HeldSecret } from '@/api/operations';
import type { MachineSummary } from '@/api/types';
import {
  FakeAuthenticator,
  FakeControlPlane,
  LockedMachine,
  lockPage,
  makeLock,
  memoryStorage,
  MemoryLockStore,
  MemoryNamesStore,
} from '@/test-lock';
import { givingUp, holdStill, quiet } from '@/test-still';
import { ASK_MS } from './ask';
import type { Chain } from './chain';
import { changeIn } from './changes';
import { concat, prefixed, same } from './codec';
import type { LockKeeper } from './core';
import { LockStop, type KeeperDeps, mayHold } from './keeper';
import { openLabel } from './label';
import { createdPasskey, decodeSigned } from './passkey';
import { decodeFirst } from './statements';
import { forgetPasses } from './store';

holdStill();

let now = 0;
const clock = () => now;
const listed = (...ids: string[]) =>
  ids.map((machine_id) => ({ machine_id, online: true, status: 'active' }) as unknown as MachineSummary);

beforeEach(() => {
  now = 1_800_000_000;
});

class Browser {
  readonly storage = memoryStorage();
  readonly store = new MemoryLockStore();
  readonly names = new MemoryNamesStore();
  lock: LockKeeper;

  constructor(readonly cp: FakeControlPlane) {
    this.here();
    this.lock = this.page();
  }

  here(): this {
    vi.stubGlobal('localStorage', this.storage);
    return this;
  }

  page(o: Partial<KeeperDeps> = {}): LockKeeper {
    return lockPage(this.cp, { store: this.store, names: this.names, clock, ...o });
  }
}

async function world(...ids: string[]) {
  const machines = await Promise.all(ids.map((id) => LockedMachine.make(id)));
  return { cp: new FakeControlPlane(machines, clock), machines, all: listed(...ids) };
}

// Lock turned on in one browser, on every machine, its passkey called name.
async function named(name: string, ...ids: string[]) {
  const w = await world(...ids);
  const b = new Browser(w.cp);
  const phone = new FakeAuthenticator();
  await b.lock.turnOn(phone, 'Lem', w.all, (again) => again(name));
  b.lock.online(w.all);
  return { ...w, b, phone };
}

// A lock from before its passkeys had names, on every machine, and a browser that is in.
async function old(...ids: string[]) {
  const w = await world(...ids);
  const made = await makeLock({ now });
  for (const m of w.machines) await m.lock(made.lockId, made.history);
  const b = new Browser(w.cp);
  await b.lock.look(w.all);
  expect(await b.lock.unlock(made.phone)).toBe('done');
  b.lock.online(w.all);
  await vi.waitFor(() => expect(b.lock.view.machines.size).toBe(ids.length));
  return { ...w, b, phone: made.phone, made };
}

const shows = (l: LockKeeper) => l.view.passkeys.map((p) => p.name);
const ids = (l: LockKeeper) => l.view.passkeys.map((p) => p.credentialId);
const isNamed = (m: LockedMachine | undefined) => m?.chain?.state.namesKeyId !== undefined;
const rename = (l: LockKeeper, phone: FakeAuthenticator, name: string, all: MachineSummary[], n = 0) =>
  l.change({ rename: ids(l)[n] ?? new Uint8Array(), name }, phone, all);

async function another(b: Browser) {
  const mac = new FakeAuthenticator();
  return { mac, passkey: createdPasskey(await mac.create(b.lock.newPasskey('Lem')), now) };
}

const without = async (p: Promise<unknown>) => {
  try {
    await p;
    return null;
  } catch (e) {
    return e instanceof LockStop ? e.what : e;
  }
};

describe('the names of a new lock', () => {
  it('are there from the first touch, for every browser that unlocks and no other', async () => {
    const { cp, b, phone, all, machines } = await named('Apple Passwords', 'mch_1', 'mch_2');
    expect(shows(b.lock)).toEqual(['Apple Passwords']);
    for (const m of machines) await vi.waitFor(() => expect(m.namesKey).not.toBeNull());

    const other = new Browser(cp);
    await other.lock.look(all);
    expect(await other.lock.unlock(phone)).toBe('done');
    await vi.waitFor(() => expect(shows(other.lock)).toEqual(['Apple Passwords']));
    // Its pass is over: it shows no name any more.
    now += 31 * 24 * 60 * 60;
    const later = other.page();
    await later.look(all);
    expect(shows(later)).toEqual(['']);
  });

  it('are never handed over with what turns Lock on, nor before the machine says that it is on', async () => {
    const { cp, all } = await world('mch_1');
    const b = new Browser(cp);
    const [m] = [...cp.machines.values()];
    const start = vi.fn();
    const taken: string[] = [];
    if (m !== undefined) {
      const [take, begin] = [m.take.bind(m), m.start.bind(m)];
      m.take = (t) => {
        if (t.names_key !== undefined) taken.push(`${m.state} ${m.chain !== null && t.head !== ''}`);
        return take(t);
      };
      m.start = (args, asked, shown) => {
        start(JSON.stringify(args), shown);
        return begin(args, asked, shown);
      };
    }
    await b.lock.turnOn(new FakeAuthenticator(), 'Lem', all, (again) => again('Mac'));
    await vi.waitFor(() => expect(taken).toEqual(['on true']));
    const [key] = [...b.names.keys.values()];
    const [args, shown] = start.mock.lastCall as [string, Uint8Array];
    expect(key).toBeDefined();
    for (let i = 0; i + 32 <= shown.length; i++)
      expect(same(shown.subarray(i, i + 32), key ?? shown)).toBe(false);
    expect(args).not.toContain('names');
  });

  it('are not given to a machine that only the control plane speaks for', async () => {
    const { cp, b, all } = await named('Mac · Brave', 'mch_1');
    await vi.waitFor(() => expect(cp.machines.get('mch_1')?.namesKey).not.toBeNull());
    // It made this one up, with a key of its own, and gave it the lock.
    const fake = await LockedMachine.make('mch_9');
    const chain = cp.machines.get('mch_1')?.chain;
    if (chain == null) throw new Error('no chain');
    await fake.lock(chain.state.lockId, chain);
    cp.machines.set('mch_9', fake);
    const both = [...all, ...listed('mch_9')];
    b.lock.online(both);
    await b.lock.look(both);
    await vi.waitFor(() => expect(b.lock.view.machines.get('mch_9')?.stands).toBe('locked'));
    await b.lock.taken('mch_9');
    expect(fake.namesKey).toBeNull();
    // Where the person says that it is theirs, it is given them.
    await b.lock.lockMachine('mch_9');
    await vi.waitFor(() => expect(fake.namesKey).not.toBeNull());
  });

  it('go to no machine whose engine is from before them, which stays as it was', async () => {
    const { cp, machines, all } = await world('mch_1', 'mch_2');
    const [m, before] = machines;
    if (m === undefined || before === undefined) throw new Error('no machine');
    before.old = true;
    const b = new Browser(cp);
    await b.lock.look(all);
    const phone = new FakeAuthenticator();
    expect(await b.lock.turnOn(phone, 'Lem', all, (again) => again('Mac'))).toEqual({
      locked: ['mch_1'],
      notLocked: ['mch_2'],
    });
    expect(before.state).toBe('off');
    expect(await without(b.lock.lockMachine('mch_2'))).toBe('old');
  });

  it('leave a machine that went back to an engine from before them to be updated, not unlocked', async () => {
    const { b, phone, all, machines } = await named('Mac', 'mch_1', 'mch_2');
    const [, back] = machines;
    if (back === undefined) throw new Error('no machine');
    back.old = true;
    expect(await rename(b.lock, phone, 'Family', all)).toBe('done');
    expect(await without(b.lock.heed('mch_2', 'pass_required'))).toBe('old');
  });

  it('ask for no passkey where every machine is from before them', async () => {
    const { cp, machines, all } = await world('mch_1');
    for (const m of machines) m.old = true;
    const b = new Browser(cp);
    await b.lock.look(all);
    const phone = new FakeAuthenticator();
    expect(await without(b.lock.turnOn(phone, 'Lem', all, (again) => again('Mac')))).toBe('old');
    expect(phone.created).toBeNull();
  });
});

describe('a rename', () => {
  it('is one touch, ends nothing, and is what other browsers then show', async () => {
    const { cp, b, phone, all, machines } = await named('Apple Passwords', 'mch_1', 'mch_2');
    const other = new Browser(cp);
    await other.lock.look(all);
    await other.lock.unlock(phone);
    b.here();
    const { touches } = phone;
    const epochs = machines.map((m) => m.epoch);
    expect(await rename(b.lock, phone, 'Family', all)).toBe('done');
    expect(phone.touches).toBe(touches + 1);
    expect(shows(b.lock)).toEqual(['Family']);
    expect(b.lock.view.passkeys[0]?.was).toBe('Apple Passwords');
    expect(b.lock.view.pending).toBeNull();
    expect(machines.map((m) => m.epoch)).toEqual(epochs);
    other.here();
    await other.lock.look(all);
    await vi.waitFor(() => expect(shows(other.lock)).toEqual(['Family']));
    expect(other.lock.view.state).toBe('open');
  });

  it('that no machine has yet shows as that, and as no sign-out of others', async () => {
    const { cp, b, phone, all } = await named('Mac', 'mch_1');
    cp.drop = (q) => q.request.length > 92;
    expect(await rename(b.lock, phone, 'Work Mac', all)).toBe('done');
    expect(b.lock.view.pending).toBe('rename');
    expect(b.lock.view.passkeys).toMatchObject([{ state: 'renaming', name: 'Work Mac', was: 'Mac' }]);
  });

  it('that another Change came before is lost, and the name is the old one', async () => {
    const { cp, b, phone, all } = await named('Mac', 'mch_1');
    const other = new Browser(cp);
    await other.lock.look(all);
    await other.lock.unlock(phone);
    b.here();
    const touch = phone.touch;
    const slow = Object.assign(Object.create(phone) as FakeAuthenticator, {
      touch: async (o: PublicKeyCredentialRequestOptions) => {
        const a = await touch(o);
        other.here();
        await vi.waitFor(() => expect(shows(other.lock)).toEqual(['Mac']));
        expect(await rename(other.lock, phone, 'Theirs', all)).toBe('done');
        b.here();
        return a;
      },
    });
    const drop = vi.spyOn(b.names, 'dropLockNamesKey');
    expect(await rename(b.lock, slow, 'Mine', all)).toBe('lost');
    // The key is still the lock's, and may be here alone.
    expect(drop).not.toHaveBeenCalled();
    expect(b.lock.view.lost).toBe('rename');
    await vi.waitFor(() => expect(shows(b.lock)).toEqual(['Theirs']));
  });

  it('of a passkey that is not in the lock asks for no touch', async () => {
    const { b, phone, all } = await named('Mac', 'mch_1');
    const { touches } = phone;
    expect(await b.lock.change({ rename: new Uint8Array(16), name: 'X' }, phone, all)).toBe('removed');
    expect(phone.touches).toBe(touches);
  });

  it('waits where no machine that knows the names has told this browser', async () => {
    const { cp, phone, all, machines } = await named('Mac', 'mch_1');
    await vi.waitFor(() => expect(machines[0]?.namesKey).not.toBeNull());
    if (machines[0] !== undefined) machines[0].namesKey = null;
    const other = new Browser(cp);
    await other.lock.look(all);
    await other.lock.unlock(phone);
    expect(other.lock.view.names.away).not.toBeNull();
    const { touches } = phone;
    expect(await rename(other.lock, phone, 'X', all)).toBe('no-names');
    expect(phone.touches).toBe(touches);
    // A passkey can be added all the same, and has no name.
    const { passkey } = await another(other);
    expect(await other.lock.change({ add: passkey, name: 'Phone' }, phone, all)).toBe('done');
    expect(shows(other.lock)).toEqual(['', '']);
  });
});

describe('a lock from before names', () => {
  it('goes over to them with its first rename, and nothing of it is made again', async () => {
    const { cp, b, phone, all, machines, made } = await old('mch_1', 'mch_2');
    expect(b.lock.view.names).toEqual({ waitsFor: [], away: null });
    expect(machines.some(isNamed)).toBe(false);
    expect(await rename(b.lock, phone, 'Family', all)).toBe('done');
    for (const m of machines) {
      await vi.waitFor(() => expect(m.namesKey).not.toBeNull());
      const c = m.chain as Chain;
      expect(same(c.first, made.history.first)).toBe(true);
      expect(same(c.state.lockId, made.lockId)).toBe(true);
      expect(same(c.state.epoch, made.lockId)).toBe(true);
    }
    expect(shows(b.lock)).toEqual(['Family']);
    const other = new Browser(cp);
    await other.lock.look(all);
    await other.lock.unlock(phone);
    await vi.waitFor(() => expect(shows(other.lock)).toEqual(['Family']));
  });

  it('goes over to them with the first passkey added, and the one there before has no name', async () => {
    const { b, phone, all } = await old('mch_1');
    const { passkey } = await another(b);
    expect(await b.lock.change({ add: passkey, name: 'Mac · Brave' }, phone, all)).toBe('done');
    expect(shows(b.lock)).toEqual(['', 'Mac · Brave']);
  });

  it('keeps to the old statements while one of its machines cannot read the new', async () => {
    const { b, phone, all, machines } = await old('mch_1', 'mch_2');
    const [, before] = machines;
    if (before === undefined) throw new Error('no machine');
    before.old = true;
    await b.lock.look(all);
    await vi.waitFor(() => expect(b.lock.view.names.waitsFor).toEqual(['mch_2']));
    const { touches } = phone;
    expect(await rename(b.lock, phone, 'Family', all)).toBe('no-names');
    expect(phone.touches).toBe(touches);
    // It is away, and counts by what it said last.
    const one = all.map((m) => (m.machine_id === 'mch_2' ? { ...m, online: false } : m));
    b.lock.online(one);
    await vi.waitFor(() => expect(b.lock.view.machines.get('mch_2')?.stands).toBe('offline'));
    expect(b.lock.view.names.waitsFor).toEqual(['mch_2']);

    const { passkey } = await another(b);
    expect(await b.lock.change({ add: passkey, name: 'Mac' }, phone, all)).toBe('done');
    expect(await b.lock.change({ remove: passkey.credentialId }, phone, all)).toBe('done');
    expect(await b.lock.change({ signOut: true }, phone, all)).toBe('done');
    expect(machines.some(isNamed)).toBe(false);
    for (const m of machines) expect(m.chain?.changes.length).toBe(3);
    // It was updated.
    before.old = false;
    await b.lock.look(all);
    await vi.waitFor(() => expect(b.lock.view.names.waitsFor).toEqual([]));
    expect(await rename(b.lock, phone, 'Family', all)).toBe('done');
  });

  it('waits for a machine that it never heard from', async () => {
    const { b, phone, all } = await old('mch_1');
    const away = { machine_id: 'mch_7', online: false, status: 'active' } as unknown as MachineSummary;
    b.lock.online([...all, away]);
    await vi.waitFor(() => expect(b.lock.view.names.waitsFor).toEqual(['mch_7']));
    expect(await rename(b.lock, phone, 'Family', all)).toBe('no-names');
  });

  it('is told apart where the control plane leaves the question for names out', async () => {
    const { cp, b, all } = await old('mch_1');
    const create = cp.api.createLock.bind(cp.api);
    cp.api.createLock = (q) => create({ ...q, names: undefined });
    await b.lock.look(all);
    await vi.waitFor(() => expect(b.lock.view.names.waitsFor).toEqual(['mch_1']));
  });

  it('keeps no names key of a rename that was lost', async () => {
    const { cp, b, phone, all, machines } = await old('mch_1');
    const other = new Browser(cp);
    await other.lock.look(all);
    await other.lock.unlock(phone);
    b.here();
    const { touch } = phone;
    const slow = Object.assign(Object.create(phone) as FakeAuthenticator, {
      touch: async (o: PublicKeyCredentialRequestOptions) => {
        const a = await touch(o);
        other.here();
        expect(await rename(other.lock, phone, 'Theirs', all)).toBe('done');
        b.here();
        return a;
      },
    });
    expect(await rename(b.lock, slow, 'Mine', all)).toBe('lost');
    await vi.waitFor(() => expect(shows(b.lock)).toEqual(['Theirs']));
    const theirs = machines[0]?.namesKey;
    expect([...b.names.keys.values()].every((k) => theirs != null && same(k, theirs))).toBe(true);
  });
});

// The control plane's own machine, with the lock as the others have it.
async function plant(cp: FakeControlPlane): Promise<LockedMachine> {
  const fake = await LockedMachine.make('mch_9');
  const chain = cp.machines.get('mch_1')?.chain;
  if (chain == null) throw new Error('no chain');
  await fake.lock(chain.state.lockId, chain);
  cp.machines.set('mch_9', fake);
  return fake;
}

const revoked = (id: string) => listed(id).map((m) => ({ ...m, status: 'revoked' }) as MachineSummary);

// Every machine is asked again, twice, so that whatever is due to one gets there.
async function asks(b: Browser, all: MachineSummary[]) {
  for (let n = 0; n < 2; n++) {
    now += 60;
    b.lock.online(all);
    await b.lock.look(all);
    await Promise.all(all.map((m) => b.lock.taken(m.machine_id).catch(() => {})));
  }
}

describe('with the first name the key goes', () => {
  it('to no machine that the list hides', async () => {
    const { cp, b, phone, all, machines } = await old('mch_1');
    const fake = await plant(cp);
    const both = [...all, ...revoked('mch_9')];
    b.lock.online(both);
    await vi.waitFor(() => expect(b.lock.view.machines.get('mch_9')?.stands).toBe('locked'));
    expect(await rename(b.lock, phone, 'Family', both)).toBe('done');
    await asks(b, both);
    expect(machines[0]?.namesKey).not.toBeNull();
    expect(b.lock.view.machines.get('mch_9')?.stands).toBe('locked');
    expect(fake.namesKey).toBeNull();
  });

  it('to none that was listed only once the passkey dialog was up', async () => {
    const { cp, b, phone, all, machines } = await old('mch_1');
    const both = [...all, ...listed('mch_9')];
    let fake: LockedMachine | undefined;
    const slow = Object.assign(Object.create(phone) as FakeAuthenticator, {
      touch: async (o: PublicKeyCredentialRequestOptions) => {
        fake = await plant(cp);
        b.lock.online(both);
        await vi.waitFor(() => expect(b.lock.view.machines.get('mch_9')?.stands).toBe('locked'));
        return phone.touch(o);
      },
    });
    expect(await rename(b.lock, slow, 'Family', all)).toBe('done');
    await asks(b, both);
    expect(machines[0]?.namesKey).not.toBeNull();
    expect(b.lock.view.machines.get('mch_9')?.stands).toBe('locked');
    expect(fake?.namesKey).toBeNull();
  });

  it('to none that said only once the passkey dialog was up that it is locked', async () => {
    const { cp, b, phone, all, machines } = await old('mch_1');
    const fake = await LockedMachine.make('mch_9');
    cp.machines.set('mch_9', fake);
    const both = [...all, ...listed('mch_9')];
    b.lock.online(both);
    await b.lock.look(both);
    await vi.waitFor(() => expect(b.lock.view.machines.get('mch_9')?.off).toBe(true));
    const slow = Object.assign(Object.create(phone) as FakeAuthenticator, {
      touch: async (o: PublicKeyCredentialRequestOptions) => {
        const chain = machines[0]?.chain;
        if (chain == null) throw new Error('no chain');
        await fake.lock(chain.state.lockId, chain);
        await b.lock.look(both);
        await vi.waitFor(() => expect(b.lock.view.machines.get('mch_9')?.stands).toBe('locked'));
        return phone.touch(o);
      },
    });
    expect(await rename(b.lock, slow, 'Family', both)).toBe('done');
    await asks(b, both);
    expect(machines[0]?.namesKey).not.toBeNull();
    expect(fake.namesKey).toBeNull();
  });

  it('to none that had no lock then, whoever gave it one since', async () => {
    const { cp, b, phone, all, machines } = await old('mch_1');
    const two = await LockedMachine.make('mch_2');
    cp.machines.set('mch_2', two);
    const both = [...all, ...listed('mch_2')];
    await b.lock.look(both);
    await vi.waitFor(() => expect(b.lock.view.machines.get('mch_2')?.off).toBe(true));
    expect(await rename(b.lock, phone, 'Family', both)).toBe('done');
    const chain = machines[0]?.chain;
    if (chain == null) throw new Error('no chain');
    await two.lock(chain.state.lockId, chain);
    await asks(b, both);
    expect(b.lock.view.machines.get('mch_2')?.stands).toBe('locked');
    expect(two.namesKey).toBeNull();
    // Until the person locks it from here.
    await b.lock.lockMachine('mch_2');
    await vi.waitFor(() => expect(two.namesKey).not.toBeNull());
  });

  it('nowhere from a browser whose first name was not taken: it has that of another then', async () => {
    const { cp, b, phone, all, machines } = await old('mch_1');
    const other = new Browser(cp);
    await other.lock.look(all);
    await other.lock.unlock(phone);
    b.here();
    const fake = await plant(cp);
    const both = [...all, ...listed('mch_9')];
    b.lock.online(both);
    await vi.waitFor(() => expect(b.lock.view.machines.get('mch_9')?.stands).toBe('locked'));
    // Held back until the other's is in.
    cp.drop = (q) => q.request.length > 92;
    expect(await rename(b.lock, phone, 'Mine', both)).toBe('done');
    cp.drop = () => false;
    other.here();
    expect(await rename(other.lock, phone, 'Theirs', all)).toBe('done');
    await vi.waitFor(() => expect(machines[0]?.namesKey).not.toBeNull());
    b.here();
    await asks(b, all);
    await vi.waitFor(() => expect(shows(b.lock)).toEqual(['Theirs']));
    expect(b.lock.view.lost).toBe('rename');
    const chain = machines[0]?.chain;
    if (chain == null) throw new Error('no chain');
    await fake.lock(chain.state.lockId, chain);
    await asks(b, both);
    expect(b.lock.view.machines.get('mch_9')?.stands).toBe('locked');
    expect(fake.namesKey).toBeNull();
  });
});

// The same signature with the other of the two numbers that are good, as anybody can write it.
function otherS(signed: Uint8Array): Uint8Array {
  const N = BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551');
  const { statement, credentialId, authenticatorData, clientData, signature } = decodeSigned(signed);
  const r = signature.subarray(4, 4 + (signature[3] ?? 0));
  const s = N - BigInt(`0x${Buffer.from(signature.subarray(6 + r.length)).toString('hex')}`);
  const hex = s.toString(16);
  const bytes = Uint8Array.from(Buffer.from(hex.padStart(hex.length + (hex.length % 2), '0'), 'hex'));
  const whole = (bytes[0] ?? 0) > 0x7f ? concat(Uint8Array.of(0), bytes) : bytes;
  const body = concat(Uint8Array.of(2, r.length), r, Uint8Array.of(2, whole.length), whole);
  const parts = [statement, credentialId, authenticatorData, clientData];
  return concat(...[...parts, concat(Uint8Array.of(0x30, body.length), body)].map(prefixed));
}

describe('the key to the names', () => {
  it('is kept where a machine has the rename with the other signature that is good', async () => {
    const { cp, b, phone, all, machines } = await old('mch_1', 'mch_2');
    const [one, two] = machines;
    if (one === undefined || two === undefined) throw new Error('no machine');
    const take = two.take.bind(two);
    two.take = async (t) => (t.names_key === undefined ? take(t) : 'refused');
    b.lock.close();
    b.lock = b.page({ timers: givingUp(ASK_MS) });
    await b.lock.look(all);
    // The first takes it and its answer is held back; the second is brought it by the control plane.
    let brought = false;
    cp.relay = async (r, q) => {
      if (brought) return q.machine_id === 'mch_1' ? [] : [r];
      const [c] = one.chain?.changes ?? [];
      const at = one.chain?.heads.at(-1);
      if (q.machine_id !== 'mch_1' || c === undefined || at === undefined) return [r];
      brought = true;
      expect(await take({ head: encodeBase64Url(at), changes: [encodeBase64Url(otherS(c))] })).toBe(
        undefined,
      );
      return [];
    };
    expect(await rename(b.lock, phone, 'Family', all)).toBe('done');
    expect(brought).toBe(true);
    expect(two.chain?.changes[0]).not.toEqual(one.chain?.changes[0]);
    expect(b.lock.view.lost).toBeNull();
    expect(b.names.keys.size).toBe(1);
    expect(shows(b.lock)).toEqual(['Family']);
  });

  it('is kept by the next page too, where another tab has gone on with that signature', async () => {
    const { cp, b, phone, all, machines } = await old('mch_1');
    cp.drop = (q) => q.request.length > 92;
    expect(await rename(b.lock, phone, 'Family', all)).toBe('done');
    b.lock.close();
    const [made, kept] = [await b.store.pending('u_1'), await b.store.chain('u_1')];
    if (made === null || kept === null) throw new Error('nothing kept');
    await b.store.keepChain({ ...kept, changes: [otherS(made)] });
    cp.drop = () => false;
    const next = b.page();
    await next.look(all);
    await vi.waitFor(() => expect(shows(next)).toEqual(['Family']));
    expect(next.view.lost).toBeNull();
    await next.taken('mch_1');
    expect(machines[0]?.chain?.state.namesKeyId).toBeDefined();
    expect(b.names.keys.size).toBe(1);
  });

  it('is never exchanged for another by this page, also where nobody has it', async () => {
    const { cp, phone, all, machines } = await named('Mac', 'mch_1');
    const [m] = machines;
    await vi.waitFor(() => expect(m?.namesKey).not.toBeNull());
    const id = m?.chain?.state.namesKeyId;
    if (m === undefined || id === undefined) throw new Error('no names');
    m.namesKey = null;
    const b = new Browser(cp);
    await b.lock.look(all);
    await b.lock.unlock(phone);
    b.lock.online(all);
    await vi.waitFor(() => expect(b.lock.view.names.away).toBe('none'));
    const { passkey } = await another(b);
    expect(await rename(b.lock, phone, 'X', all)).toBe('no-names');
    expect(await b.lock.change({ add: passkey, name: 'Phone' }, phone, all)).toBe('done');
    expect(await b.lock.change({ remove: passkey.credentialId }, phone, all)).toBe('done');
    expect(await b.lock.change({ signOut: true }, phone, all)).toBe('done');
    expect(await b.lock.change({ off: true }, phone, all)).toBe('done');
    const { changes = [] } = m.chain ?? {};
    expect(changes.length).toBe(4);
    for (const c of changes) expect(changeIn(c).namesKeyId).toEqual(id);
  });

  it('may come back with a machine that is away, and with none where each says that it has none', async () => {
    const { cp, phone, all, machines } = await named('Mac', 'mch_1', 'mch_2');
    for (const m of machines) await vi.waitFor(() => expect(m.namesKey).not.toBeNull());
    for (const m of machines) m.namesKey = null;
    const b = new Browser(cp);
    await b.lock.look(all);
    await b.lock.unlock(phone);
    const one = all.map((m) => (m.machine_id === 'mch_2' ? { ...m, online: false } : m));
    b.lock.online(one);
    await vi.waitFor(() => expect(b.lock.view.machines.get('mch_2')?.stands).toBe('offline'));
    expect(b.lock.view.names.away).toBe('offline');
    b.lock.online(all);
    await b.lock.look(all);
    await vi.waitFor(() => expect(b.lock.view.names.away).toBe('none'));
    // The control plane leaves the question out: that is no word of the machine's.
    const create = cp.api.createLock.bind(cp.api);
    cp.api.createLock = (q) => create({ ...q, names: undefined });
    await b.lock.look(all);
    await vi.waitFor(() => expect(b.lock.view.names.away).toBe('offline'));
  });

  it('comes back to a machine that lost it, from a browser that shows the names and verifies it', async () => {
    const { cp, phone, all, machines } = await named('Mac', 'mch_1');
    const [m] = machines;
    if (m === undefined) throw new Error('no machine');
    await vi.waitFor(() => expect(m.namesKey).not.toBeNull());
    const b = new Browser(cp);
    await b.lock.look(all);
    await b.lock.unlock(phone);
    await vi.waitFor(() => expect(shows(b.lock)).toEqual(['Mac']));
    m.namesKey = null;
    await asks(b, all);
    expect(m.namesKey).toBeNull();
    expect(await b.lock.trust('mch_1', await humanFingerprint(m.machineKey))).toBe(true);
    await vi.waitFor(() => expect(m.namesKey).not.toBeNull());
  });

  it('is not called lost where no machine is listed to ask', async () => {
    const { cp, phone, all, machines } = await named('Mac', 'mch_1');
    const [m] = machines;
    await vi.waitFor(() => expect(m?.namesKey).not.toBeNull());
    if (m !== undefined) m.namesKey = null;
    const b = new Browser(cp);
    await b.lock.look(all);
    await b.lock.unlock(phone);
    b.lock.online(all);
    await vi.waitFor(() => expect(b.lock.view.names.away).toBe('none'));
    b.lock.online([]);
    await vi.waitFor(() => expect(b.lock.view.names.away).toBe('offline'));
  });

  it('goes to a machine that was added here, once it has the lock', async () => {
    const { cp, b, all } = await named('Mac', 'mch_1');
    const added = await LockedMachine.make('mch_2');
    const at = b.lock.forNew();
    if (at === null) throw new Error('no lock');
    await added.join(at.id, at.head);
    cp.machines.set('mch_2', added);
    await b.lock.added('mch_2', added.machineKey, 1);
    b.lock.online([...all, ...listed('mch_2')]);
    await vi.waitFor(() => expect(added.namesKey).not.toBeNull());
  });

  it('goes to no machine whose code was not the right one', async () => {
    const { cp, b, all } = await named('Mac', 'mch_1');
    const fake = await plant(cp);
    const both = [...all, ...listed('mch_9')];
    b.lock.online(both);
    await vi.waitFor(() => expect(b.lock.view.machines.get('mch_9')?.stands).toBe('locked'));
    const code = await humanFingerprint(fake.machineKey);
    expect(
      await b.lock.trust(
        'mch_9',
        code.replace(/^./, (c) => (c === 'A' ? 'B' : 'A')),
      ),
    ).toBe(false);
    await asks(b, both);
    expect(fake.namesKey).toBeNull();
    // Nor what opens the account's own names: it says that it is locked, as anyone's machine can.
    const holders = () => ['mch_1', 'mch_9'].filter((id) => mayHold(b.lock.view, id));
    expect(holders()).toEqual(['mch_1']);
    expect(await b.lock.trust('mch_9', code)).toBe(true);
    await asks(b, both);
    expect(fake.namesKey).not.toBeNull();
    expect(holders()).toEqual(['mch_1', 'mch_9']);
  });

  it('is the account’s only under a lock that a machine which was vouched for stands on now', async () => {
    const { cp, b, phone, all } = await named('Mac', 'mch_1');
    await plant(cp);
    const first = b.lock.confirmed;
    expect(first).not.toBeNull();
    const next = b.page();
    await next.look(listed('mch_9'));
    expect([next.view.state, next.confirmed]).toEqual(['open', null]);
    await next.look(all);
    expect(next.confirmed).toEqual(first);
    expect(await next.change({ signOut: true }, phone, all)).toBe('done');
    await vi.waitFor(() => expect(next.confirmed).not.toBeNull());
    expect(next.confirmed).not.toEqual(first);
    expect(await next.change({ off: true }, phone, all)).toBe('done');
    expect(next.confirmed).toBeNull();
  });

  it('is in this browser before the first statement under it leaves, and gets to a machine from the next page', async () => {
    const { cp, b, phone, all, machines } = await old('mch_1');
    const [m] = machines;
    // The machine takes the rename, and this page ends before it hands over the key.
    const take = m?.take.bind(m);
    if (m === undefined || take === undefined) throw new Error('no machine');
    const kept: number[] = [];
    m.take = async (t) => {
      if (t.names_key !== undefined) return 'refused';
      kept.push(b.names.keys.size);
      return take(t);
    };
    expect(await rename(b.lock, phone, 'Family', all)).toBe('done');
    expect(kept).toEqual([1]);
    expect(m.namesKey).toBeNull();
    b.lock.close();
    m.take = take;
    const next = b.page();
    next.online(all);
    await vi.waitFor(() => expect(m.namesKey).not.toBeNull());
    expect(shows(next)).toEqual(['Family']);
    expect(cp.requests.every((q) => q.names === true)).toBe(true);
  });

  it('that could not be written leaves no Change under it', async () => {
    const { b, phone, all, machines } = await old('mch_1');
    b.names.keepLockNamesKey = () => Promise.reject(new DOMException('the disk is full', 'AbortError'));
    expect(await without(rename(b.lock, phone, 'Family', all))).toBe('unsaved');
    expect(await b.store.pending('u_1')).toBeNull();
    expect(isNamed(machines[0])).toBe(false);
  });

  it('is not taken from a machine that gives another', async () => {
    const { cp, phone, all, machines } = await named('Mac', 'mch_1');
    const [m] = machines;
    await vi.waitFor(() => expect(m?.namesKey).not.toBeNull());
    if (m !== undefined) m.namesKey = new Uint8Array(32).fill(9);
    const other = new Browser(cp);
    await other.lock.look(all);
    await other.lock.unlock(phone);
    await other.lock.look(all);
    expect(other.lock.view.names.away).not.toBeNull();
    expect(other.names.keys.size).toBe(0);
  });

  describe('is learned from a machine that gives its secret', () => {
    /** Another browser, whose machine's secret is held back until it is let go. */
    async function learner(over: Partial<HeldSecret> = {}) {
      const { cp, phone, all, machines } = await named('Mac', 'mch_1');
      const [m] = machines;
      if (m === undefined) throw new Error('no machine');
      await vi.waitFor(() => expect(m.namesKey).not.toBeNull());
      const b = new Browser(cp);
      let letGo = () => {};
      const held = new Promise<void>((r) => (letGo = r));
      const secret = vi.fn(async (): Promise<HeldSecret> => {
        await held;
        const key = await crypto.subtle.importKey('raw', new Uint8Array(m.secret), 'HKDF', false, [
          'deriveKey',
        ]);
        return { key, epoch: m.epoch, pub: m.machineKey, keyVersion: m.keyVersion, ...over };
      });
      b.lock.close();
      b.lock = b.page({ secret });
      await b.lock.look(all);
      await quiet();
      return { b, phone, all, secret, letGo };
    }

    it('and only while this browser is in', async () => {
      const { b, phone, all, secret, letGo } = await learner();
      letGo();
      expect(await b.lock.unlock(phone)).toBe('done');
      await vi.waitFor(() => expect(shows(b.lock)).toEqual(['Mac']));
      expect(b.names.keys.size).toBe(1);

      b.names.keys.clear();
      await forgetPasses(b.store);
      secret.mockClear();
      const later = b.page({ secret });
      await later.look(all);
      await quiet();
      expect(later.view).toMatchObject({ state: 'locked', names: { away: 'offline' } });
      expect(secret).not.toHaveBeenCalled();
    });

    it('and is not kept once the person signed out meanwhile', async () => {
      const { b, phone, secret, letGo } = await learner();
      expect(await b.lock.unlock(phone)).toBe('done');
      await vi.waitFor(() => expect(secret).toHaveBeenCalled());
      await forgetPasses(b.store);
      letGo();
      await quiet();
      expect(b.names.keys.size).toBe(0);
    });

    it('and not by a secret of another key than the one that answered', async () => {
      const { b, phone, secret, letGo } = await learner({ keyVersion: 7 });
      letGo();
      expect(await b.lock.unlock(phone)).toBe('done');
      await quiet();
      expect(secret).toHaveBeenCalled();
      expect(b.names.keys.size).toBe(0);
    });
  });

  it('goes to no machine that went back to an engine from before them', async () => {
    const { b, all, machines } = await named('Mac', 'mch_1');
    const [m] = machines;
    if (m === undefined) throw new Error('no machine');
    await vi.waitFor(() => expect(m.namesKey).not.toBeNull());
    m.namesKey = null;
    m.old = true;
    await b.lock.look(all);
    await quiet();
    const take = vi.spyOn(m, 'take');
    await asks(b, all);
    await b.lock.trust('mch_1', await humanFingerprint(m.machineKey));
    await quiet();
    expect(take.mock.calls.filter(([t]) => t.names_key !== undefined)).toEqual([]);
  });

  it('opens a name beside its own passkey and no other', async () => {
    const { b, phone, all, machines } = await named('Mac', 'mch_1');
    const { passkey } = await another(b);
    await b.lock.change({ add: passkey, name: 'Phone' }, phone, all);
    const state = machines[0]?.chain?.state;
    const [key] = [...b.names.keys.values()];
    const [x, y] = state?.passkeys ?? [];
    if (state === undefined || key === undefined || x === undefined || y === undefined)
      throw new Error('none');
    expect(await openLabel(state.lockId, key, y)).toBe('Phone');
    expect(await openLabel(state.lockId, key, { ...y, sealedName: x.sealedName })).toBe('');
  });

  it('and the names are in nothing the control plane is given', async () => {
    const name = 'canary-berlin-90e2';
    const { cp, b, phone, all, machines } = await named(name, 'mch_1');
    await rename(b.lock, phone, `${name} 2`, all);
    const [key] = [...b.names.keys.values()];
    const c = machines[0]?.chain;
    if (key === undefined || c == null) throw new Error('nothing');
    // It can ask a machine for the history itself.
    const seen = [
      ...cp.requests.map((q) => decodeBase64Url(q.request)),
      ...[c.first, c.genesis, ...c.changes].map((x) => new Uint8Array(x)),
    ].map((x) => Buffer.from(x));
    for (const x of seen) {
      expect(x.includes(name)).toBe(false);
      expect(x.includes(Buffer.from(key))).toBe(false);
    }
    expect(decodeFirst(decodeSigned(c.first).statement).passkeys[0]?.sealedName?.length).toBe(92);
    expect(changeIn(c.changes[0] ?? new Uint8Array()).passkeys[0]?.sealedName?.length).toBe(92);
  });
});
