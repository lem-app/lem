// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

// o and the key never leave this origin. With no record for i the code is burnt first,
// so a code reaching a window that did not start its open is dead at once.

import { ProblemError } from '@/api/client';
import { binding, codeHash, newKey, publicJwk, randomB64, sign, thumbprint } from './keys';
import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import type { TabApiLike } from './api';
import { LockHeldTooLong, locked, type Locks, type TabSession } from './session';
import type { TabStore } from './store';

const T_LABEL = /^t[a-z2-7]{20}$/;

export function dashboardTabUrl(
  cpOrigin: string,
  label: string,
  i: string,
  b: string,
  w: string | null,
): string {
  if (!T_LABEL.test(label)) throw new Error('not a tab label');
  return `${cpOrigin}/tab/${label}#i=${i}&b=${b}${w === null ? '' : `&w=${w}`}`;
}

export async function startOpen(
  store: TabStore,
  o: { cpOrigin: string; label: string; path: string | null; w: string | null; now: number },
): Promise<string> {
  const pair = await newKey();
  const jwk = await publicJwk(pair.publicKey);
  const jkt = encodeBase64Url(await thumbprint(jwk));
  const i = randomB64(16);
  const secret = randomB64(32);
  await store.putPending({ i, key: pair.privateKey, jwk, jkt, o: secret, path: o.path, time: o.now }, o.now);
  return dashboardTabUrl(o.cpOrigin, o.label, i, await binding(secret, jkt), o.w);
}

export type Landed = { state: 'live'; path: string | null } | { state: 'refused' } | { state: 'no_record' };

export async function land(
  d: { origin: string; api: TabApiLike; store: TabStore; locks: Locks; session: TabSession; now: number },
  i: string | null,
  code: string | null,
): Promise<Landed> {
  const rec = i === null ? null : await d.store.takePending(i, d.now);
  if (rec === null) {
    if (code !== null) await d.api.session({ code }).catch(() => {});
    return { state: 'no_record' };
  }
  if (code === null) return { state: 'refused' };
  try {
    return await locked(d.locks, 'exclusive', async (held) => {
      const sig = await sign(rec.key, 'session', d.origin, [await codeHash(code)]);
      const r = await d.api.session({ code, o: rec.o, jwk: rec.jwk, sig });
      if (r.state !== 'live') return { state: 'refused' } as const;
      // Let go at LOCK_HOLD_MS: another window's later exchange may have made its key current
      // since, which this one must not overwrite.
      if (!held()) throw new LockHeldTooLong();
      await d.store.setCurrent({ key: rec.key, jkt: rec.jkt, since: d.now });
      d.session.take(r);
      return { state: 'live', path: rec.path } as const;
    });
  } catch (e) {
    if (e instanceof ProblemError && e.problem.code === 'not_found') return { state: 'refused' };
    throw e;
  }
}
