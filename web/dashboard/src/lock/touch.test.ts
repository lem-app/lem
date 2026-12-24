// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { describe, expect, it, vi } from 'vitest';
import { edited, extend, loadChain, newLock, openChain, settle, type History } from './chain';
import { concat, LockError, sha256, text } from './codec';
import { signProof } from './proof';
import { MAX_LIFE, verifyPass } from './state';
import { encodeFirst, ES256, RS256, type Passkey } from './statements';
import { begin, join, newChange, newPass, type Touch } from './touch';

const now = 1_800_000_000;
const rpId = 'lem.example';
const origin = 'https://lem.example';
const accountId = 'u_1';
const month = (from: number) => ({ from, until: from + MAX_LIFE });

const pair = () =>
  crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);

async function refusal(f: () => unknown): Promise<string> {
  try {
    await f();
  } catch (e) {
    if (e instanceof LockError) return e.code;
    throw e;
  }
  return '';
}

function der(raw: Uint8Array): Uint8Array {
  const integer = (b: Uint8Array) => {
    let v = b.subarray(b.findIndex((x) => x !== 0));
    if ((v[0] ?? 0) > 0x7f) v = Uint8Array.of(0, ...v);
    return Uint8Array.of(2, v.length, ...v);
  };
  const both = concat(integer(raw.subarray(0, 32)), integer(raw.subarray(32)));
  return Uint8Array.of(0x30, both.length, ...both);
}

const buffer = (b: Uint8Array): ArrayBuffer => new Uint8Array(b).buffer;

// An authenticator with one passkey, which says at each touch whose it is.
async function authenticator(
  lockId: Uint8Array | null,
  credentialId: Uint8Array = crypto.getRandomValues(new Uint8Array(16)),
) {
  const keys = await pair();
  const entry: Passkey = {
    credentialId,
    algorithm: ES256,
    publicKey: new Uint8Array(await crypto.subtle.exportKey('spki', keys.publicKey)),
    addedAt: now,
    aaguid: new Uint8Array(16),
    syncable: false,
  };
  let touches = 0;
  const asked: string[][] = [];
  // On a page at another origin, the browser says so in what is signed.
  const touchAt =
    (page: string): Touch =>
    async (o) => {
      touches++;
      asked.push((o.allowCredentials ?? []).map((d) => encodeBase64Url(new Uint8Array(d.id as ArrayBuffer))));
      const challenge = encodeBase64Url(o.challenge as Uint8Array);
      const client = text(JSON.stringify({ type: 'webauthn.get', challenge, origin: page }));
      const auth = concat(await sha256(text(o.rpId ?? '')), Uint8Array.of(5, 0, 0, 0, 0));
      const signature = der(await signProof(keys.privateKey, concat(auth, await sha256(client))));
      return {
        rawId: buffer(credentialId),
        response: {
          authenticatorData: buffer(auth),
          clientDataJSON: buffer(client),
          signature: buffer(signature),
          userHandle: lockId && buffer(lockId),
        },
      };
    };
  return { entry, touch: touchAt(origin), touchAt, asked, touches: () => touches };
}

// The same authenticator, saying this of whose its passkey is.
const saying =
  (touch: Touch, userHandle: ArrayBuffer | null): Touch =>
  async (o) => {
    const a = await touch(o);
    return { ...a, response: { ...a.response, userHandle } };
  };

async function browser() {
  const { publicKey, privateKey } = await pair();
  return { key: privateKey, browserKey: new Uint8Array(await crypto.subtle.exportKey('raw', publicKey)) };
}

// Turns Lock on with this set, by a passkey in it.
async function turnOn(
  lock: Awaited<ReturnType<typeof newLock>>,
  passkeys: Passkey[],
  touch: Touch,
  origins = [origin],
): Promise<History> {
  const { lockId } = lock;
  const { browserKey } = await browser();
  const pass = { lockId, accountId, browserKey, issuedAt: now, notAfter: now + 60, epoch: lockId };
  const state = { lockId, accountId, rpId, origins, passkeys, pass };
  return { first: await begin(state, touch), genesis: await lock.genesis(encodeFirst(state)), changes: [] };
}

async function owned() {
  const lock = await newLock();
  const phone = await authenticator(lock.lockId);
  return { lock, phone, history: await turnOn(lock, [phone.entry], phone.touch) };
}

// Lock on, and one browser in.
async function inside() {
  const { lock, phone, history } = await owned();
  const { key, browserKey } = await browser();
  const who = { accountId, browserKey, origin };
  const { chain, pass } = await join(history, who, month(now), phone.touch);
  return { lock, phone, history, key, who, chain, pass };
}

describe('a browser that knows no lock', () => {
  it('gets the chain and a pass from one touch', async () => {
    const { phone, history } = await owned();
    const { browserKey } = await browser();
    const before = phone.touches();
    const { chain, pass } = await join(history, { accountId, browserKey, origin }, month(now), phone.touch);
    expect(phone.touches()).toBe(before + 1);
    expect((await verifyPass(chain.state, pass, now)).browserKey).toEqual(browserKey);
    const again = await newPass(chain, { accountId, browserKey }, month(now + 5), phone.touch);
    expect((await verifyPass(chain.state, again, now + 5)).issuedAt).toBe(now + 5);
  });

  it("believes no lock of somebody else's that has the owner's passkey in it", async () => {
    const { phone } = await owned();
    const theirs = await newLock();
    const host = await authenticator(theirs.lockId);
    const shown = await turnOn(theirs, [host.entry, phone.entry], host.touch);
    const { browserKey } = await browser();
    expect(await refusal(() => join(shown, { accountId, browserKey, origin }, month(now), phone.touch))).toBe(
      'other-passkey',
    );
  });

  it('asks for the passkeys of the lock it is shown, and for any only when told to', async () => {
    const { lock, phone, history } = await owned();
    const who = { accountId, browserKey: (await browser()).browserKey, origin };
    expect(await refusal(() => join(history, who, month(now), phone.touch))).toBe('');
    expect(phone.asked.at(-1)).toEqual([encodeBase64Url(phone.entry.credentialId)]);
    expect(await refusal(() => join(history, who, month(now), phone.touch, true))).toBe('');
    expect(phone.asked.at(-1)).toEqual([]);
    // Asked for any, a passkey has to say which lock it is of.
    for (const silence of [null, new ArrayBuffer(0)])
      expect(await refusal(() => join(history, who, month(now), saying(phone.touch, silence), true))).toBe(
        'lock-id',
      );
    // One that is of the lock and not in its set.
    const removed = await authenticator(lock.lockId);
    for (const any of [false, true])
      expect(await refusal(() => join(history, who, month(now), removed.touch, any))).toBe('not-signed');
  });

  it("asks for no touch for another account's lock, or for one that is off", async () => {
    const { phone, history } = await owned();
    const { browserKey } = await browser();
    const { chain } = await join(history, { accountId, browserKey, origin }, month(now), phone.touch);
    const off = await newChange(chain, { off: true }, { accountId, browserKey }, month(now), phone.touch);
    const before = phone.touches();
    const other = { accountId: 'u_2', browserKey, origin };
    expect(await refusal(() => join(history, other, month(now), phone.touch))).toBe('other-account');
    const over = await extend(chain, [off]);
    expect(await refusal(() => newPass(over, { accountId, browserKey }, month(now), phone.touch))).toBe(
      'not-locked',
    );
    expect(await refusal(() => newChange(chain, {}, other, month(now), phone.touch))).toBe('other-account');
    expect(
      await refusal(() => newPass(chain, { accountId, browserKey }, month(now + 0.5), phone.touch)),
    ).toBe('number');
    expect(phone.touches()).toBe(before);
  });
});

// As an authenticator may that was asked for passkeys by name.
describe('a passkey that does not say which lock it is of', () => {
  const silent = (touch: Touch) => saying(touch, null);
  const newcomer = async () => ({ accountId, browserKey: (await browser()).browserKey, origin });

  it('is believed for a lock whose First it signed, from one touch', async () => {
    const { phone, history } = await owned();
    const who = await newcomer();
    for (const silence of [null, new ArrayBuffer(0)]) {
      const before = phone.touches();
      const { chain, pass } = await join(history, who, month(now), saying(phone.touch, silence));
      expect((await verifyPass(chain.state, pass, now)).browserKey).toEqual(who.browserKey);
      expect(phone.touches()).toBe(before + 1);
    }
  });

  it('is believed for a lock it was added to once it has signed a Change of it, and not before', async () => {
    const { lock, phone, history, who, chain } = await inside();
    const laptop = await authenticator(lock.lockId);
    const add = await newChange(
      chain,
      { passkeys: [phone.entry, laptop.entry] },
      who,
      month(now),
      phone.touch,
    );
    const two = { ...history, changes: [add] };
    expect(await refusal(() => join(two, who, month(now), silent(laptop.touch)))).toBe('unsaid');
    expect(await refusal(() => join(two, who, month(now), laptop.touch))).toBe('');
    const next = await newChange(
      await extend(chain, [add]),
      { signOut: true },
      who,
      month(now),
      laptop.touch,
    );
    const three = { ...history, changes: [add, next] };
    expect(await refusal(() => join(three, who, month(now), silent(laptop.touch)))).toBe('');
  });

  it('is refused for a lock made up with it in the set', async () => {
    const { phone } = await owned();
    const theirs = await newLock();
    const host = await authenticator(theirs.lockId);
    const shown = await turnOn(theirs, [host.entry, phone.entry], host.touch);
    expect(await refusal(async () => join(shown, await newcomer(), month(now), silent(phone.touch)))).toBe(
      'unsaid',
    );
  });

  it('is refused where its ID signed before under another key', async () => {
    const { phone } = await owned();
    const theirs = await newLock();
    const host = await authenticator(theirs.lockId);
    const forged = await authenticator(theirs.lockId, phone.entry.credentialId);
    const shown = await turnOn(theirs, [host.entry, forged.entry], forged.touch);
    const chain = await loadChain(theirs.lockId, shown);
    const passkeys = [host.entry, phone.entry];
    const swap = await newChange(chain, { passkeys }, await newcomer(), month(now), host.touch);
    const swapped = { ...shown, changes: [swap] };
    expect(await refusal(async () => join(swapped, await newcomer(), month(now), silent(phone.touch)))).toBe(
      'unsaid',
    );
  });

  it('is refused for what a page on another host of the domain had it sign', async () => {
    const { phone } = await owned();
    const evil = 'https://evil.lem.example';
    const begun = await newLock();
    const first = await turnOn(begun, [phone.entry], silent(phone.touchAt(evil)), [origin, evil]);
    expect(await refusal(async () => join(first, await newcomer(), month(now), silent(phone.touch)))).toBe(
      'unsaid',
    );

    const theirs = await newLock();
    const host = await authenticator(theirs.lockId);
    const shown = await turnOn(theirs, [host.entry, phone.entry], host.touch, [origin, evil]);
    const chain = await loadChain(theirs.lockId, shown);
    const at = silent(phone.touchAt(evil));
    const change = await newChange(chain, { signOut: true }, await newcomer(), month(now), at);
    const grown = { ...shown, changes: [change] };
    expect(await refusal(async () => join(grown, await newcomer(), month(now), silent(phone.touch)))).toBe(
      'unsaid',
    );
  });

  it('does not outweigh one that names another lock, whatever it signed before', async () => {
    const { phone, history } = await owned();
    const other = saying(phone.touch, new ArrayBuffer(32));
    expect(await refusal(async () => join(history, await newcomer(), month(now), other))).toBe(
      'other-passkey',
    );
  });

  it("is not asked for a history that does not check, or another account's", async () => {
    const { phone, history } = await owned();
    const { genesis } = (await owned()).history;
    const who = await newcomer();
    const before = phone.touches();
    const ask = (h: History, accountId = who.accountId) =>
      refusal(() => join(h, { ...who, accountId }, month(now), silent(phone.touch)));
    expect(await ask({ ...history, genesis })).toBe('genesis');
    expect(await ask({ ...history, changes: [history.first] })).not.toBe('');
    expect(await ask(history, 'u_2')).toBe('other-account');
    expect(phone.touches()).toBe(before);
  });
});

describe("a pass under the owner's own chain", () => {
  it('is asked of its passkeys alone, by name', async () => {
    const { lock, phone, who, chain } = await inside();
    expect(await refusal(() => newPass(chain, who, month(now), phone.touch))).toBe('');
    expect(phone.asked.at(-1)).toEqual([encodeBase64Url(phone.entry.credentialId)]);
    // One that keeps its lock to itself is believed, for its signature is checked under this chain.
    expect(await refusal(() => newPass(chain, who, month(now), saying(phone.touch, null)))).toBe('');
    const stranger = await authenticator(null);
    expect(await refusal(() => newPass(chain, who, month(now), stranger.touch))).toBe('not-signed');
    // One that names another lock never is, nor one of this lock that was removed.
    const other = new Uint8Array(32).fill(7);
    expect(await refusal(() => newPass(chain, who, month(now), saying(phone.touch, buffer(other))))).toBe(
      'other-passkey',
    );
    const removed = await authenticator(lock.lockId);
    expect(await refusal(() => newPass(chain, who, month(now), removed.touch))).toBe('not-signed');
  });

  it('begins with the passkey just made, and asks for no other', async () => {
    const { phone } = await owned();
    expect(phone.asked).toEqual([[encodeBase64Url(phone.entry.credentialId)]]);
  });
});

describe('a Change that may be lost', () => {
  it("ends every pass, those of another browser's dropped one too", async () => {
    // The same button on two browsers, from one state. The control plane drops the laptop's.
    const { phone, who: laptop, chain, pass } = await inside();
    const owner = { accountId, browserKey: (await browser()).browserKey };
    const dropped = await newChange(chain, { signOut: true }, laptop, month(now), phone.touch);
    const taken = await newChange(chain, { signOut: true }, owner, month(now), phone.touch);
    const believed = await extend(chain, [dropped]);
    const machine = (await extend(chain, [taken])).state;
    const asked = await newPass(believed, laptop, month(now), phone.touch);
    for (const held of [pass, dropped, asked])
      expect(await refusal(() => verifyPass(machine, held, now))).toBe('epoch');
    for (const held of [dropped, asked])
      expect(await refusal(() => verifyPass(believed.state, held, now))).toBe('');
    expect(await refusal(() => verifyPass(machine, taken, now))).toBe('');
  });

  it('chooses new random bytes for each sign-out, and none otherwise', async () => {
    const { chain } = await inside();
    const { state } = chain;
    const [a, b] = [await edited(state, { signOut: true }), await edited(state, { signOut: true })];
    expect(a.epoch.length).toBe(32);
    expect(a.epoch).not.toEqual(state.epoch);
    expect(a.epoch).not.toEqual(b.epoch);
    const origins = [`${origin}:8443`];
    expect(await edited(state, { origins })).toMatchObject({ epoch: state.epoch, origins, locked: true });
  });

  it('asks for no touch for what no machine would read', async () => {
    // The most of each that a statement may have: names of 244 and 255 characters, RSA keys of 4096 bits.
    const lockId = new Uint8Array(32).fill(1);
    const longest = 'u'.repeat(255);
    const host = `${'a'.repeat(52)}.${`${'b'.repeat(63)}.`.repeat(2)}${'c'.repeat(63)}`;
    const size = (n: number) => [0x82, n >> 8, n & 0xff];
    const algorithm = [0x30, 0x0d, 6, 9, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 1, 1, 1, 5, 0];
    const before = [
      0x30,
      ...size(546),
      ...algorithm,
      3,
      ...size(527),
      0,
      0x30,
      ...size(522),
      2,
      ...size(513),
    ];
    const passkey = (n: number): Passkey => ({
      credentialId: new Uint8Array(1023).fill(n),
      algorithm: RS256,
      publicKey: Uint8Array.of(...before, 0, ...new Uint8Array(511).fill(0x80 + n), 1, 2, 3, 1, 0, 1),
      addedAt: now,
      aaguid: new Uint8Array(16),
      syncable: false,
      sealedName: new Uint8Array(92),
    });
    const { browserKey } = await browser();
    const eight = [...Array(8).keys()];
    const first = {
      lockId,
      accountId: longest,
      rpId: host,
      origins: eight.map((n) => `https://a${n}.${host}`),
      passkeys: eight.map(passkey),
      namesKeyId: lockId,
      pass: { lockId, accountId: longest, browserKey, issuedAt: now, notAfter: now + 60, epoch: lockId },
    };
    const touch = vi.fn();
    expect(await refusal(() => begin(first, touch))).toBe('size');
    expect(touch).not.toHaveBeenCalled();
    // One passkey fewer is asked for.
    await begin({ ...first, passkeys: first.passkeys.slice(1) }, touch).catch(() => {});
    expect(touch).toHaveBeenCalledOnce();
  });

  it('keeps the names key a lock has, whatever is asked for', async () => {
    const { chain } = await inside();
    const [id, another] = [new Uint8Array(32).fill(1), new Uint8Array(32).fill(2)];
    const named = await edited(chain.state, { namesKeyId: id });
    expect(named.namesKeyId).toEqual(id);
    const state = { ...chain.state, namesKeyId: id };
    for (const e of [{ namesKeyId: another }, {}, { signOut: true }, { off: true }])
      expect((await edited(state, e)).namesKeyId).toEqual(id);
  });

  it('signs everybody out when it removes a passkey, asked to or not', async () => {
    const { lock, phone, who, chain, pass } = await inside();
    const laptop = await authenticator(lock.lockId);
    const add = { passkeys: [...chain.state.passkeys, laptop.entry] };
    const two = await extend(chain, [await newChange(chain, add, who, month(now), phone.touch)]);
    expect(await refusal(() => verifyPass(two.state, pass, now))).toBe('');
    const theirs = await newPass(two, who, month(now), laptop.touch);
    const passkeys = [phone.entry];
    const one = await extend(two, [await newChange(two, { passkeys }, who, month(now), phone.touch)]);
    expect(await refusal(() => verifyPass(one.state, pass, now))).toBe('epoch');
    // Nor does its pass come back with it.
    const back = await extend(one, [await newChange(one, add, who, month(now), phone.touch)]);
    expect(await refusal(() => verifyPass(back.state, theirs, now))).toBe('epoch');
    // The same number of passkeys, and one of them another.
    const swapped = await edited(two.state, { passkeys: [phone.entry, (await authenticator(null)).entry] });
    expect(swapped.epoch).not.toEqual(two.state.epoch);
  });

  it("is asked for only under a chain known to be the owner's", async () => {
    // One the control plane made, with the owner's passkey in it: sound, and not the owner's.
    const { phone } = await owned();
    const theirs = await newLock();
    const host = await authenticator(theirs.lockId);
    const shown = await turnOn(theirs, [host.entry, phone.entry], host.touch);
    const chain = await openChain(theirs.lockId, shown);
    const who = { accountId, browserKey: (await browser()).browserKey };
    // Neither line compiles without the marks: that is the control.
    // @ts-expect-error a chain nobody joined
    expect(await refusal(() => newPass(chain, who, month(now), phone.touch))).toBe('other-passkey');
    // @ts-expect-error a chain nobody joined
    expect(await refusal(() => newChange(chain, {}, who, month(now), phone.touch))).toBe('other-passkey');
    // @ts-expect-error a chain nobody joined
    expect(await refusal(() => settle(chain, shown.first, chain))).toBe('');
    // Nor does it become the owner's by growing.
    const longer = await extend(chain, []);
    // @ts-expect-error a chain nobody joined
    expect(await refusal(() => newPass(longer, who, month(now), phone.touch))).toBe('other-passkey');
  });

  it('is sent again as it was, until a machine has it', async () => {
    const { lock, phone, history, who, chain, pass } = await inside();
    const laptop = await authenticator(lock.lockId);
    const passkeys = [...chain.state.passkeys, laptop.entry];
    const pending = await newChange(chain, { passkeys, signOut: true }, who, month(now), phone.touch);
    const shown = (changes: Uint8Array[]) => openChain(lock.lockId, { ...history, changes });

    const lost = await settle(chain, pending, await shown([]));
    expect(lost).toEqual({ what: 'send', chain, pending });
    expect(await refusal(() => verifyPass(lost.chain.state, pass, now))).toBe('');

    // Taken, and followed by another browser's.
    const one = await extend(chain, [pending]);
    const more = await newChange(one, { origins: [origin, `${origin}:8443`] }, who, month(now), laptop.touch);
    const done = await settle(chain, pending, await shown([pending, more]));
    expect([done.what, done.pending, done.chain.changes]).toEqual(['taken', null, [pending, more]]);
    expect(await refusal(() => verifyPass(done.chain.state, pending, now))).toBe('');
    // A machine that was off is behind a chain that has it.
    const next = await newChange(done.chain, {}, who, month(now), phone.touch);
    expect((await settle(done.chain, next, await shown([]))).what).toBe('send');
  });

  it('is given up when another took its place', async () => {
    const { lock, phone, history, who, chain } = await inside();
    const pending = await newChange(chain, { signOut: true }, who, month(now), phone.touch);
    const other = await newChange(chain, { signOut: true }, who, month(now), phone.touch);
    const theirs = await openChain(lock.lockId, { ...history, changes: [other] });
    const gone = await settle(chain, pending, theirs);
    expect(gone).toEqual({ what: 'lost', chain: theirs, pending: null });
    // Whoever had put the lost one in its chain would be stuck, and says so.
    const stuck = await extend(chain, [pending]);
    const next = await newChange(stuck, {}, who, month(now), phone.touch);
    expect(await settle(stuck, next, theirs)).toEqual({ what: 'fork', chain: stuck, pending: next });
  });

  it('turns Lock off with no pass, by any passkey', async () => {
    const { phone, who, chain } = await inside();
    const off = await extend(chain, [await newChange(chain, { off: true }, who, month(now), phone.touch)]);
    expect(off.state.locked).toBe(false);
    expect(await refusal(() => newChange(off, {}, who, month(now), phone.touch))).toBe('not-locked');
  });

  it('asks only passkeys that stay, and before the touch', async () => {
    const { lock, phone, who, chain } = await inside();
    const laptop = await authenticator(lock.lockId);
    const add = { passkeys: [phone.entry, laptop.entry] };
    const two = await extend(chain, [await newChange(chain, add, who, month(now), phone.touch)]);
    // By name: the one that is being added is of this lock too, and could answer in its place.
    expect(phone.asked.at(-1)).toEqual([encodeBase64Url(phone.entry.credentialId)]);
    const remove = { passkeys: [phone.entry] };
    const by = (touch: Touch) => refusal(() => newChange(two, remove, who, month(now), touch));
    expect(await by(phone.touch)).toBe('');
    expect(phone.asked.at(-1)).toEqual([encodeBase64Url(phone.entry.credentialId)]);
    // Were the one removed to answer all the same.
    expect(await by(laptop.touch)).toBe('not-signed');
    // Asked for by name a passkey may keep its lock to itself, but may not name another.
    expect(await by(saying(phone.touch, null))).toBe('');
    expect(await by(saying(phone.touch, new ArrayBuffer(0)))).toBe('');
    expect(await by(saying(phone.touch, new ArrayBuffer(32)))).toBe('other-passkey');
    // Signing others out asks by name as well.
    expect(await refusal(() => newChange(two, {}, who, month(now), phone.touch))).toBe('');
    expect(phone.asked.at(-1)).toEqual([phone, laptop].map((p) => encodeBase64Url(p.entry.credentialId)));
    // One that adds and removes: only the one that stays.
    const swap = { passkeys: [phone.entry, (await authenticator(lock.lockId)).entry] };
    expect(await refusal(() => newChange(two, swap, who, month(now), phone.touch))).toBe('');
    expect(phone.asked.at(-1)).toEqual([encodeBase64Url(phone.entry.credentialId)]);
    const before = phone.touches();
    const stranger = { passkeys: [(await authenticator(lock.lockId)).entry] };
    expect(await refusal(() => newChange(two, stranger, who, month(now), phone.touch))).toBe(
      'no-passkey-stays',
    );
    expect(phone.touches()).toBe(before);
    // Turning Lock off takes no pass along, so whoever signs need not stay.
    expect(
      await refusal(() => newChange(two, { ...stranger, off: true }, who, month(now), phone.touch)),
    ).toBe('');
    expect(phone.asked.at(-1)).toEqual([phone, laptop].map((p) => encodeBase64Url(p.entry.credentialId)));
  });

  it('ends every pass when Lock is turned off and on', async () => {
    const { phone, who, chain, pass } = await inside();
    const lock = await newLock();
    const again = await turnOn(lock, [phone.entry], async (o) => {
      const a = await phone.touch(o);
      return { ...a, response: { ...a.response, userHandle: buffer(lock.lockId) } };
    });
    const { state } = await openChain(lock.lockId, again);
    const later = await newChange(chain, { signOut: true }, who, month(now), phone.touch);
    for (const held of [pass, later])
      expect(await refusal(() => verifyPass(state, held, now))).toBe('other-lock');
    // The old passkey says which lock it is of, so the person learns why it will not do.
    const c = await loadChain(lock.lockId, again);
    expect(await refusal(() => newPass(c, who, month(now), phone.touch))).toBe('other-passkey');
  });
});
