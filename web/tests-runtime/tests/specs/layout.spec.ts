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

// The page is the viewport, never more (AppShell, App's Viewport): on every
// page the document itself never scrolls, the sidebar runs top to bottom
// with its account row (Sign out) on screen, and what does not fit scrolls
// inside the page's own scroller. Run on Chromium and (by default) WebKit,
// at a tablet's size and at a short one where the page cannot fit.
//
// Neither harness browser has Safari's toolbars: on iPadOS 26 Safari draws
// its toolbar over the page and sized 100dvh past what it shows, which is
// how the shell (100dvh, and a 100dvh sidebar over the bottom inset's
// padding) left the page scrolling there. The shell no longer takes its
// height from a viewport unit, and what this spec can see is the rule
// itself: a page longer than the viewport scrolls inside, not the document.
// How it sits under Safari's toolbar is for the device (the PR's checks).

import { expect, test, type Page } from '@playwright/test';
import { D, go, signIn } from '../lib/rt.ts';

// An iPad Air's page in portrait, Safari's bars taken off; a short one.
const TABLET = { width: 820, height: 1106 };
const SHORT = { width: 1024, height: 560 };

/** The document against the viewport, after asking it to scroll. */
async function documentState(page: Page) {
  return page.evaluate(() => {
    const se = document.scrollingElement ?? document.documentElement;
    window.scrollTo(0, 200);
    const scrolled = window.scrollY;
    window.scrollTo(0, 0);
    return {
      taller: se.scrollHeight > se.clientHeight,
      wider: se.scrollWidth > se.clientWidth,
      scrolled,
      overscroll: getComputedStyle(document.documentElement).overscrollBehaviorY,
    };
  });
}

async function expectStill(page: Page, what: string): Promise<void> {
  await expect.poll(() => documentState(page), { message: what }).toEqual({ taller: false, wider: false, scrolled: 0, overscroll: 'none' });
}

/** The sidebar spans the viewport's height, its Sign out wholly on screen. */
async function expectSidebarFits(page: Page, what: string): Promise<void> {
  const aside = page.locator('aside').filter({ has: page.getByRole('button', { name: 'Sign out' }) });
  await expect
    .poll(
      () =>
        aside.evaluate((el) => {
          const a = el.getBoundingClientRect();
          const out = el.querySelector('button[aria-label="Sign out"]')?.getBoundingClientRect();
          return {
            top: Math.round(a.top),
            bottomAtViewport: Math.abs(a.bottom - innerHeight) < 1,
            signOutOnScreen: out !== undefined && out.top >= 0 && out.bottom <= innerHeight,
          };
        }),
      { message: what },
    )
    .toEqual({ top: 0, bottomAtViewport: true, signOutOnScreen: true });
}

/** The page's own scroller takes what does not fit: it scrolls, the document does not. */
async function expectScrollsInside(page: Page, what: string): Promise<void> {
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const s = document.querySelector<HTMLElement>('[data-page-scroll]');
          if (s === null) return 'no scroller';
          s.scrollTop = 200;
          const moved = s.scrollTop;
          s.scrollTop = 0;
          return { overflows: s.scrollHeight > s.clientHeight, moved: moved > 0 };
        }),
      { message: what },
    )
    .toEqual({ overflows: true, moved: true });
}

test('signed in: every page is the viewport, the sidebar whole, the page scrolling inside', async ({ page }) => {
  await page.setViewportSize(TABLET);
  await signIn(page);
  await expect(page.getByRole('list', { name: 'Machines' })).toBeVisible();
  for (const path of ['/', '/apps', '/terminals', '/machines', '/settings', '/workspace']) {
    await go(page, path);
    await expectStill(page, `${path} at ${TABLET.width} x ${TABLET.height}: the document does not scroll`);
    await expectSidebarFits(page, `${path} at ${TABLET.width} x ${TABLET.height}: the sidebar fits`);
  }
  await page.setViewportSize(SHORT);
  for (const path of ['/', '/settings']) {
    await go(page, path);
    await expectStill(page, `${path} at ${SHORT.width} x ${SHORT.height}: the document does not scroll`);
    await expectSidebarFits(page, `${path} at ${SHORT.width} x ${SHORT.height}: the sidebar fits`);
    await expectScrollsInside(page, `${path} at ${SHORT.width} x ${SHORT.height}: the page scrolls inside`);
  }
  // A new page starts at its top.
  await page.evaluate(() => {
    const s = document.querySelector<HTMLElement>('[data-page-scroll]');
    if (s !== null) s.scrollTop = s.scrollHeight;
  });
  await go(page, '/');
  await expect.poll(() => page.evaluate(() => document.querySelector<HTMLElement>('[data-page-scroll]')?.scrollTop)).toBe(0);
});

test('signed out: the sign-in page is the viewport, and scrolls inside when it does not fit', async ({ page }) => {
  await page.setViewportSize(TABLET);
  await page.goto(D);
  await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible();
  await expectStill(page, 'sign-in at a tablet: the document does not scroll');
  // A phone on its side: the card is taller than the page.
  await page.setViewportSize({ width: 740, height: 340 });
  await expectStill(page, 'sign-in on a short page: the document does not scroll');
  await expectScrollsInside(page, 'sign-in on a short page: it scrolls inside');
});
