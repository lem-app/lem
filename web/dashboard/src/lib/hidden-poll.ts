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

// Each read is a new setTimeout from the end of the last, so throttled hidden timers make it later,
// never stacked.
// Each read refreshes the session's idle clock: reads stop after HIDDEN_MAX_MS hidden (wall clock),
// bounding
// how long a forgotten tab delays idle expiry.

import { ProblemError } from '@/api/client';

export const HIDDEN_POLL_MS = 60_000;
export const HIDDEN_JITTER_MS = 5_000;
export const HIDDEN_BACKOFF_MAX_MS = 15 * 60_000;
export const HIDDEN_MAX_MS = 24 * 60 * 60_000;

export type HiddenRead = () => Promise<'ok' | 'stop'>;

export function refused(e: unknown): boolean {
  return e instanceof ProblemError && (e.problem.status === 401 || e.problem.status === 403);
}

export interface HiddenPollDeps {
  doc?: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>;
  random?: () => number;
  now?: () => number;
}

export function pollWhileHidden(reads: readonly HiddenRead[], deps: HiddenPollDeps = {}): () => void {
  const doc = deps.doc ?? document;
  const random = deps.random ?? Math.random;
  const now = deps.now ?? Date.now;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let failures = 0;
  let halted = false;
  let closed = false;
  /** Bumped when the page is shown: a round in flight then does not go on. */
  let epoch = 0;
  let hiddenAt: number | null = null;

  const hidden = () => doc.visibilityState === 'hidden';
  const tooLong = () => hiddenAt !== null && now() - hiddenAt >= HIDDEN_MAX_MS;

  const schedule = () => {
    if (closed || halted || timer !== null || !hidden()) return;
    if (tooLong()) {
      halted = true;
      return;
    }
    const wait = Math.min(HIDDEN_BACKOFF_MAX_MS, HIDDEN_POLL_MS * 2 ** failures);
    timer = setTimeout(() => void round(), wait + Math.floor(random() * HIDDEN_JITTER_MS));
  };

  const round = async () => {
    timer = null;
    const mine = epoch;
    if (closed || halted || !hidden()) return;
    let failed = false;
    for (const read of reads) {
      if (closed || mine !== epoch || !hidden()) return;
      if (tooLong()) {
        halted = true;
        return;
      }
      try {
        if ((await read()) === 'stop') {
          halted = true;
          return;
        }
      } catch (e) {
        if (refused(e)) {
          halted = true;
          return;
        }
        failed = true;
      }
    }
    if (mine !== epoch) return;
    failures = failed ? failures + 1 : 0;
    schedule();
  };

  const onVisibility = () => {
    if (hidden()) {
      hiddenAt ??= now();
      schedule();
      return;
    }
    hiddenAt = null;
    epoch++;
    if (timer !== null) clearTimeout(timer);
    timer = null;
    failures = 0;
    halted = false;
  };

  doc.addEventListener('visibilitychange', onVisibility);
  if (hidden()) hiddenAt = now();
  schedule();
  return () => {
    closed = true;
    if (timer !== null) clearTimeout(timer);
    timer = null;
    doc.removeEventListener('visibilitychange', onVisibility);
  };
}
