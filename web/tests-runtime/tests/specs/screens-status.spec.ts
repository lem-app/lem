// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Not a test: screenshots for design review, skipped unless RT_SCREENS=1
// (scripts/preview.sh screens-status).

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, activateFrame, notificationsOn, open, resourceFrame, signIn, workspace, splitPane, paneItem } from '../lib/rt.ts';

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

async function shootPage(page: Page, name: string): Promise<void> {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: width < 640 ? 844 : 800 });
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${OUT}/status-${name}-${width}.png` });
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.waitForTimeout(400);
}

const head = (page: Page, r: typeof RES.termA | typeof RES.termB) =>
  workspace(page).getByTestId('pane-head').filter({ has: page.getByTestId(`tab-${r.id}`) });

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

test('terminal status in the header of a pane alone', async ({ page }) => {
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
  await run(page, a, 'title', 'title done');
  await shoot(page, 'titles');
  await run(page, a, 'titlelong', 'titlelong done');
  await shoot(page, 'title-long');
  await run(page, a, 'title', 'title done');

  for (const s of ['working', 'blocked', 'done', 'error', 'idle']) {
    await run(page, a, `st-${s}`, `st-${s} done`);
    await expect(head(page, RES.termA).getByTestId('term-state')).toHaveAttribute('data-state', s);
    await shoot(page, `state-${s}`);
  }

  await shoot(page, 'notify-off');
  await notificationsOn(page);
  await page.mouse.move(640, 600);
  await shoot(page, 'notify-on');
});

test('terminal status in the panes’ headers', async ({ page }) => {
  await page.context().addInitScript((d) => {
    if (location.origin !== d) return;
    class N {
      onclick: unknown = null;
      close(): void {}
      static get permission(): NotificationPermission {
        return 'granted';
      }
      static requestPermission(): Promise<NotificationPermission> {
        return Promise.resolve('granted');
      }
    }
    Object.defineProperty(window, 'Notification', { value: N, configurable: true });
  }, D);
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page, 'u1', '/workspaces');
  const settled = () => expect(workspace(page).getByTestId('panes')).not.toHaveAttribute('data-settling', 'true');
  const a = await shell(page, RES.termA);
  await splitPane(page, RES.termA);
  const b = await shell(page, RES.termB);
  await settled();
  await run(page, a, 'title', 'title done');
  await run(page, a, 'st-working', 'st-working done');
  await run(page, b, 'titlelong', 'titlelong done');
  await run(page, b, 'st-blocked', 'st-blocked done');
  await notificationsOn(page);
  await page.mouse.move(640, 600);
  await shootPage(page, 'panes-headers');
  // Shown, but without the keys, it rings.
  await a.evaluate((d) => window.parent.postMessage({ v: 1, t: 'bell' }, d), D);
  await expect(head(page, RES.termA).getByTestId('term-attention')).toBeVisible();
  await shootPage(page, 'panes-attention');
  // termA alone in another workspace, ringing while not shown.
  await paneItem(page, RES.termA, 'Move');
  await page.getByRole('menuitem', { name: 'Move to new workspace' }).click();
  const entries = page.getByTestId('workspace-list-sidebar').locator('[data-ws-entry]');
  await expect(entries).toHaveCount(2);
  await entries.nth(0).getByRole('button').first().click();
  await expect(head(page, RES.termA)).toHaveCount(0);
  await settled();
  await a.evaluate((d) => window.parent.postMessage({ v: 1, t: 'bell' }, d), D);
  await expect(page.getByTestId('ws-attention').first()).toBeVisible();
  await page.mouse.move(640, 600);
  await shootPage(page, 'panes-workspace-dot');
});
