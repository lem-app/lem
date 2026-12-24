// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Pictures of a state a test is in anyway, for a person to judge its layout by. They check nothing,
// and one that cannot be taken fails nothing.

import path from 'node:path';
import type { Page } from '@playwright/test';

// The narrowest phone and a desktop.
const WIDTHS = [320, 1280];

/**
 * Call it once the state is on screen. They land in results/lock-screens as lock-<state>-<width>.png.
 * tall: a page of several screens, whole: the dashboard scrolls inside itself, so fullPage sees one.
 * widths: others than the two.
 */
export async function picture(page: Page, state: string, { tall = false, widths = WIDTHS } = {}): Promise<void> {
  const was = page.viewportSize();
  try {
    for (const width of widths) {
      await page.setViewportSize({ width, height: tall ? 3000 : 800 });
      await page.screenshot({
        path: path.resolve('results/lock-screens', `lock-${state}-${width}.png`),
        animations: 'disabled',
        timeout: 10_000,
      });
    }
  } catch (e) {
    console.log(`no picture of ${state}: ${(e as Error).message}`);
  } finally {
    if (was !== null) await page.setViewportSize(was).catch(() => {});
  }
}
