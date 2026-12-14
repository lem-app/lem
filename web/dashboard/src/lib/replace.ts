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

// WebKit sometimes never commits a navigation that switches browsing context groups (COOP) and
// reports nothing;
// a new location.replace loads, so the same address is asked again while the page stays. Safe to
// repeat: each
// address is a side-effect-free GET, and the last ask (42 s) is inside the land code's 60 s.

export const REPLACE_AT_MS = [6_000, 18_000, 42_000] as const;
export const GIVE_UP_MS = 60_000;

export interface ReplaceDeps {
  replace: (url: string) => void;
  href: () => string;
  setTimeout: (run: () => void, ms: number) => unknown;
  clearTimeout: (t: unknown) => void;
  onPageHide: (run: () => void) => () => void;
}

export const pageReplace: ReplaceDeps = {
  replace: (url) => location.replace(url),
  href: () => location.href,
  setTimeout: (run, ms) => window.setTimeout(run, ms),
  clearTimeout: (t) => window.clearTimeout(t as number),
  onPageHide: (run) => {
    window.addEventListener('pagehide', run);
    return () => window.removeEventListener('pagehide', run);
  },
};

let stop: (() => void) | null = null;

export function stopReplacing(): void {
  stop?.();
}

export function replaceUntilGone(
  url: string,
  o: { gaveUp?: () => void } = {},
  d: ReplaceDeps = pageReplace,
): void {
  stopReplacing();
  const at = d.href();
  const timers: unknown[] = [];
  const end = () => {
    for (const t of timers) d.clearTimeout(t);
    timers.length = 0;
    off();
    if (stop === end) stop = null;
  };
  const off = d.onPageHide(end);
  stop = end;
  const here = () => d.href() === at;
  d.replace(url);
  for (const ms of REPLACE_AT_MS)
    timers.push(
      d.setTimeout(() => {
        if (here()) d.replace(url);
        else end();
      }, ms),
    );
  timers.push(
    d.setTimeout(() => {
      const still = here();
      end();
      if (still) o.gaveUp?.();
    }, GIVE_UP_MS),
  );
}
