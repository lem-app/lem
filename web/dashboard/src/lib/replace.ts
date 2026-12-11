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
 * The own-tab bounce: location.replace, asked again while this page stays.
 *
 * The bounce between the dashboard and a tab's t host (the shell to
 * /tab/<label>, the dashboard to the land or start page) switches
 * browsing context groups (COOP). WebKit sometimes never commits such a
 * navigation and reports nothing (WebKit bug 327297; ADR-0014's
 * implementation notes): the server answers, the old page stays with its
 * timers running, and it says "Opening in its own tab…" for good. A new
 * location.replace from that page loads. So the same address is asked for
 * again at REPLACE_AT_MS after the first, while this page is still where
 * it was. Measured: a stalled page was still running in every stall, at
 * least 12 s on; asking again every 3 s cured all of them. The first ask
 * again waits 6 s so a load that is only slow is rarely started over.
 *
 * One chain at a time: a second call replaces the first. It stops when the
 * page leaves (pagehide: also no ask again from a page the bfcache gives
 * back), and when the address is no longer the one it was called at (the
 * dashboard's /tab/<label> is drawn in the app, and a click on the sidebar
 * moves on in the same page: that person is not asking for the tab any
 * more). The address is only checked, never the target. The last ask is at
 * 42 s, inside the land code's 60 s; at GIVE_UP_MS, with the page still
 * here, gaveUp runs and the page says it could not open the tab.
 *
 * Asking again spends nothing: every address it is given is a GET with no
 * side effect, and the land page's code is spent by the shell's exchange
 * after the page loads.
 */

export const REPLACE_AT_MS = [6_000, 18_000, 42_000] as const;
export const GIVE_UP_MS = 60_000;

export interface ReplaceDeps {
  replace: (url: string) => void;
  href: () => string;
  setTimeout: (run: () => void, ms: number) => unknown;
  clearTimeout: (t: unknown) => void;
  onPageHide: (run: () => void) => () => void;
}

/** The page's own; tests replace its members. */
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

/** Stops the chain, if one runs. */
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
