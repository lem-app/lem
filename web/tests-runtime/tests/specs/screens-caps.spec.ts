// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Screenshots for design review, not a test: scripts/preview.sh screens-caps.

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { addTerminals, resetTerminals, showWorkspace, storeWorkspaces, suspendedEntries } from '../lib/panes.ts';
import { D, RES, open, relayOnly, signIn, workspace, type Res } from '../lib/rt.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');
test.describe.configure({ timeout: 300_000 });

const OUT = './results/screens/preview';
const PHONE = { width: 390, height: 844 };
const DESK = { width: 1280, height: 800 };

async function shots(page: Page, name: string, onPhone?: () => Promise<void>) {
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${OUT}/caps-1280-${name}.png` });
  await page.setViewportSize(PHONE);
  await page.waitForTimeout(300);
  await onPhone?.();
  await page.screenshot({ path: `${OUT}/caps-390-${name}.png` });
  await page.keyboard.press('Escape');
  await page.setViewportSize(DESK);
}

test.afterEach(async ({ page }) => {
  await resetTerminals(page);
});

test('past the cap: the workspace list and the phone switcher say which workspace has a suspended pane', async ({ page }) => {
  await page.setViewportSize(DESK);
  await signIn(page, 'u1', '/workspace');
  const terms = await addTerminals(page, 21);
  const groups: Res[][] = [];
  for (let i = 0; i < terms.length; i += 3) groups.push(terms.slice(i, i + 3));
  await storeWorkspaces(page, groups);
  await page.reload();
  for (let w = 0; w < groups.length; w++) {
    await showWorkspace(page, w);
    await expect(workspace(page).locator('[data-testid="pane-head"]:not([data-pane=""])')).toHaveCount(3);
  }
  await expect.poll(() => suspendedEntries(page)).toEqual([0]);
  await shots(page, 'list', async () => {
    await page.getByRole('button', { name: /^Workspace: / }).first().click();
    await expect(page.getByRole('menuitem', { name: /Suspended/ }).first()).toBeVisible();
  });
});

test('Stopped offers Suspend, and a suspended pane on screen waits for Resume', async ({ page, context }) => {
  // Before the dashboard's own listener: once muted, no pong reaches it, as from a stuck frame.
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
  await expect(workspace(page).getByText('This pane stopped responding')).toBeVisible({ timeout: 200_000 });
  await shots(page, 'stopped');
  await workspace(page).getByRole('button', { name: 'Suspend' }).click();
  await expect(workspace(page).getByTestId('pane-suspended')).toBeVisible();
  await shots(page, 'suspended');
  await workspace(page).getByTestId('pane-suspended').screenshot({ path: `${OUT}/caps-suspended-card.png` });
});

test('a ninth relayed pane: the one shown longest ago says Relay limit reached', async ({ page }) => {
  // Eight panes side by side: wide enough for each header to keep its connection control.
  await page.setViewportSize({ width: 2800, height: 1000 });
  await signIn(page, 'u1', '/workspace');
  const terms = await addTerminals(page, 9);
  await storeWorkspaces(page, [terms.slice(0, 1), terms.slice(1)]);
  await page.reload();
  await showWorkspace(page, 0);
  await relayOnly(page, terms[0] as Res);
  await showWorkspace(page, 1);
  for (const t of terms.slice(1)) await relayOnly(page, t);
  await expect.poll(() => suspendedEntries(page), { timeout: 120_000 }).toEqual([0]);
  await page.setViewportSize(DESK);
  await showWorkspace(page, 0);
  const card = workspace(page).getByTestId('pane-suspended');
  await expect(card).toContainText('Relay limit reached');
  await shots(page, 'relay-limit');
  await card.screenshot({ path: `${OUT}/caps-relay-limit-card.png` });
});
