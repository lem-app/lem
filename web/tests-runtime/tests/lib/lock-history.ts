// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A lock's signed history, as docs/protocol/lock.md writes it, put into a browser that has unlocked. The
// fake machine reads no lock, so this is where a spec gets one from.

import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import type { Page } from '@playwright/test';
import { D, U1 } from './rt.ts';

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest();
const domain = (tag: string) => Buffer.from(`${tag}\0`);
const prefixed = (b: Buffer | string) => {
  const v = Buffer.from(b);
  return Buffer.concat([Buffer.of(v.length >> 8, v.length & 0xff), v]);
};
const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeInt32BE(n);
  return b;
};
const u64 = (n: number) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(n));
  return b;
};
const pair = () => generateKeyPairSync('ec', { namedCurve: 'P-256' });
const point = (k: KeyObject) => (k.export({ type: 'spki', format: 'der' }) as Buffer).subarray(-65);
// Of the two signatures that are each good, the one with the low half's s, as Lock takes no other.
function raw(k: KeyObject, b: Buffer): Buffer {
  for (;;) {
    const sig = sign('sha256', b, { key: k, dsaEncoding: 'ieee-p1363' });
    if ((sig[32] ?? 0) < 0x7f) return sig;
  }
}

export interface Passkey {
  id: Buffer;
  key: KeyObject;
  spki: Buffer;
  aaguid: Buffer;
  addedAt: number;
}

export const DAY = 86_400;
export const now = (): number => Math.floor(Date.now() / 1000);

export function passkey(aaguid: string, addedAt = now()): Passkey {
  const { privateKey, publicKey } = pair();
  const spki = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  return { id: randomBytes(16), key: privateKey, spki, aaguid: Buffer.from(aaguid.replaceAll('-', ''), 'hex'), addedAt };
}

const RP_ID = new URL(D).hostname;

const set = (passkeys: Passkey[]) =>
  Buffer.concat([
    prefixed(RP_ID),
    Buffer.of(1),
    prefixed(D),
    Buffer.of(passkeys.length),
    ...passkeys.map((p) =>
      Buffer.concat([prefixed(p.id), u32(-7), prefixed(p.spki), u64(p.addedAt), p.aaguid, Buffer.of(1)]),
    ),
  ]);

function signed(statement: Buffer, by: Passkey): Buffer {
  const client = Buffer.from(
    JSON.stringify({ type: 'webauthn.get', challenge: sha256(statement).toString('base64url'), origin: D }),
  );
  const data = Buffer.concat([sha256(Buffer.from(RP_ID)), Buffer.of(5, 0, 0, 0, 0)]);
  const signature = sign('sha256', Buffer.concat([data, sha256(client)]), by.key);
  return Buffer.concat([statement, by.id, data, client, signature].map(prefixed));
}

/** What the lock became, one step after another. Signed by the first passkey of the lock. */
export type Step = Passkey[] | 'off';

export interface Made {
  lock: string;
  heads: string[];
  epoch: Buffer;
  // The first statement's epoch, which one that took a passkey out has ended.
  before: Buffer;
  chain: Record<'lockId' | 'first' | 'genesis', number[]> & { changes: number[][] };
  me: { key: number[]; browserKey: number[]; pass: number[] };
}

/** life: how long the browser's pass is good for, in seconds. */
export function made(start: Passkey[], steps: Step[], life = 30 * DAY): Made {
  const [by] = start;
  if (by === undefined) throw new Error('a lock has a passkey');
  const once = pair();
  const lockId = sha256(Buffer.concat([domain('lem-lock-id-v1'), point(once.publicKey)]));
  const browser = pair();
  const browserKey = point(browser.publicKey);
  const who = Buffer.concat([lockId, prefixed(U1)]);
  const from = now() - 300;
  const pass = Buffer.concat([
    domain('lem-lock-pass-v1'),
    who,
    prefixed(browserKey),
    u64(from),
    u64(from + life),
    lockId,
  ]);
  const statement = Buffer.concat([domain('lem-lock-first-v1'), who, set(start), prefixed(pass)]);
  const first = signed(statement, by);
  const genesis = Buffer.concat([
    point(once.publicKey),
    raw(once.privateKey, Buffer.concat([domain('lem-lock-genesis-v1'), sha256(statement)])),
  ]);
  let epoch: Buffer = lockId;
  let has = start;
  const rest = (seq: number, prev: Buffer, locked: boolean) =>
    Buffer.concat([who, u32(seq), epoch, prev, Buffer.of(locked ? 1 : 0), set(has)]);
  const headOf = (state: Buffer) =>
    sha256(Buffer.concat([domain('lem-lock-head-v1'), domain('lem-lock-state-v1'), state]));
  const heads = [headOf(rest(1, Buffer.alloc(32), true))];
  const changes = steps.map((step, i) => {
    const next = step === 'off' ? has : step;
    if (has.some((p) => !next.includes(p))) epoch = randomBytes(32);
    has = next;
    const state = rest(i + 2, heads[i] ?? Buffer.alloc(32), step !== 'off');
    heads.push(headOf(state));
    return [...signed(Buffer.concat([domain('lem-lock-change-v1'), state]), by)];
  });
  return {
    lock: lockId.toString('base64url'),
    heads: heads.map((h) => h.toString('base64url')),
    epoch,
    before: lockId,
    chain: { lockId: [...lockId], first: [...first], genesis: [...genesis], changes },
    me: {
      key: [...(browser.privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer)],
      browserKey: [...browserKey],
      pass: [...first],
    },
  };
}

export interface Listed {
  id: string;
  pub: Buffer;
}
export const keyIdOf = (pub: Buffer): Buffer => sha256(Buffer.from(`{"crv":"Ed25519","kty":"OKP","x":"${pub.toString('base64url')}"}`));

/** The machines in the network, in ascending order of ID, as a passkey signed them. */
export function rosterOf(m: Made, by: Passkey, epoch: Buffer, seq: number, machines: Listed[]) {
  const statement = Buffer.concat([
    domain('lem-net-roster-v1'),
    Buffer.from(m.chain.lockId),
    prefixed(U1),
    epoch,
    u32(seq),
    Buffer.of(machines.length),
    ...machines.map((x) => Buffer.concat([prefixed(x.id), u32(1), prefixed('Ed25519'), keyIdOf(x.pub)])),
  ]);
  const head = sha256(Buffer.concat([domain('lem-net-roster-head-v1'), statement]));
  return { epoch, seq, head, signed: signed(statement, by) };
}

/** What a browser noted of the lock when the person last looked at it. */
export interface Note {
  lock: string;
  head: string;
  at: number;
  own: string[];
  say: 'count' | 'again' | null;
  freed: boolean;
}

/** The page has to be loaded again to read it. */
export async function keep(page: Page, m: Made, note: Note | null): Promise<void> {
  await page.evaluate(
    async ({ chain, me, account, note }) => {
      const bytes = (b: number[]) => new Uint8Array(b);
      const ec = { name: 'ECDSA', namedCurve: 'P-256' };
      const key = await crypto.subtle.importKey('pkcs8', bytes(me.key), ec, false, ['sign']);
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open('lem-lock', 1);
        open.onupgradeneeded = () => {
          for (const s of ['chains', 'ended', 'pending', 'me', 'machines']) open.result.createObjectStore(s);
        };
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      const tx = db.transaction(['chains', 'me'], 'readwrite');
      const { lockId, first, genesis, changes } = chain;
      tx.objectStore('chains').put(
        {
          account,
          lockId: bytes(lockId),
          first: bytes(first),
          genesis: bytes(genesis),
          changes: changes.map(bytes),
        },
        account,
      );
      tx.objectStore('me').put(
        { key, browserKey: bytes(me.browserKey), pass: bytes(me.pass), outs: '0' },
        account,
      );
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
      db.close();
      localStorage.setItem(`lem.lock.v1:${account}`, 'on');
      if (note !== null) localStorage.setItem(`lem.lock-seen.v1:${account}`, JSON.stringify(note));
      else localStorage.removeItem(`lem.lock-seen.v1:${account}`);
    },
    { chain: m.chain, me: m.me, account: U1, note },
  );
}
