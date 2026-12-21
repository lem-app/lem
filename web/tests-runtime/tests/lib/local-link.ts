// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What local-links.spec.ts and its pictures (screens-local-links.spec.ts) share.

import type { Frame, Page } from '@playwright/test';
import { expect } from './fixtures.ts';
import { RES, activateFrame, open, resourceFrame, signIn } from './rt.ts';

export async function shell(page: Page, { tap = false } = {}): Promise<Frame> {
  await signIn(page);
  await open(page, RES.termA);
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  await activateFrame(page, f, { tap });
  if (tap) await f.locator('.xterm').tap();
  else await f.locator('.xterm').click();
  return f;
}

export const ask = (page: Page) => page.getByTestId('link-ask');

// Every shown child of the bar on one line.
export async function oneRow(page: Page): Promise<void> {
  const rows = await ask(page).evaluate((bar) => {
    const shown = [...bar.children].filter((c) => (c as HTMLElement).offsetParent !== null);
    return new Set(shown.map((c) => Math.round(c.getBoundingClientRect().top + c.getBoundingClientRect().height / 2))).size;
  });
  expect(rows, 'the question bar wrapped onto a second row').toBe(1);
}

/** Presses the question's armed button once it is armed. */
export async function pressArmed(page: Page, arm = 'link-open'): Promise<void> {
  const b = page.locator(`[data-arm="${arm}"]`);
  await expect(b).toHaveAttribute('aria-disabled', 'false', { timeout: 10_000 });
  await b.click();
}

/** The whole address is in view without a sideways scroll: wrapped, never cut at the side. */
export async function addressWhole(page: Page): Promise<void> {
  const a = page.getByTestId('link-address');
  const m = await a.evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth, right: el.getBoundingClientRect().right, vw: document.documentElement.clientWidth }));
  expect(m.sw, 'the address scrolls sideways').toBeLessThanOrEqual(m.cw);
  expect(m.right, 'the address runs off the screen').toBeLessThanOrEqual(m.vw);
}
