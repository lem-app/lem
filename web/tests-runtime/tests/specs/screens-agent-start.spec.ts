// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Screenshots for design review, not a test: scripts/preview.sh screens-agent-start. New session:
// the sidebar's plus, the dialog, an empty pane's list, and the terminal right after starting.

import type { Page } from '@playwright/test';
import { SESSION, agent, host, says, sent } from '../lib/agent.ts';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, drawn, hostSessions, open, setHooks, signIn, splitPane } from '../lib/rt.ts';
import { FRESH, box, setup } from '../lib/setup.ts';
import { links, made, sessionDialog, shell, strip } from '../lib/shell.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');

const OUT = './results/screens/preview';
const WIDTHS = (process.env.RT_PREVIEW_WIDTHS || '390,1280').split(',').map(Number);
const TEXT = 'Fix the flaky login test';
const TRUST = '\x1b[2J\x1b[H\x1b[1m Accessing workspace:\x1b[0m\r\n\r\n /home/u/web\r\n\r\n Is this a project you created or one you trust?\r\n\r\n \x1b[36m> 1. Yes, I trust this folder\x1b[0m\r\n   2. No, exit\r\n\r\n Enter to confirm\r\n';

test.beforeEach(async () => {
  await agent.on();
  await shell({ prompt: true, says: { claude: TRUST } });
  await hostSessions(RES.termA, [{ terminal: RES.termA.id, title: 'Add CSV export', folder: '/home/u/web', state: 'working', since: Date.now() - 720_000 }]);
});
test.afterEach(async () => {
  await agent.off();
  await setup(null);
  await shell({});
  await hostSessions(RES.termA, 'refuse');
});

for (const w of WIDTHS) {
  const phone = w < 600;
  test.describe(`${w} px`, () => {
    test.use({ viewport: { width: w, height: phone ? 720 : 800 }, deviceScaleFactor: phone ? 2 : 1, hasTouch: phone, isMobile: phone });
    const shot = async (page: Page, name: string) => {
      await drawn(page);
      await page.screenshot({ path: `${OUT}/new-session-${name}-${w}.png` });
    };
    const home = async (page: Page) => {
      await signIn(page);
      await setHooks(page, ['agent-view']);
      await page.goto(D);
      await expect(page.getByRole('region', { name: 'Sessions' })).toContainText('Add CSV export');
    };
    const dialog = async (page: Page) => {
      await page.getByRole('region', { name: 'Sessions' }).getByRole('button', { name: 'New session' }).click();
      return sessionDialog(page);
    };
    const start = async (page: Page) => {
      const d = await dialog(page);
      const t0 = Date.now();
      await d.getByLabel('Message').fill(TEXT);
      await d.getByRole('button', { name: 'Send' }).click();
      return made(page, t0);
    };

    test(`plus and dialog at ${w} px`, async ({ page }) => {
      await home(page);
      await shot(page, 'home');
      const d = await dialog(page);
      await shot(page, 'dialog');
      await d.getByLabel('Message').fill(TEXT);
      await shot(page, 'dialog-written');
      await d.getByLabel('Folder', { exact: true }).selectOption('other');
      await d.getByLabel('Folder path').fill('~/web');
      await shot(page, 'dialog-path');
    });

    test(`several agents at ${w} px`, async ({ page }) => {
      const sessions = [{ terminal: RES.termA.id, title: 'Add CSV export', folder: '/home/u/web', state: 'working', since: Date.now() - 720_000 }];
      await hostSessions(RES.termA, { raw: `${JSON.stringify({ sessions, more: false, agents: ['claude-code', 'opencode'] })}\n` });
      await home(page);
      const d = await dialog(page);
      await expect(d.getByLabel('Agent')).toHaveValue('claude-code');
      await shot(page, 'dialog-agents');
      await d.getByLabel('Agent').selectOption('opencode');
      await d.getByLabel('Message').fill(TEXT);
      await shot(page, 'dialog-agents-opencode');
      const t0 = Date.now();
      await d.getByRole('button', { name: 'Send' }).click();
      const { f } = await made(page, t0);
      await expect(strip(f)).toContainText('Waiting for OpenCode');
      await shot(page, 'opencode');
    });

    test(`before the machine has said its agents at ${w} px`, async ({ page }) => {
      await hostSessions(RES.termA, { raw: '' });
      await signIn(page);
      await setHooks(page, ['agent-view']);
      await page.goto(D);
      const { f } = await start(page);
      await expect(strip(f)).toContainText('Starting…');
      await expect(f.locator('.lem-test-rows')).toContainText('$');
      await shot(page, 'unsaid');
      await page.goto(D);
      const d = await dialog(page);
      const t0 = Date.now();
      await d.getByRole('button', { name: 'Resume' }).click();
      const resumed = await made(page, t0);
      await expect(strip(resumed.f)).toContainText('Starting…');
      await expect(resumed.f.locator('.lem-test-rows')).toContainText('$');
      await shot(page, 'unsaid-resume');
    });

    test(`right after starting at ${w} px`, async ({ page }) => {
      await home(page);
      const { res, f } = await start(page);
      await expect(strip(f)).toContainText('Waiting for Claude');
      await expect(f.locator('.lem-test-rows')).toContainText('Enter to confirm');
      await shot(page, 'trust');
      await links(res, SESSION);
      await host('say', [sent('u1', TEXT), says('a1', 'I’ll look at the test first.')].map((e) => JSON.stringify(e)).join('\n'), '', res.id);
      await expect(f.locator('body')).toHaveAttribute('data-agent', 'agent');
      await shot(page, 'linked');
    });

    test(`not started at ${w} px`, async ({ page }) => {
      await shell({ prompt: false });
      // Deaf, a frame answers no ping, and the dashboard loads it again.
      await page.addInitScript(() => addEventListener('message', (e) => {
        if (document.documentElement.dataset['deaf'] !== undefined) e.stopImmediatePropagation();
      }));
      await home(page);
      const { f } = await start(page);
      await expect(strip(f)).toContainText('was not started', { timeout: 20_000 });
      await shot(page, 'not-started');
      await f.evaluate(() => { document.documentElement.dataset['deaf'] = ''; });
      const again = page.frameLocator('iframe').locator('.lem-start');
      await expect(again).toContainText('Type claude to start', { timeout: 60_000 });
      await shot(page, 'loaded-again');
    });

    test(`no Claude Code, and no plugin, at ${w} px`, async ({ page }) => {
      await setup({ state: { state: 'no_claude' } });
      await shell({ prompt: true, says: { claude: '\r\nbash: claude: command not found\r\n\x1b[?2004h$ ' } });
      await home(page);
      const { f } = await start(page);
      await expect(strip(f)).toContainText('was not found');
      await shot(page, 'not-found');
      await setup(FRESH);
      await page.goto(D);
      const plugin = await start(page);
      await expect(box(plugin.f)).toContainText('The plugin goes into');
      await shot(page, 'plugin');
    });

    if (!phone)
      test(`an empty pane at ${w} px`, async ({ page }) => {
        await home(page);
        await open(page, RES.termA);
        await splitPane(page, RES.termA);
        await expect(page.getByTestId('empty-pane')).toContainText('New session');
        await shot(page, 'empty-pane');
      });
  });
}
