// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What path-links.spec.ts and its pictures (screens-file-viewer.spec.ts) share.

import type { Frame } from '@playwright/test';
import { expect } from './fixtures.ts';
import { RES, hostPrint } from './rt.ts';

export const viewer = (f: Frame) => f.locator('.lem-viewer');

// Prints text as the terminal's program would, and waits until it is on the screen.
export async function print(f: Frame, text: string, shown: string): Promise<void> {
  await hostPrint(RES.termA, text);
  await expect(f.locator('.lem-test-rows')).toContainText(shown);
}

// Every shown child of the viewer's bar on one line.
export async function barOneRow(f: Frame): Promise<void> {
  const rows = await f.locator('.lem-viewer-bar').evaluate((bar) => {
    const shown = [...bar.children].filter((c) => (c as HTMLElement).offsetParent !== null);
    return new Set(shown.map((c) => Math.round(c.getBoundingClientRect().top + c.getBoundingClientRect().height / 2))).size;
  });
  expect(rows, 'the viewer bar wrapped onto a second row').toBe(1);
}
