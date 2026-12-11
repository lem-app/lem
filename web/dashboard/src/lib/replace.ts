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
 * location.replace that asks again while this document is still here.
 *
 * The dashboard and a tab's t host both send COOP same-origin, so the
 * bounce between them (the shell to /tab/<label>, the dashboard to the land
 * or start page) switches browsing context groups. WebKit sometimes never
 * commits such a navigation and reports nothing (WebKit bug 327297; seen
 * on its Linux ports, more often under CPU load): the server answers, the
 * old document stays with its timers running, and the page says "Opening
 * in its own tab…" for good. A new location.replace from that document
 * loads. So the same address is asked for again after REPLACE_AGAIN_MS, then
 * after twice that, and so on, REPLACE_TRIES times in all. Once the new
 * document commits this one is gone, and its timers with it.
 *
 * A navigation that is only slow is started again at most that often, and
 * the same address carries nothing a second load spends: the land page's
 * code is spent by the shell's exchange after the page loads, and the
 * start and /tab/<label> pages are GETs with no side effect.
 */

export const REPLACE_AGAIN_MS = 4000;
export const REPLACE_TRIES = 4;

export interface ReplaceDeps {
  replace: (url: string) => void;
  setTimeout: (run: () => void, ms: number) => unknown;
}

/** The page's own; tests replace its members. */
export const pageReplace: ReplaceDeps = {
  replace: (url) => location.replace(url),
  setTimeout: (run, ms) => window.setTimeout(run, ms),
};

export function replaceUntilGone(url: string, d: ReplaceDeps = pageReplace): void {
  let tries = 0;
  const go = (): void => {
    tries += 1;
    d.replace(url);
    if (tries < REPLACE_TRIES) d.setTimeout(go, REPLACE_AGAIN_MS * 2 ** (tries - 1));
  };
  go();
}
