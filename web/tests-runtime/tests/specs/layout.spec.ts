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
// with its account row (the account menu) on screen, and what does not fit scrolls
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
//
// What CSS alone did not hold on the device (lib/root-lock.ts): after
// Safari's keyboard had been up the page stayed offset and pannable, so a
// one-finger drag that nothing under it scrolls is cancelled (Safari's
// touch events, synthesised here: neither browser pans like iPadOS), and
// an offset the page is left at goes back to 0 once no keyboard is up
// (Safari's keyboard stood in for by a visual viewport shorter than the
// layout one). And the home indicator's inset (Chromium: CDP sets it) is
// padding inside the sidebar and the page, not a strip under the shell.

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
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

/** The sidebar spans the viewport's height, its account menu wholly on screen. */
async function expectSidebarFits(page: Page, what: string): Promise<void> {
  const aside = page.locator('aside').filter({ has: page.getByRole('button', { name: /^Account menu/ }) });
  await expect
    .poll(
      () =>
        aside.evaluate((el) => {
          const a = el.getBoundingClientRect();
          const out = el.querySelector('button[aria-label^="Account menu"]')?.getBoundingClientRect();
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
  // taller than the viewport (after body, which clips what is in it).
  await page.evaluate(() => {
    const strip = document.createElement('div');
    strip.id = 'stand-in';
    strip.style.height = `${innerHeight + 120}px`;
    document.documentElement.append(strip);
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

// An iPad's home indicator: Safari's bottom safe-area inset (20 points).
// Chromium only: CDP can set the insets env(safe-area-inset-*) reads.
test("the home indicator's inset is inside the sidebar and the page, and the shell reaches the bottom", async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'CDP sets the safe-area insets');
  await page.setViewportSize(TABLET);
  const cdp = await page.context().newCDPSession(page);
  // (Not in Playwright's CDP types.)
  await (cdp.send as (m: string, p: object) => Promise<unknown>)('Emulation.setSafeAreaInsetsOverride', { insets: { bottom: 20 } });
  await signIn(page);
  await expect(page.getByRole('list', { name: 'Machines' })).toBeVisible();
  for (const path of ['/', '/workspace']) {
    await go(page, path);
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            // The override took: env() reads 20 here.
            const probe = document.createElement('div');
            probe.style.paddingBottom = 'env(safe-area-inset-bottom)';
            document.body.append(probe);
            const inset = getComputedStyle(probe).paddingBottom;
            probe.remove();
            const aside = document.querySelector('aside');
            const main = document.querySelector('main');
            const out = aside?.querySelector('button[aria-label^="Account menu"]')?.getBoundingClientRect();
            return {
              inset,
              sidebarToBottom: aside !== null && Math.abs(aside.getBoundingClientRect().bottom - innerHeight) < 1,
              mainToBottom: main !== null && Math.abs(main.getBoundingClientRect().bottom - innerHeight) < 1,
              signOutClear: out !== undefined && out.bottom <= innerHeight - 20,
            };
          }),
        { message: `${path}: the shell to the bottom, its content clear of the inset` },
      )
      .toEqual({ inset: '20px', sidebarToBottom: true, mainToBottom: true, signOutClear: true });
  }
  await cdp.detach();
});

/** A one-finger drag by dy on the dashboard's own page, from the middle of
 * what matches selector (or 200px into it), as Safari's touch events carry
 * it: whether the move was cancelled. */
function dragCancelled(page: Page, selector: string, dy: number): Promise<boolean> {
  return page.evaluate(
    ({ selector, dy }) => {
      const el = document.querySelector(selector);
      if (el === null) throw new Error(`no ${selector}`);
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2;
      const y = r.top + Math.min(r.height / 2, 200);
      const target = document.elementFromPoint(x, y) ?? el;
      const fire = (type: string, py: number) => {
        const e = new Event(type, { bubbles: true, cancelable: true });
        const pt = { clientX: x, clientY: py, target };
        Object.defineProperty(e, 'touches', { value: { length: 1, item: (i: number) => (i === 0 ? pt : null), 0: pt } });
        target.dispatchEvent(e);
        return e.defaultPrevented;
      };
      fire('touchstart', y);
      const cancelled = fire('touchmove', y + dy);
      fire('touchend', y + dy);
      return cancelled;
    },
    { selector, dy },
  );
}

test('a drag that nothing under it scrolls cannot pan the page; a scroller keeps its own', async ({ page }) => {
  await page.setViewportSize(TABLET);
  await signIn(page);
  await expect(page.getByRole('list', { name: 'Machines' })).toBeVisible();
  await go(page, '/');
  for (const dy of [-60, 60]) {
    expect(await dragCancelled(page, 'header', dy), `the header, ${dy}`).toBe(true);
    expect(await dragCancelled(page, 'aside', dy), `the sidebar, ${dy}`).toBe(true);
  }
  // The home page at its top: a pull down has nothing to scroll.
  expect(await dragCancelled(page, '[data-page-scroll]', 60), 'the home page at its top, finger down').toBe(true);
  // A page that does not fit scrolls by the finger, down from its top; at
  // its top a pull down has nothing to scroll.
  await page.setViewportSize(SHORT);
  await go(page, '/settings');
  await expect.poll(() => page.evaluate(() => document.querySelector<HTMLElement>('[data-page-scroll]')?.scrollTop)).toBe(0);
  expect(await dragCancelled(page, '[data-page-scroll]', -60), 'settings, finger up').toBe(false);
  expect(await dragCancelled(page, '[data-page-scroll]', 60), 'settings at its top, finger down').toBe(true);
});

test("an offset Safari's keyboard left the page at goes back to 0 once the keyboard is down", async ({ page }) => {
  await page.setViewportSize(TABLET);
  await signIn(page);
  await expect(page.getByRole('list', { name: 'Machines' })).toBeVisible();
  await go(page, '/');
  // Room for Safari's scroll, stood in for as above.
  await page.evaluate(() => {
    const strip = document.createElement('div');
    strip.id = 'stand-in';
    strip.style.height = `${innerHeight + 120}px`;
    document.documentElement.append(strip);
  });
  // Safari's keyboard up: the visual viewport 400px short of the layout
  // viewport, and the page scrolled to the caret.
  await page.evaluate(() => {
    const w = window as unknown as { __vv?: PropertyDescriptor };
    w.__vv = Object.getOwnPropertyDescriptor(window, 'visualViewport') ?? Object.getOwnPropertyDescriptor(Window.prototype, 'visualViewport');
    const fake = Object.assign(new EventTarget(), { height: innerHeight - 400, width: innerWidth, offsetTop: 0, offsetLeft: 0, pageTop: 0, pageLeft: 0, scale: 1 });
    Object.defineProperty(window, 'visualViewport', { configurable: true, get: () => fake });
    window.scrollTo(0, 80);
  });
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => Math.round(scrollY)), "the keyboard up: Safari's scroll stays").toBe(80);
  // The keyboard goes down, and the page is left where it was.
  await page.evaluate(() => {
    const w = window as unknown as { __vv?: PropertyDescriptor };
    if (w.__vv !== undefined) Object.defineProperty(window, 'visualViewport', w.__vv);
    dispatchEvent(new Event('resize'));
  });
  await expect.poll(() => page.evaluate(() => Math.round(scrollY)), 'the keyboard down: back to 0').toBe(0);
  // A later offset (Safari panning the page) goes back too.
  await page.evaluate(() => window.scrollTo(0, 50));
  await expect.poll(() => page.evaluate(() => Math.round(scrollY)), 'a later offset: back to 0').toBe(0);
  await page.evaluate(() => document.getElementById('stand-in')?.remove());
});
