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
// Neither harness browser has Safari's toolbars. On iPadOS 26 Safari, its
// toolbar floating over the page, the root kept a scroll range of its own
// (from the toolbar's insets, whatever the document's height): the whole
// shell could be dragged up or down and stayed there, a strip of page
// background opening above or below it. A fixed shell and
// overscroll-behavior (v0.1.8) did not stop that; a root that is no
// scroller does (index.html: overflow hidden on html and body). What this
// spec can do is stand in for that range: a strip that makes the document
// taller than the viewport, then the user's own wheel and (Chromium) touch
// drags over the sidebar, the header and the page, which must move neither
// the document nor the shell. How it sits under Safari's toolbar is for
// the device.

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
      // The root is no scroller (index.html): neither html nor body.
      root: [getComputedStyle(document.documentElement).overflowY, getComputedStyle(document.body).overflowY],
    };
  });
}

async function expectStill(page: Page, what: string): Promise<void> {
  await expect.poll(() => documentState(page), { message: what }).toEqual({ taller: false, wider: false, scrolled: 0, overscroll: 'none', root: ['hidden', 'hidden'] });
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

/** Where the shell (the sidebar's box) sits, and how far the document has scrolled. */
function shellState(page: Page) {
  return page.evaluate(() => {
    const shell = document.querySelector('aside')?.parentElement?.getBoundingClientRect();
    return {
      scrollY: Math.round(window.scrollY),
      top: shell === undefined ? null : Math.round(shell.top),
      bottomAtViewport: shell !== undefined && Math.abs(shell.bottom - innerHeight) < 1,
    };
  });
}

const STILL = { scrollY: 0, top: 0, bottomAtViewport: true };

test('the root is no scroller: a wheel or a drag anywhere moves neither the document nor the shell', async ({ page, browserName }) => {
  await page.setViewportSize(TABLET);
  await signIn(page);
  await expect(page.getByRole('list', { name: 'Machines' })).toBeVisible();
  await go(page, '/');
  await expect.poll(() => shellState(page)).toEqual(STILL);
  // Safari's own range on the root, stood in for: the document 120px
  // taller than the viewport.
  await page.evaluate(() => {
    const strip = document.createElement('div');
    strip.id = 'stand-in';
    strip.style.height = `${innerHeight + 120}px`;
    document.body.append(strip);
  });
  const header = await page.locator('header').first().boundingBox();
  const side = await page.getByRole('navigation', { name: 'Main' }).boundingBox();
  const content = await page.locator('[data-page-scroll]').boundingBox();
  if (header === null || side === null || content === null) throw new Error('no header, sidebar or page');
  const spots = {
    header: { x: header.x + header.width / 2, y: header.y + header.height / 2 },
    sidebar: { x: side.x + side.width / 2, y: side.y + side.height - 20 },
    // The home page fits: its scroller has nothing to scroll.
    page: { x: content.x + content.width / 2, y: content.y + content.height / 2 },
  };
  for (const [where, at] of Object.entries(spots)) {
    for (const dy of [300, -300]) {
      await page.mouse.move(at.x, at.y);
      await page.mouse.wheel(0, dy);
      await page.waitForTimeout(150);
      expect(await shellState(page), `a wheel of ${dy} over the ${where}`).toEqual(STILL);
    }
  }
  if (browserName === 'chromium') {
    // Touch drags, both ways, as a finger on a tablet's page.
    const cdp = await page.context().newCDPSession(page);
    for (const [where, at] of Object.entries(spots)) {
      for (const yDistance of [-200, 200]) {
        await cdp.send('Input.synthesizeScrollGesture', { x: at.x, y: at.y, yDistance, gestureSourceType: 'touch', speed: 1200 });
        await page.waitForTimeout(150);
        expect(await shellState(page), `a touch drag of ${yDistance} on the ${where}`).toEqual(STILL);
      }
    }
    await cdp.detach();
  }
  await page.evaluate(() => document.getElementById('stand-in')?.remove());
  // What does not fit still scrolls inside, by the user's own wheel.
  await page.setViewportSize(SHORT);
  await go(page, '/settings');
  const box = await page.locator('[data-page-scroll]').boundingBox();
  if (box === null) throw new Error('no page scroller');
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, 300);
  await expect
    .poll(() => page.evaluate(() => document.querySelector<HTMLElement>('[data-page-scroll]')?.scrollTop ?? 0))
    .toBeGreaterThan(0);
  expect(await shellState(page)).toEqual(STILL);
});
