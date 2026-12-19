// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// An app that was not open yet is given the keys while its own window is still empty. They stay in it
// as the app's page comes, or what is typed reaches nothing and no cover says so.

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, contentFrame, go, openButton, signIn, tab } from '../lib/rt.ts';

const isOpen = (page: Page) => expect(tab(page, RES.a1)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });

test.beforeEach(async ({ page, context }) => {
  await context.addInitScript(() => {
    const w = window as unknown as { __typed: string; __given: boolean };
    w.__typed = '';
    w.__given = false;
    addEventListener('focus', () => (w.__given = true));
    addEventListener('keydown', (e) => (w.__typed += e.key), true);
  });
  await signIn(page);
  await go(page, `/machines/${RES.a1.machine}`);
});

const typed = async (page: Page) => (await contentFrame(page, RES.a1)).evaluate(() => (window as unknown as { __typed: string }).__typed);

// The page tells of itself: asked by evaluate(), it would have had an act of the user's, after which
// Chromium lets it take the keys.
for (const how of ['a click', 'Enter', 'Space'])
  test(`an app opened for the first time by ${how} has the keys in its own page`, async ({ page, context }) => {
    await context.addInitScript(() => {
      if (window === window.top) {
        const w = window as unknown as { __told: string[] };
        w.__told = [];
        addEventListener('message', (e: MessageEvent<{ told?: string } | null>) => {
          if (typeof e.data?.told === 'string') w.__told.push(e.data.told);
        });
        return;
      }
      const tell = (told: string) => {
        if (location.protocol === 'https:' && !location.pathname.startsWith('/__bb/')) top?.postMessage({ told }, '*');
      };
      addEventListener('DOMContentLoaded', () => setTimeout(tell, 0, 'parsed'), true);
      addEventListener('keydown', (e) => tell(e.key), true);
    });
    await page.reload();
    const told = () => page.evaluate(() => (window as unknown as { __told: string[] }).__told);
    const button = openButton(page, RES.a1);
    if (how === 'a click') await button.click();
    else await button.press(how);
    await isOpen(page);
    await expect.poll(told, { timeout: 15_000 }).toContain('parsed');
    await page.keyboard.type('q');
    await expect.poll(told).toContain('q');
  });

test('an app opened and left before its page is there takes no keys when it comes', async ({ page }) => {
  await openButton(page, RES.a1).click();
  await go(page, '/apps');
  const search = page.getByRole('button', { name: 'Search' });
  await search.focus();
  const app = await contentFrame(page, RES.a1);
  await expect.poll(() => app.evaluate(() => document.readyState)).toBe('complete');
  // A page that takes them does so as it comes; this is time for it to show.
  await page.waitForTimeout(600);
  expect(await app.evaluate(() => (window as unknown as { __given: boolean }).__given), 'the app took the keys').toBe(false);
  await page.keyboard.type('q');
  await expect(search).toBeFocused();
  expect(await typed(page)).toBe('');
});

// The keys are the page's to take, or just taken, as the user goes.
for (const [when, busy] of [
  ['while its page is busy', 500],
  ['as its page is there', 0],
] as const)
  test(`an app opened and left ${when}: no note, and all that is typed goes where the user is`, async ({ page, context }) => {
    await context.addInitScript((ms) => {
      if (window === window.top) {
        const w = window as unknown as { __parsed: boolean };
        addEventListener('message', (e) => {
          if (e.data === 'parsed') w.__parsed = true;
        });
        return;
      }
      // By the window, and the page told apart only then: Firefox runs this once, in the blank
      // document before it, whose window the page goes on with.
      addEventListener(
        'readystatechange',
        () => {
          if (location.protocol !== 'https:' || location.pathname.startsWith('/__bb/') || document.readyState !== 'interactive') return;
          top?.postMessage('parsed', '*');
          for (const end = performance.now() + ms; performance.now() < end; );
        },
        true,
      );
    }, busy);
    await page.reload();
    await openButton(page, RES.a1).click();
    await page.waitForFunction(() => (window as unknown as { __parsed?: boolean }).__parsed === true, null, { polling: 5 });
    await go(page, '/apps');
    await page.getByRole('button', { name: 'Search' }).first().click();
    const field = page.getByRole('combobox', { name: 'Search' });
    await expect(field).toBeFocused();
    await page.keyboard.type('abcdefgh', { delay: 60 });
    // Time for a late move of the keys to show.
    await page.waitForTimeout(800);
    await expect(field).toHaveValue('abcdefgh');
    await expect(page.getByTestId('toast')).toHaveCount(0);
  });
