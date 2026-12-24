// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A press on a session's row shows that session's Agent view, in a terminal that has never shown it
// and in one its user left on the terminal, on a desktop and on a phone.

import type { Page } from '@playwright/test';
import { STORY, agent, view } from '../lib/agent.ts';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, closePane, go, hostSessions, hostSessionsOpen, menusSettled, open, resourceFrame, setHooks, signIn, tab } from '../lib/rt.ts';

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

test('while the sessions are on their way something moves, unless the user asked for less motion', async ({ page }) => {
  await page.route(`${D}/v1/machines/*/resources?*`, () => {});
  await home(page);
  const loading = page.getByRole('status', { name: 'Loading sessions' });
  await expect(loading).toBeVisible();
  const turns = () => loading.locator('svg').evaluate((el) => getComputedStyle(el).animationName);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  expect(await turns()).toBe('spin');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  expect(await turns()).toBe('none');
});

test('a session stays listed as the last pane of its machine is closed', async ({ page }) => {
  await home(page);
  await open(page, RES.termA);
  const listed = page.getByRole('complementary').getByRole('button', { name: new RegExp(TITLE) });
  await expect(listed).toBeVisible();
  let answer = () => {};
  const held = new Promise<void>((ok) => (answer = ok));
  await page.route(`${D}/v1/connections`, async (r) => {
    await held;
    await r.continue();
  });
  const asked = page.waitForRequest(`${D}/v1/connections`);
  await closePane(page, RES.termA);
  await asked;
  expect(await listed.count(), 'the session went with the pane').toBe(1);
  answer();
  await expect.poll(hostSessionsOpen).toContain(RES.termA.machine);
  await expect(listed).toBeVisible();
});

for (const [where, use] of [
  ['a desktop', { viewport: { width: 1280, height: 800 } }],
  ['a phone', { viewport: { width: 390, height: 844 }, hasTouch: true }],
] as const) {
  test.describe(`on ${where}`, () => {
    // Firefox has no isMobile.
    test.use({ ...use, isMobile: async ({ browserName }, set) => set('hasTouch' in use && browserName !== 'firefox') });
    const press = (page: Page) => ('hasTouch' in use ? row(page).tap() : row(page).click());

    // Chromium's emulated finger is gone from every frame of an origin once one of them is closed, as
    // the hidden connection's is when the pane opens. A real one is not.
    test.beforeEach(async ({ context, browserName }) => {
      if (!('hasTouch' in use) || browserName !== 'chromium') return;
      await context.addInitScript(() => {
        const real = window.matchMedia.bind(window);
        window.matchMedia = (q) => real(q === '(pointer: coarse)' ? 'all' : q);
      });
    });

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
