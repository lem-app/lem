// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A press on a session's row shows that session's Agent view, in a terminal that has never shown it
// and in one its user left on the terminal, on a desktop and on a phone.

import type { Page } from '@playwright/test';
import { STORY, agent, view } from '../lib/agent.ts';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, go, hostSessions, menusSettled, open, resourceFrame, setHooks, signIn, tab } from '../lib/rt.ts';

const TITLE = 'Fix the flaky login test';

test.beforeEach(async () => {
  await agent.on();
  await agent.can('send', 'queue', 'interrupt');
  await agent.session();
  await agent.say(...STORY);
  await hostSessions(RES.termA, [{ terminal: RES.termA.id, title: TITLE, folder: '/home/rt/dev/api', state: 'idle', since: Date.now() - 60_000 }]);
});
test.afterEach(async () => {
  await agent.off();
  await hostSessions(RES.termA, 'refuse');
});

async function home(page: Page): Promise<void> {
  await signIn(page);
  await setHooks(page, ['agent-view']);
  await page.goto(D);
}

const row = (page: Page) => page.getByRole('region', { name: 'Sessions' }).getByRole('button', { name: new RegExp(TITLE) });

/** What termA's frame shows. */
async function shows(page: Page, what: 'agent' | 'terminal'): Promise<void> {
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('body')).toHaveAttribute('data-agent', what, { timeout: 30_000 });
  const answer = view(f).getByText('The login test passes').first();
  const rows = f.locator('.xterm');
  await expect(answer).toBeVisible({ visible: what === 'agent' });
  await expect(rows).toBeVisible({ visible: what === 'terminal' });
}

for (const [where, use] of [
  ['a desktop', { viewport: { width: 1280, height: 800 } }],
  ['a phone', { viewport: { width: 390, height: 844 }, hasTouch: true }],
] as const) {
  test.describe(`on ${where}`, () => {
    // Firefox has no isMobile.
    test.use({ ...use, isMobile: async ({ browserName }, set) => set('hasTouch' in use && browserName !== 'firefox') });
    const press = (page: Page) => ('hasTouch' in use ? row(page).tap() : row(page).click());

    test('a session never shown before opens in its Agent view', async ({ page }) => {
      await home(page);
      await press(page);
      await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
      await shows(page, 'agent');
    });

    // What turns it is the press on the row: opened any other way it stays as it was left.
    test('one open on its terminal turns to its Agent view', async ({ page }) => {
      await home(page);
      await open(page, RES.termA);
      // A phone starts in the Agent view: there its user has chosen the terminal.
      if ('hasTouch' in use) {
        await shows(page, 'agent');
        await menusSettled(page);
        await page.getByRole('group', { name: 'View' }).getByRole('button', { name: 'Terminal' }).tap();
      }
      await shows(page, 'terminal');
      await go(page, '/');
      await press(page);
      await shows(page, 'agent');
    });
  });
}
