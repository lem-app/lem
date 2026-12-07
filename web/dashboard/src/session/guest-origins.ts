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

/**
 * ADR-0013 §7.1: when an app shared with the user ends, the dashboard
 * clears that one origin as sign-out does (ADR-0003 §9.4), once no tab
 * frames it. Tidiness, not a control: the guest's browser is his.
 *
 * The guest's frame of a shared app is on his own label (core over the
 * control plane, his user ID, the owner's machine and the app), recorded
 * in lem.origins.v1 like his own apps (Workspace.frame), so sign-out
 * clears it with the rest. Here an ended share's entry moves from the
 * recorded list to the pending one and is cleared while no tab holds
 * frames (whenNoFrames); one that cannot be cleared now stays pending, and
 * a later load clears it (clearOnLoad). Opened again through a new share,
 * the frame takes it off the pending list (unpend), as for any origin.
 * Nothing moves while another share of the same app is still open.
 */

import type { ShareItem } from '@/api/types';
import { isAppShare, isOver } from '@/lib/sharing';
import { forgetFramed, framedAt, readOrigins, recordOrigin, writeOrigins, type OriginEntry } from './origins';
import { CLEAR_KEY, clearPending, pendingClears, unpend, whenNoFrames } from './signout';

export interface GuestTidyDeps {
  storage: Storage;
  cpOrigin: string;
  /** The signed-in user: the guest. */
  userId: string;
  /** lem-label.js originCore. */
  core: (ids: { cpOrigin: string; userId: string; machineId: string; resourceId: string }) => Promise<string>;
  /** Shared with me, read again from the control plane now; null when it
   * could not be (then nothing moves this pass). */
  reread: () => Promise<readonly ShareItem[] | null>;
  clearOrigin: (e: OriginEntry) => Promise<boolean>;
  gate?: (run: () => Promise<void>) => Promise<boolean>;
  now?: () => number;
}

const same = (a: OriginEntry, b: OriginEntry) => a.user_id === b.user_id && a.core === b.core;
const where = (s: ShareItem) => `${s.machine_id} ${s.resource}`;

/** The apps of `shared` with an ended share and no open one. */
function endedApps(shared: readonly ShareItem[]): string[] {
  const apps = shared.filter(isAppShare);
  const open = new Set(apps.filter((s) => !isOver(s)).map(where));
  return [...new Set(apps.filter((s) => isOver(s) && !open.has(where(s))).map(where))];
}

/**
 * The origins of the app shares in `shared` (Shared with me) that are
 * over, with no open share of the same app: moved to pending and cleared,
 * gated. Resolves once the pass is done (or skipped by the gate).
 *
 * `shared` may be a poll old, and another tab may have opened a new share
 * of the same app since. So nothing moves on it alone: the list is read
 * again, and an app open in that fresh list stays; and an origin framed by
 * any tab after that read was asked for stays too (markFramed), whatever
 * the list says. Between the two, an open that the fresh list does not
 * show began after it was asked for, and is caught by its frame time.
 */
export async function tidyEndedAppShares(deps: GuestTidyDeps, shared: readonly ShareItem[]): Promise<void> {
  const now = deps.now ?? Date.now;
  const originOf = async (w: string): Promise<OriginEntry> => {
    const [machineId = '', resourceId = ''] = w.split(' ');
    const core = await deps.core({ cpOrigin: deps.cpOrigin, userId: deps.userId, machineId, resourceId });
    return { user_id: deps.userId, core };
  };
  const recordedNow = (e: OriginEntry) => readOrigins(deps.storage).some((r) => same(r, e));
  // Only what this browser framed (an origin never recorded has nothing):
  // with none, the list is not read again.
  const candidates: { w: string; e: OriginEntry }[] = [];
  for (const w of endedApps(shared)) {
    const e = await originOf(w);
    if (recordedNow(e)) candidates.push({ w, e });
  }
  if (candidates.length === 0) return;
  const asked = now();
  const fresh = await deps.reread();
  if (fresh === null) return;
  // Every active share is in the list (only invitations past the first
  // page are left out, and none opens anything): an app absent from it is
  // open through none.
  const open = new Set(fresh.filter((s) => isAppShare(s) && !isOver(s)).map(where));
  // From here to the move nothing is awaited in this tab: no share of it
  // open in the fresh list, still recorded, and not framed since `asked`.
  const moving = candidates
    .filter(({ w, e }) => !open.has(w) && recordedNow(e) && framedAt(deps.storage, e) < asked)
    .map(({ e }) => e);
  if (moving.length === 0) return;
  const pending = pendingClears(deps.storage);
  for (const e of moving) if (!pending.some((p) => same(p, e))) pending.push(e);
  // Pending first: an entry is never on neither list, so a sign-out in
  // between still clears it.
  writeOrigins(deps.storage, pending, CLEAR_KEY);
  writeOrigins(
    deps.storage,
    readOrigins(deps.storage).filter((r) => !moving.some((m) => same(m, r))),
  );
  // Another tab's frame() (record, mark, unpend) can land between the
  // check and the writes: one marked since goes back to it.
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
