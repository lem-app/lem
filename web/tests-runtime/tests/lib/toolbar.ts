// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import type { Page } from '@playwright/test';

/** The colour WebKit takes: of the first fixed box at the middle of the viewport's end, 4 px up,
 * whether or not it takes presses, that is not nearly transparent, if it is as wide as the screen
 * and between 10 px and the viewport high (LocalFrameView::fixedContainerEdges). */
export const taken = (page: Page) => page.evaluate(() => {
  const none = [...document.querySelectorAll<HTMLElement>('*')].filter((e) => getComputedStyle(e).pointerEvents === 'none');
  const was = none.map((e) => e.style.pointerEvents);
  for (const e of none) e.style.pointerEvents = 'auto';
  let el = document.elementFromPoint(innerWidth / 2, innerHeight - 4);
  none.forEach((e, i) => { e.style.pointerEvents = was[i] as string; });
  for (; el !== null; el = el.parentElement) {
    const s = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    if (s.position !== 'fixed' || Number(s.opacity) < 0.1 || r.height > innerHeight * 1.05) continue;
    return r.width >= innerWidth * 0.9 && r.height > 10 ? s.backgroundColor : 'too small';
  }
  return 'the page';
});
