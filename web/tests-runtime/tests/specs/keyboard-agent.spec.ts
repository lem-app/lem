// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Safari on an iPhone, its keyboard raised by the Agent view's message box: the visual viewport
// shrinks, and innerHeight reads as short as it for a moment, as the events come, and then as tall
// as the page again with no event. The page must end above the keyboard all the same, and stay
// there as keys are typed. Imitated here: how long the moment lasts on a phone is not known, so the
// short reading lasts exactly as long as the events that come with it.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, activateFrame, open, resourceFrame, signIn } from '../lib/rt.ts';
import { agent, state, user, view } from '../lib/agent.ts';

test.beforeEach(() => agent.on());
test.afterEach(() => agent.off());

const PHONE = { width: 390, height: 664 };
const KB = 296;

test.skip(({ browserName }) => browserName === 'firefox', 'Chromium and WebKit only (no isMobile on Firefox)');
test.use({ viewport: PHONE, deviceScaleFactor: 3, hasTouch: true, isMobile: async ({ browserName }, use) => use(browserName !== 'firefox') });

type W = Window & { __kb?: EventTarget & { height: number }; __short?: number | null };

/** The keyboard at `covered` px, in steps, each step's events read with innerHeight as short as the
 * visual viewport. */
async function keyboard(page: Page, covered: number[]): Promise<void> {
  await page.evaluate(async (covered) => {
    const w = window as W;
    if (w.__kb === undefined) {
      const own = Object.getOwnPropertyDescriptor(window, 'innerHeight') ?? Object.getOwnPropertyDescriptor(Window.prototype, 'innerHeight')!;
      const real = () => own.get!.call(window) as number;
      const fake = Object.assign(new EventTarget(), { height: real(), width: innerWidth, offsetTop: 0, offsetLeft: 0, pageTop: 0, pageLeft: 0, scale: 1 });
      Object.defineProperty(window, 'visualViewport', { configurable: true, get: () => fake });
      Object.defineProperty(window, 'innerHeight', { configurable: true, get: () => w.__short ?? real() });
      w.__kb = fake;
    }
    const frame = () => new Promise((r) => requestAnimationFrame(r));
    for (const c of covered) {
      const kb = w.__kb!;
      w.__short = null;
      kb.height = innerHeight - c;
      w.__short = kb.height;
      kb.dispatchEvent(new Event('resize'));
      window.dispatchEvent(new Event('resize'));
      await frame();
      // Tall again, and nothing told.
      w.__short = null;
      await frame();
    }
  }, covered);
}

/** The most the shell and the message box reach past the visual viewport's foot over `ms`. */
async function past(page: Page, f: Frame, ms: number): Promise<{ shell: number; box: number }> {
  const frameTop = await page.evaluate(() => [...document.querySelectorAll('iframe')].find((x) => x.getBoundingClientRect().height > 0)!.getBoundingClientRect().top);
  const boxes: number[] = [];
  const shells = page.evaluate(async (ms) => {
    const out: number[] = [];
    const end = performance.now() + ms;
    while (performance.now() < end) {
      const vv = window.visualViewport!;
      const shell = document.querySelector('#root > div')!;
      // Its padding is what lies below the visible part.
      out.push(shell.getBoundingClientRect().bottom - parseFloat(getComputedStyle(shell).paddingBottom) - (vv.offsetTop + vv.height));
      await new Promise((r) => requestAnimationFrame(r));
    }
    return out;
  }, ms);
  const vvFoot = await page.evaluate(() => window.visualViewport!.offsetTop + window.visualViewport!.height);
  const t = Date.now();
  while (Date.now() - t < ms) {
    boxes.push(frameTop + (await f.locator('.lem-agent-box').evaluate((e) => e.getBoundingClientRect().bottom)) - vvFoot);
  }
  return { shell: Math.max(...(await shells)), box: Math.max(...boxes) };
}

test('the Agent view: the page ends above the keyboard while innerHeight reads as tall as the page, and stays there as keys are typed', async ({ page }) => {
  await agent.can('send', 'queue', 'interrupt');
  await agent.session();
  await agent.say(user('u1', 'Clean the build'), state('idle'));
  await signIn(page, 'u1', '/workspaces');
  await open(page, RES.termA);
  const f = await resourceFrame(page, RES.termA);
  await expect(view(f)).toBeVisible();
  await activateFrame(page, f, { tap: true });
  await keyboard(page, [0]);
  const box = f.locator('.lem-agent-box textarea');
  await box.tap();
  await expect.poll(() => f.evaluate(() => document.activeElement?.tagName)).toBe('TEXTAREA');
  await keyboard(page, Array.from({ length: 6 }, (_, i) => Math.round((KB * (i + 1)) / 6)));
  await expect(page.locator('[data-chrome="away"]')).toHaveCount(1);
  await expect.poll(() => page.evaluate(() => innerHeight)).toBe(PHONE.height);
  await expect.poll(async () => (await past(page, f, 150)).shell, { message: 'the shell ends at the keyboard' }).toBeLessThanOrEqual(1);
  // Each key: the short reading again, and the page must not move.
  for (const k of 'hey') {
    await page.keyboard.type(k);
    await keyboard(page, [KB]);
    const p = await past(page, f, 300);
    expect(p.shell, `px of the shell under the keyboard after "${k}"`).toBeLessThanOrEqual(1);
    expect(p.box, `px of the message box under the keyboard after "${k}"`).toBeLessThanOrEqual(1);
  }
  await expect(box).toHaveValue('hey');
});
