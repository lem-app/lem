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
 * The slow reads of a hidden page: what feeds the notifier (runtime/
 * activity.ts, notify.ts) is read while the page is hidden too, since a
 * notification is raised only while the user is away. While the page is
 * visible nothing here runs: each source keeps its own reads (on focus,
 * on being shown, its own poll).
 *
 * One timer for every read: once the page is hidden, the reads run one
 * after the other every HIDDEN_POLL_MS, plus up to HIDDEN_JITTER_MS so the
 * tabs of many users do not wake together. Each next read is a new
 * setTimeout from the end of the last, so a browser that throttles a
 * hidden page's timers (Chromium aligns them to a minute after five
 * minutes hidden; some suspend them) only makes them later and never
 * stacks them: HIDDEN_POLL_MS is a floor, not a promise.
 *
 * A read that fails doubles the wait, up to HIDDEN_BACKOFF_MAX_MS; one that
 * succeeds again resets it. A read that finds the user signed out ('stop':
 * GET /v1/me's null) or refused (a 401 or 403) stops every read until the
 * page is shown again; the reads after it in that round are not sent.
 * Nothing is kept.
 *
 * Each read refreshes the session's idle clock on the control plane, so a
 * page hidden for HIDDEN_MAX_MS (by the wall clock, from the moment it was
 * hidden: a throttled timer or a machine asleep counts in full) reads no
 * more until it is shown again. A forgotten tab delays its session's idle
 * expiry by at most that.
 */

import { ProblemError } from '@/api/client';

/** The least time between two rounds of reads while hidden. */
export const HIDDEN_POLL_MS = 60_000;
/** At most this much added to each wait, at random. */
export const HIDDEN_JITTER_MS = 5_000;
/** The longest wait after failures. */
export const HIDDEN_BACKOFF_MAX_MS = 15 * 60_000;
/** Hidden this long without a break: no more reads until shown. */
export const HIDDEN_MAX_MS = 24 * 60 * 60_000;

/** One source's read: 'stop' when it found the user signed out. Throws when
 * it failed. */
export type HiddenRead = () => Promise<'ok' | 'stop'>;

/** A refusal that no later read would change: signed out, a disabled user,
 * no access. */
export function refused(e: unknown): boolean {
  return e instanceof ProblemError && (e.problem.status === 401 || e.problem.status === 403);
}

export interface HiddenPollDeps {
  doc?: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>;
  random?: () => number;
  /** The wall clock (ms). */
  now?: () => number;
}

/** Runs `reads` slowly while the page is hidden; returns the stop. */
export function pollWhileHidden(reads: readonly HiddenRead[], deps: HiddenPollDeps = {}): () => void {
  const doc = deps.doc ?? document;
  const random = deps.random ?? Math.random;
  const now = deps.now ?? Date.now;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let failures = 0;
  /** Refused or signed out: nothing until the page is shown. */
  let halted = false;
  let closed = false;
  /** Bumped when the page is shown: a round in flight then does not go on. */
  let epoch = 0;
  /** When the page was hidden (this start, if it already was); null: shown. */
  let hiddenAt: number | null = null;

  const hidden = () => doc.visibilityState === 'hidden';
  /** Hidden for HIDDEN_MAX_MS or more, by the wall clock. */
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
