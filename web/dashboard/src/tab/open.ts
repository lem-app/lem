// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// o and the key never leave this origin. With no record for i the code is burnt first,
// so a code reaching a window that did not start its open is dead at once.
// Under Lock the control plane knows i and the code, and may bring a landing of its own before the
// dashboard's: an open that sent a key goes live only with the dashboard's answer to it.

import { ProblemError } from '@/api/client';
import { binding, codeHash, newKey, publicJwk, randomB64, sign, thumbprint } from './keys';
import { originCore } from '@lem/runtime/lem-label.js';
import { decodeBase64Url, encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { isShort, newTabKey, readHandover } from '@/lock/tab';
import type { Landing } from './address';
import type { TabApiLike } from './api';
import { noteRun } from './run';
import { LockHeldTooLong, locked, TabSession, type Locks, type TabSessionDeps } from './session';
import type { Held, PendingOpen, TabStore } from './store';

const T_LABEL = /^t[a-z2-7]{20}$/;

export function dashboardTabUrl(
  cpOrigin: string,
  label: string,
  i: string,
  b: string,
  w: string | null,
  more = '',
): string {
  if (!T_LABEL.test(label)) throw new Error('not a tab label');
  return `${cpOrigin}/tab/${label}#i=${i}&b=${b}${w === null ? '' : `&w=${w}`}${more}`;
}

export async function startOpen(
  store: TabStore,
  o: {
    cpOrigin: string;
    label: string;
    path: string | null;
    w: string | null;
    now: number;
    // The dashboard asked for a key, for the open w names; r: an earlier open here, whose page is kept.
    lock?: { r: string | null };
    // The machine turned this tab away for a lock.
    refused?: true;
  },
): Promise<string> {
  const pair = await newKey();
  const jwk = await publicJwk(pair.publicKey);
  const jkt = encodeBase64Url(await thumbprint(jwk));
  const i = randomB64(16);
  const secret = randomB64(32);
  const rec: PendingOpen = { i, key: pair.privateKey, jwk, jkt, o: secret, path: o.path, time: o.now };
  let more = o.refused === true && o.w === null ? '&l=1' : '';
  if (o.lock !== undefined && o.w !== null) {
    const { key, pub } = await newTabKey();
    rec.lock = { key, pub, n: randomB64(16) };
    more = `&k=${encodeBase64Url(pub)}&n=${rec.lock.n}`;
    if (o.lock.r !== null) rec.path = (await store.takePending(o.lock.r, o.now))?.path ?? rec.path;
  }
  await store.putPending(rec, o.now);
  return dashboardTabUrl(o.cpOrigin, o.label, i, await binding(secret, jkt), o.w, more);
}

export type LandLock = NonNullable<Extract<Landing, { kind: 'land' }>['lock']>;

const same = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

// What this open may hold from now on: null for nothing, 'kept' for what it holds already, undefined
// when the answer is not the dashboard's to this very open, or not for this resource and this key.
async function answered(
  myCore: string,
  mine: NonNullable<PendingOpen['lock']>,
  got: LandLock | undefined,
): Promise<Held | 'kept' | null | undefined> {
  if (got === undefined || got.n !== mine.n) return undefined;
  // Only off makes a tab forget. A dashboard whose storage was cleared knows of no lock either.
  if (got.word !== undefined) return got.word === 'off' ? null : 'kept';
  try {
    const h = readHandover(decodeBase64Url(got.d));
    if (h === null || !same(h.tabKey, mine.pub)) return undefined;
    // Of the dashboard's origin too, so a handover of another one is no more this tab's.
    const core = await originCore({
      cpOrigin: h.cpOrigin,
      userId: h.accountId,
      machineId: h.machineId,
      resourceId: h.resource,
    });
    if (core !== myCore) return undefined;
    return { handover: h, key: mine.key, ...(isShort(h) ? { run: noteRun() } : {}) };
  } catch {
    return undefined;
  }
}

// What one sign-in let the tab do is not the next one's, who may have been asked for no passkey.
async function letGoOfTheLast(d: Omit<TabSessionDeps, 'now'>): Promise<void> {
  const held = await d.store.held();
  if (held === null || held.handover.delegation === null) return;
  const { origin, api, store, locks } = d;
  const was = await new TabSession({ origin, api, store, locks }).refresh().catch(() => null);
  if (was?.state !== 'live' && was?.state !== 'rekeyed') await d.store.letGo();
}

export type Landed = { state: 'live'; path: string | null } | { state: 'refused' } | { state: 'no_record' };

export async function land(
  d: {
    origin: string;
    core: string;
    api: TabApiLike;
    store: TabStore;
    locks: Locks;
    session: TabSession;
    now: number;
  },
  i: string | null,
  code: string | null,
  lock?: LandLock,
  name?: string,
): Promise<Landed> {
  const rec = i === null ? null : await d.store.takePending(i, d.now);
  const burn = async () => {
    if (code !== null) await d.api.session({ code }).catch(() => {});
  };
  if (rec === null) {
    await burn();
    return { state: 'no_record' };
  }
  if (code === null) return { state: 'refused' };
  let hold: Held | 'kept' | null | undefined;
  if (rec.lock !== undefined || lock !== undefined) {
    hold = rec.lock === undefined ? undefined : await answered(d.core, rec.lock, lock);
    if (hold === undefined) {
      await burn();
      return { state: 'refused' };
    }
  }
  if (hold === undefined || hold === 'kept') await letGoOfTheLast(d);
  try {
    return await locked(d.locks, 'exclusive', async (held) => {
      const sig = await sign(rec.key, 'session', d.origin, [await codeHash(code)]);
      const r = await d.api.session({ code, o: rec.o, jwk: rec.jwk, sig });
      if (r.state !== 'live') return { state: 'refused' } as const;
      // Let go at LOCK_HOLD_MS: another window's later exchange may have made its key current
      // since, which this one must not overwrite.
      if (!held()) throw new LockHeldTooLong();
      await d.store.setCurrent(
        { key: rec.key, jkt: rec.jkt, since: d.now },
        hold === 'kept' ? undefined : hold,
        name,
      );
      d.session.take(r);
      return { state: 'live', path: rec.path } as const;
    });
  } catch (e) {
    if (e instanceof ProblemError && e.problem.code === 'not_found') return { state: 'refused' };
    throw e;
  }
}
