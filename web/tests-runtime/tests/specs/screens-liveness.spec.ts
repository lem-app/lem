// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Screenshots for design review, not a test: scripts/preview.sh screens-liveness.

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { asAppGuest, openSharedApp } from '../lib/guest-app.ts';
import { D, RES, open, paneHead, signIn, workspace } from '../lib/rt.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');
test.describe.configure({ timeout: 300_000 });

const OUT = './results/screens/preview';
const PHONE = { width: 390, height: 844 };
const DESK = { width: 1280, height: 800 };

async function shots(page: Page, name: string) {
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${OUT}/liveness-1280-${name}.png` });
  await page.setViewportSize(PHONE);
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${OUT}/liveness-390-${name}.png` });
  await page.setViewportSize(DESK);
}

test('a pane whose frame is silent: Not responding, restarted, Stopped', async ({ page, context }) => {
  // Before the dashboard's own listener, so it runs first: once muted, no pong reaches the
  // dashboard, as from a frame that is stuck.
  await context.addInitScript((d) => {
    if (window.top !== window || location.origin !== d) return;
    window.addEventListener(
      'message',
      (e) => {
        if ((window as unknown as { __mute?: boolean }).__mute === true && (e.data as { t?: string } | null)?.t === 'pong') e.stopImmediatePropagation();
      },
      true,
    );
  }, D);
  await page.setViewportSize(DESK);
  await signIn(page);
  await open(page, RES.termA);
  await page.evaluate(() => {
    (window as unknown as { __mute: boolean }).__mute = true;
  });
  await expect(paneHead(page, RES.termA).getByRole('button', { name: `Connection: ${RES.termA.label}` })).toContainText('Not responding', { timeout: 20_000 });
  await shots(page, 'not-responding');
  await expect(workspace(page).getByTestId('pane-note')).toBeVisible({ timeout: 30_000 });
  await shots(page, 'restarted');
  await expect(workspace(page).getByText('This pane stopped responding')).toBeVisible({ timeout: 120_000 });
  await shots(page, 'stopped');
});

test('after the dashboard stopped unexpectedly: a shared app waits for Resume', async ({ page, context }) => {
  await page.setViewportSize(DESK);
  await asAppGuest(page);
  await signIn(page);
  await openSharedApp(page);
  await context.addInitScript((d) => {
    if (window.top === window && location.origin === d) sessionStorage.setItem('lem.running', '1');
  }, D);
  await page.reload();
  await expect(workspace(page).getByTestId('pane-held')).toBeVisible({ timeout: 30_000 });
  await shots(page, 'held');
});
