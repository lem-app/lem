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

// Tidiness, not a control: the guest's browser is his.

import type { ShareItem } from '@/api/types';
import { isAppShare, isOver } from '@/lib/sharing';
import { forgetFramed, framedAt, readOrigins, recordOrigin, writeOrigins, type OriginEntry } from './origins';
import { CLEAR_KEY, clearPending, pendingClears, unpend, whenNoFrames } from './signout';

export interface GuestTidyDeps {
  storage: Storage;
  cpOrigin: string;
  userId: string;
  core: (ids: { cpOrigin: string; userId: string; machineId: string; resourceId: string }) => Promise<string>;
  reread: () => Promise<readonly ShareItem[] | null>;
  clearOrigin: (e: OriginEntry) => Promise<boolean>;
  gate?: (run: () => Promise<void>) => Promise<boolean>;
  now?: () => number;
}

const same = (a: OriginEntry, b: OriginEntry) => a.user_id === b.user_id && a.core === b.core;
const where = (s: ShareItem) => `${s.machine_id} ${s.resource}`;

function endedApps(shared: readonly ShareItem[]): string[] {
  const apps = shared.filter(isAppShare);
  const open = new Set(apps.filter((s) => !isOver(s)).map(where));
  return [...new Set(apps.filter((s) => isOver(s) && !open.has(where(s))).map(where))];
}

// `shared` may be a poll old and another tab may have opened a new share since: the list is read
// again,
// and an origin framed by any tab after that read was asked for stays (markFramed).
export async function tidyEndedAppShares(deps: GuestTidyDeps, shared: readonly ShareItem[]): Promise<void> {
  const now = deps.now ?? Date.now;
  const originOf = async (w: string): Promise<OriginEntry> => {
    const [machineId = '', resourceId = ''] = w.split(' ');
    const core = await deps.core({ cpOrigin: deps.cpOrigin, userId: deps.userId, machineId, resourceId });
    return { user_id: deps.userId, core };
  };
  const recordedNow = (e: OriginEntry) => readOrigins(deps.storage).some((r) => same(r, e));
  const candidates: { w: string; e: OriginEntry }[] = [];
  for (const w of endedApps(shared)) {
    const e = await originOf(w);
    if (recordedNow(e)) candidates.push({ w, e });
  }
  if (candidates.length === 0) return;
  const asked = now();
  const fresh = await deps.reread();
  if (fresh === null) return;
  // Every active share is in the list (only invitations past the first page are left out): an app
  // absent from it is open through none.
  const open = new Set(fresh.filter((s) => isAppShare(s) && !isOver(s)).map(where));
  // From here to the move nothing is awaited in this tab.
  const moving = candidates
    .filter(({ w, e }) => !open.has(w) && recordedNow(e) && framedAt(deps.storage, e) < asked)
    .map(({ e }) => e);
  if (moving.length === 0) return;
  const pending = pendingClears(deps.storage);
  for (const e of moving) if (!pending.some((p) => same(p, e))) pending.push(e);
  // Pending first: an entry is never on neither list, so a sign-out in between still clears it.
  writeOrigins(deps.storage, pending, CLEAR_KEY);
  writeOrigins(
    deps.storage,
    readOrigins(deps.storage).filter((r) => !moving.some((m) => same(m, r))),
  );
  // Another tab's frame() can land between the check and the writes: one marked since goes back.
  const back = moving.filter((e) => framedAt(deps.storage, e) >= asked);
  for (const e of back) {
    recordOrigin(deps.storage, e);
    unpend(deps.storage, e);
  }
  const moved = moving.filter((e) => !back.some((b) => same(b, e)));
  forgetFramed(deps.storage, moved);
  if (moved.length === 0) return;
  await clearPending(deps, {
    only: (e) => moved.some((m) => same(m, e)),
    gate: deps.gate ?? whenNoFrames,
  });
}
