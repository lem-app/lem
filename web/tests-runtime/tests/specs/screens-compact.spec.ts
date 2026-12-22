// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Screenshots for design review, not a test. Run by scripts/preview.sh screens-compact.

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, accountItem, activate, choosePane, menusSettled, open, paneHead, setTheme, signIn, splitPane, workspace, type Res } from '../lib/rt.ts';
import { openAsViewer, ownToo } from '../lib/viewer.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');
test.describe.configure({ timeout: 240_000 });

const OUT = './results/screens/preview';

async function view(page: Page, item: string) {
  await (await accountItem(page, item)).click();
  if ((await page.getByRole('menu').count()) > 0) await page.keyboard.press('Escape');
  await menusSettled(page);
}

async function boxOf(l: ReturnType<Page['getByTestId']>) {
  const b = await l.boundingBox();
  if (b === null) throw new Error('not drawn');
  return b;
}

test.describe('Compact, edge to edge', () => {
  test.use({ deviceScaleFactor: 2 });

  for (const [name, theme] of [
    ['dark', 'Lem Dark'],
    ['light', 'Catppuccin Latte'],
  ] as const)
    test(`two, three and four panes, one selected: ${name} terminals`, async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await signIn(page);
      await setTheme(page, theme);
      await open(page, RES.termA);
      const shot = async (what: string) => {
        await page.waitForTimeout(500); // wait-ok: screenshots only
        await page.screenshot({ path: `${OUT}/compact-${name}-${what}.png` });
      };
      const select = async (r: Res) => {
        await choosePane(page, r);
        await activate(page, r);
        await expect(paneHead(page, r)).toHaveAttribute('data-tone', 'active');
      };
      await view(page, 'Compact');
      await splitPane(page, RES.termA);
      await open(page, RES.a1);
      await select(RES.termA);
      await shot('2');
      await splitPane(page, RES.a1, 'Split down');
      await open(page, RES.termB);
      await select(RES.termB);
      await shot('3');
      await splitPane(page, RES.termA, 'Split down');
      await open(page, RES.a2);
      await select(RES.termA);
      await shot('4');
      const at = await boxOf(paneHead(page, RES.termB));
      await page.screenshot({
        path: `${OUT}/compact-${name}-meet.png`,
        clip: { x: at.x - 80, y: at.y - 50, width: 160, height: 100 },
      });
      const panes = await boxOf(workspace(page).getByTestId('panes'));
      await page.screenshot({
        path: `${OUT}/compact-${name}-corner.png`,
        clip: { x: panes.x - 80, y: 700, width: 160, height: 100 },
      });
      if (name === 'dark') {
        const line = await boxOf(workspace(page).locator('[data-testid="divider"][aria-orientation="vertical"]'));
        await page.mouse.move(line.x + line.width / 2, line.y + line.height / 4);
        await shot('divider-over');
        await page.mouse.down();
        await page.mouse.move(line.x + line.width / 2 + 90, line.y + line.height / 4, { steps: 6 });
        await shot('divider-held');
        await page.keyboard.press('Escape');
        await page.mouse.up();
        await view(page, 'Comfortable');
        await shot('4-comfortable');
        await view(page, 'Compact');
      }
      await page.setViewportSize({ width: 390, height: 844 });
      await shot('phone');
    });

  test("someone else's pane beside the user's own", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await openAsViewer(page);
    await ownToo(page);
    await splitPane(page, RES.termA);
    await open(page, RES.termB);
    for (const style of ['Compact', 'Comfortable'])
      for (const [who, r] of [
        ['own', RES.termB],
        ['guest', RES.termA],
      ] as const) {
        await view(page, style);
        await activate(page, r);
        await expect(paneHead(page, r)).toHaveAttribute('data-tone', 'active');
        await page.waitForTimeout(500); // wait-ok: screenshots only
        await page.screenshot({ path: `${OUT}/share-${style.toLowerCase()}-keys-in-${who}.png` });
        await paneHead(page, r === RES.termA ? RES.termB : RES.termA).hover();
        await page.screenshot({ path: `${OUT}/share-${style.toLowerCase()}-keys-in-${who}-other-hovered.png` });
      }
  });
});
