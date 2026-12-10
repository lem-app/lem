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

// Terminal status on the Workspace's tabs (status.spec.ts says what it
// does), pictured for design review: titles, the attention mark, each
// program state, and the Notifications control off and on. Not a test.
// Skipped unless RT_SCREENS=1:
//
//   scripts/preview.sh screens-status
//
// Images: status-<state>-<width>.png under results/screens/preview/.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, activateFrame, open, resourceFrame, signIn, tab } from '../lib/rt.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');
test.describe.configure({ timeout: 180_000 });

const OUT = './results/screens/preview';
const WIDTHS = (process.env.RT_PREVIEW_WIDTHS || '390,1280').split(',').map(Number);

async function shoot(page: Page, name: string): Promise<void> {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: width < 640 ? 844 : 800 });
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${OUT}/status-${name}-${width}.png`, clip: { x: 0, y: 0, width, height: 200 } });
  }
  await page.setViewportSize({ width: 1280, height: 800 });
}

async function shell(page: Page, r: typeof RES.termA | typeof RES.termB): Promise<Frame> {
  await open(page, r);
  const f = await resourceFrame(page, r);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  return f;
}

async function run(page: Page, f: Frame, cmd: string, done: string): Promise<void> {
  await activateFrame(page, f);
  await f.locator('.xterm').click();
  await page.keyboard.type(`${cmd}\r`);
  await expect(f.locator('.lem-test-rows')).toContainText(done);
}

test('terminal status on the tabs', async ({ page }) => {
  // A browser with notifications, asked nothing yet.
  await page.context().addInitScript((d) => {
    if (location.origin !== d) return;
    let perm: NotificationPermission = 'default';
    class N {
      onclick: unknown = null;
      close(): void {}
      static get permission(): NotificationPermission {
        return perm;
      }
      static requestPermission(): Promise<NotificationPermission> {
        perm = 'granted';
        return Promise.resolve(perm);
      }
    }
    Object.defineProperty(window, 'Notification', { value: N, configurable: true });
  }, D);
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page);
  const a = await shell(page, RES.termA);
  const b = await shell(page, RES.termB);
  await run(page, b, 'title0', 'title0 done');
  await tab(page, RES.termA).locator('button').first().click();
  await run(page, a, 'title', 'title done');
  await shoot(page, 'titles');
  await run(page, a, 'titlelong', 'titlelong done');
  await shoot(page, 'title-long');
  await run(page, a, 'title', 'title done');

  await tab(page, RES.termB).locator('button').first().click();
  await run(page, b, 'belllater', '$');
  await tab(page, RES.termA).locator('button').first().click();
  await expect(tab(page, RES.termB).getByTestId('term-attention')).toBeVisible({ timeout: 10_000 });
  await shoot(page, 'attention');

  for (const s of ['working', 'blocked', 'done', 'error', 'idle']) {
    await run(page, a, `st-${s}`, `st-${s} done`);
    await expect(tab(page, RES.termA).getByTestId('term-state')).toHaveAttribute('data-state', s);
    await shoot(page, `state-${s}`);
  }

  await shoot(page, 'notify-off');
  await page.getByRole('button', { name: 'Notifications' }).click();
  await expect(page.getByRole('button', { name: 'Notifications' })).toHaveAttribute('aria-pressed', 'true');
  await page.mouse.move(640, 600);
  await shoot(page, 'notify-on');
});
