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
