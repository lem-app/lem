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
import { readOrigins, writeOrigins, type OriginEntry } from './origins';
import { CLEAR_KEY, clearPending, pendingClears, whenNoFrames } from './signout';

export interface GuestTidyDeps {
  storage: Storage;
  cpOrigin: string;
  /** The signed-in user: the guest. */
  userId: string;
  /** lem-label.js originCore. */
  core: (ids: { cpOrigin: string; userId: string; machineId: string; resourceId: string }) => Promise<string>;
  clearOrigin: (e: OriginEntry) => Promise<boolean>;
  gate?: (run: () => Promise<void>) => Promise<boolean>;
}

const same = (a: OriginEntry, b: OriginEntry) => a.user_id === b.user_id && a.core === b.core;
const where = (s: ShareItem) => `${s.machine_id} ${s.resource}`;

/**
 * The origins of the app shares in `shared` (Shared with me) that are
 * over, with no open share of the same app: moved to pending and cleared,
 * gated. Resolves once the pass is done (or skipped by the gate).
 */
export async function tidyEndedAppShares(deps: GuestTidyDeps, shared: readonly ShareItem[]): Promise<void> {
  const apps = shared.filter(isAppShare);
  const open = new Set(apps.filter((s) => !isOver(s)).map(where));
  const ended = [...new Set(apps.filter((s) => isOver(s) && !open.has(where(s))).map(where))];
  if (ended.length === 0) return;
  const entries: OriginEntry[] = [];
  for (const w of ended) {
    const [machineId = '', resourceId = ''] = w.split(' ');
    const core = await deps.core({ cpOrigin: deps.cpOrigin, userId: deps.userId, machineId, resourceId });
    entries.push({ user_id: deps.userId, core });
  }
  // Only what this browser framed: an origin never recorded has nothing.
  const recorded = readOrigins(deps.storage);
  const moving = entries.filter((e) => recorded.some((r) => same(r, e)));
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
  await clearPending(deps, {
    only: (e) => moving.some((m) => same(m, e)),
    gate: deps.gate ?? whenNoFrames,
  });
}
