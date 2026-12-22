// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { describe, expect, it } from 'vitest';
import { checkPass, extend, newLock, type Chain, type History } from './chain';
import { concat, LockError, sha256, text } from './codec';
import { signProof } from './proof';
import { verifyPass } from './state';
import {
  encodeChange,
  encodeChangeWithPass,
  encodeFirst,
  ES256,
  head,
  type Pass,
  type Passkey,
  type Trust,
} from './statements';
import { join, newPass, sign, type Touch } from './touch';
import { endorse, verifyEndorsement } from './vouch';

const now = 1_800_000_000;
const rpId = 'lem.example';
const origin = 'https://lem.example';
const accountId = 'u_1';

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
async function authenticator(lockId: Uint8Array | null) {
  const keys = await pair();
  const credentialId = crypto.getRandomValues(new Uint8Array(16));
  const entry: Passkey = {
    credentialId,
    algorithm: ES256,
    publicKey: new Uint8Array(await crypto.subtle.exportKey('spki', keys.publicKey)),
    addedAt: now,
    aaguid: new Uint8Array(16),
    syncable: false,
  };
  let touches = 0;
  const touch: Touch = async (o) => {
    touches++;
    expect(o.allowCredentials).toEqual([]);
    const challenge = encodeBase64Url(o.challenge as Uint8Array);
    const client = text(JSON.stringify({ type: 'webauthn.get', challenge, origin }));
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
  return { entry, touch, touches: () => touches };
}

type Authenticator = Awaited<ReturnType<typeof authenticator>>;

async function browser() {
  const { publicKey, privateKey } = await pair();
  return { key: privateKey, browserKey: new Uint8Array(await crypto.subtle.exportKey('raw', publicKey)) };
}

// Turns Lock on with this set, by a passkey in it.
async function turnOn(
  lock: Awaited<ReturnType<typeof newLock>>,
  passkeys: Passkey[],
  touch: Touch,
): Promise<History> {
  const { lockId } = lock;
  const { browserKey } = await browser();
  const pass = { lockId, accountId, browserKey, issuedAt: now, notAfter: now + 60, epoch: 1 };
  const statement = encodeFirst({ lockId, accountId, rpId, origins: [origin], passkeys, pass });
  return {
    first: await sign(lockId, rpId, statement, touch),
    genesis: await lock.genesis(statement),
    changes: [],
  };
}

async function owned() {
  const lock = await newLock();
  const phone = await authenticator(lock.lockId);
  return { lock, phone, history: await turnOn(lock, [phone.entry], phone.touch) };
}

const nextOf = async (c: Chain, t: Partial<Trust> = {}): Promise<Trust> => ({
  ...c.state,
  seq: c.state.seq + 1,
  epoch: c.state.epoch + 1,
  prev: await head(c.state),
  ...t,
});

describe('a browser that knows no lock', () => {
  it('gets the chain and a pass from one touch', async () => {
    const { phone, history } = await owned();
    const { browserKey } = await browser();
    const before = phone.touches();
    const { chain, pass } = await join(history, { accountId, browserKey }, now, phone.touch);
    expect(phone.touches()).toBe(before + 1);
    expect((await checkPass(chain, pass, now)).browserKey).toEqual(browserKey);
    const again = await newPass(chain, { accountId, browserKey }, now + 5, phone.touch);
    expect((await checkPass(chain, again, now + 5)).issuedAt).toBe(now + 5);
  });

  it("believes no lock of somebody else's that has the owner's passkey in it", async () => {
    const { phone } = await owned();
    const theirs = await newLock();
    const host = await authenticator(theirs.lockId);
    const shown = await turnOn(theirs, [host.entry, phone.entry], host.touch);
    const { browserKey } = await browser();
    expect(await refusal(() => join(shown, { accountId, browserKey }, now, phone.touch))).toBe('other-lock');
  });

  it('believes no passkey that does not say which lock it is of', async () => {
    const { lock, phone, history } = await owned();
    const { browserKey } = await browser();
    const silent: Touch = async (o) => {
      const a = await phone.touch(o);
      return { ...a, response: { ...a.response, userHandle: null } };
    };
    expect(await refusal(() => join(history, { accountId, browserKey }, now, silent))).toBe('lock-id');
    // Nor one that is of the lock and not in its set.
    const removed = await authenticator(lock.lockId);
    expect(await refusal(() => join(history, { accountId, browserKey }, now, removed.touch))).toBe(
      'not-signed',
    );
  });

  it("asks for no touch for another account's lock, or for one that is off", async () => {
    const { phone, history } = await owned();
    const { browserKey } = await browser();
    const { chain } = await join(history, { accountId, browserKey }, now, phone.touch);
    const off = await sign(
      chain.state.lockId,
      rpId,
      encodeChange(await nextOf(chain, { locked: false })),
      phone.touch,
    );
    const before = phone.touches();
    const other = { accountId: 'u_2', browserKey };
    expect(await refusal(() => join(history, other, now, phone.touch))).toBe('other-account');
    const over = await extend(chain, [off]);
    expect(await refusal(() => newPass(over, { accountId, browserKey }, now, phone.touch))).toBe(
      'not-locked',
    );
    expect(phone.touches()).toBe(before);
  });
});

describe('a pass signed with a Change', () => {
  async function dropped(phone: Authenticator, chain: Chain) {
    const b = await browser();
    const next = await nextOf(chain);
    const p: Pass = { ...next, browserKey: b.browserKey, issuedAt: now, notAfter: now + 60 };
    const { lockId } = chain.state;
    return {
      key: b.key,
      signed: await sign(lockId, rpId, encodeChangeWithPass(next, p), phone.touch),
      // Another Change to the same epoch.
      instead: await sign(
        lockId,
        rpId,
        encodeChange({ ...next, origins: [origin, `${origin}:8443`] }),
        phone.touch,
      ),
    };
  }

  it('counts only where the Change was taken', async () => {
    const { phone, history } = await owned();
    const { browserKey } = await browser();
    const { chain } = await join(history, { accountId, browserKey }, now, phone.touch);
    const { key, signed, instead } = await dropped(phone, chain);
    const machine = { cpOrigin: origin, accountId, machineId: 'm_1', keyVersion: 1 };
    const m = { ...machine, machineKey: new Uint8Array(32).fill(0x58, 0, 1).fill(0x66, 1) };
    const vouched = await endorse(key, m, signed);

    const taken = await extend(chain, [signed]);
    expect(await refusal(() => checkPass(taken, signed, now))).toBe('');
    expect(await refusal(() => verifyEndorsement(taken, vouched, m, now))).toBe('');

    const other = await extend(chain, [instead]);
    // The state alone cannot tell.
    expect(await refusal(() => verifyPass(other.state, signed, now))).toBe('');
    expect(await refusal(() => checkPass(other, signed, now))).toBe('head');
    expect(await refusal(() => verifyEndorsement(other, vouched, m, now))).toBe('not-endorsed');
    // The pass in the first state is of every chain.
    expect(await refusal(() => checkPass(chain, history.first, now))).toBe('');
  });
});
