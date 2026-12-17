// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// With the rows on, the page draws the rows itself (draw.js): WebGL 2 where the browser gives a
// GPU, else the page's own rows. These say for the rows what renderer.spec.ts says for xterm.js:
// the choice, the fallback, a hidden terminal's context, a slow GPU, and nothing running at rest.
// The harness's GL is software; the 'webgl' hook passes it off as a GPU.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, activateFrame, hostPrint, open, resourceFrame, signIn } from '../lib/rt.ts';
import { hookContext } from '../lib/term-hook.ts';
import { ROWS_ON } from '../lib/screen.ts';

test.skip(!ROWS_ON, 'the rows\' own; renderer.spec.ts says it for xterm.js');

async function terminal(page: Page): Promise<Frame> {
  await signIn(page);
  await open(page, RES.termA);
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  await activateFrame(page, f);
  await f.locator('.xterm').click();
  return f;
}

/** How the rows draw: 'webgl', 'dom', 'canvas', or 'none' while a hidden terminal has no way. */
const renderer = (f: Frame) => f.evaluate(() => (document.querySelector('.lem-rows') as HTMLElement | null)?.dataset['renderer'] ?? 'none');
const gpuWhy = (f: Frame) => f.evaluate(() => (document.querySelector('.lem-rows') as HTMLElement | null)?.dataset['gpu'] ?? null);

const hideFrame = async (f: Frame, on: boolean) => {
  const iframe = await f.frameElement();
  await iframe.evaluate((el, v) => void ((el as HTMLElement).style.display = v ? 'none' : ''), on);
};

const hasContext = (f: Frame) =>
  f.evaluate(() => [...document.querySelectorAll('.lem-rows canvas')].some((c) => {
    const gl = (c as HTMLCanvasElement).getContext('webgl2');
    return gl !== null && !gl.isContextLost();
  }));

const loseContext = (f: Frame) =>
  f.evaluate(() => {
    for (const c of document.querySelectorAll('.lem-rows canvas')) {
      const lose = (c as HTMLCanvasElement).getContext('webgl2')?.getExtension('WEBGL_lose_context');
      if (lose) {
        lose.loseContext();
        return true;
      }
    }
    return false;
  });

async function typeMore(page: Page, f: Frame): Promise<void> {
  await activateFrame(page, f);
  await f.locator('.xterm').click();
  await page.keyboard.type('more\r');
  await expect(f.locator('.lem-rows')).toContainText('more-output-2');
}

test.describe('as it is', () => {
  test.use({ termRenderer: 'auto' });

  test('rows: a software GL that names itself so (Chromium\'s here) is refused, the page\'s own rows draw, and no context is kept', async ({ page, browserName }) => {
    const f = await terminal(page);
    // WebKit's GL here calls itself "Apple GPU" and is not refused: the rows' WebGL drew whole
    // screens faster there than the page's rows (the draw box's bench), unlike xterm.js's.
    const want = browserName === 'webkit' ? 'webgl' : 'dom';
    expect(await renderer(f), 'the way to draw left to choose').toBe(want);
    expect(await hasContext(f), 'a context kept, or none taken').toBe(want === 'webgl');
    await hideFrame(f, true);
    await page.waitForTimeout(1500);
    await hideFrame(f, false);
    await page.waitForTimeout(500);
    expect(await renderer(f)).toBe(want);
    await typeMore(page, f);
  });
});

test('rows: where WebGL cannot be had the page\'s own rows draw, and work', async ({ browser }) => {
  const context = await browser.newContext();
  await hookContext(context, 'dom');
  const page = await context.newPage();
  try {
    const f = await terminal(page);
    expect(await renderer(f)).toBe('dom');
    await typeMore(page, f);
  } finally {
    await context.close();
  }
});

test.describe('on a GPU (the software GL passed off as one)', () => {
  test.use({ termRenderer: 'webgl' });

  test('rows: WebGL draws where the browser gives a GPU context, and goes on drawing', async ({ page, browserName }) => {
    test.skip(browserName === 'firefox', 'no WebGL in Firefox here');
    const f = await terminal(page);
    expect(await renderer(f)).toBe('webgl');
    await typeMore(page, f);
    await page.waitForTimeout(3000);
    expect(await renderer(f)).toBe('webgl');
  });

  test('rows: a lost WebGL context gives way to the page\'s rows at once, never a blank grid, and for good', async ({ page, browserName }) => {
    test.skip(browserName === 'firefox', 'no WebGL in Firefox here');
    const f = await terminal(page);
    expect(await renderer(f)).toBe('webgl');
    await typeMore(page, f);
    const t0 = Date.now();
    expect(await loseContext(f)).toBe(true);
    await expect.poll(() => renderer(f), { timeout: 2000, intervals: [50] }).toBe('dom');
    expect(Date.now() - t0).toBeLessThan(2000);
    await expect(f.locator('.lem-rows')).toContainText('more-output-2');
    await activateFrame(page, f);
    await f.locator('.xterm').click();
    await page.keyboard.type('lines\r');
    await expect(f.locator('.lem-rows')).toContainText('line-200');
    await page.waitForTimeout(1500);
    expect(await renderer(f), 'WebGL was asked for again after it was lost').toBe('dom');
  });

  test('rows: a hidden terminal gives its WebGL context back after 5 s, and takes one again when shown, with what came meanwhile', async ({ page, browserName }) => {
    test.skip(browserName === 'firefox', 'no WebGL in Firefox here');
    const f = await terminal(page);
    expect(await renderer(f)).toBe('webgl');
    await hideFrame(f, true);
    await page.waitForTimeout(2000);
    expect(await hasContext(f), 'given back at once: a quick tab switch would lose it').toBe(true);
    await expect.poll(() => hasContext(f), { message: 'a hidden terminal kept its WebGL context', timeout: 10_000, intervals: [250] }).toBe(false);
    await hostPrint(RES.termA, 'printed-while-hidden\r\n$ ');
    await hideFrame(f, false);
    await expect.poll(() => renderer(f), { timeout: 3000, intervals: [100] }).toBe('webgl');
    expect(await hasContext(f)).toBe(true);
    await expect(f.locator('.lem-rows')).toContainText('printed-while-hidden');
    await typeMore(page, f);
  });

  test('rows: a terminal takes the one WebGL context it draws with, and none to ask about the GPU', async ({ page, browserName }) => {
    test.skip(browserName === 'firefox', 'no WebGL in Firefox here');
    await page.context().addInitScript(() => {
      if (location.pathname !== '/__bb/term') return;
      const w = window as unknown as { __contexts: number };
      w.__contexts = 0;
      const seen = new WeakSet<object>();
      const get = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, ...a: unknown[]) {
        const c = (get as (...x: unknown[]) => unknown).apply(this, a);
        if (c !== null && typeof c === 'object' && (a[0] === 'webgl2' || a[0] === 'webgl') && !seen.has(c)) {
          seen.add(c);
          w.__contexts++;
        }
        return c;
      } as unknown as typeof get;
    });
    const f = await terminal(page);
    expect(await renderer(f)).toBe('webgl');
    expect(await f.evaluate(() => (window as unknown as { __contexts: number }).__contexts), 'contexts made to draw one terminal').toBe(1);
  });

  test('rows: WebGL that draws slowly gives way to the page\'s rows, for the rest of the page\'s life', async ({ page, browserName }) => {
    test.skip(browserName === 'firefox', 'no WebGL in Firefox here');
    const f = await terminal(page);
    expect(await renderer(f)).toBe('webgl');
    // Planted: every draw call takes 60 ms of the main thread.
    await f.evaluate(() => {
      const proto = WebGL2RenderingContext.prototype as unknown as Record<string, (...a: unknown[]) => unknown>;
      const draw = proto['drawArrays'] as (...a: unknown[]) => unknown;
      proto['drawArrays'] = function (this: unknown, ...a: unknown[]) {
        const until = performance.now() + 60;
        while (performance.now() < until);
        return draw.apply(this, a);
      };
    });
    await page.keyboard.type('flood\r');
    await expect.poll(() => renderer(f), { message: 'WebGL that drew slowly kept drawing', timeout: 15_000, intervals: [250] }).toBe('dom');
    expect(await gpuWhy(f)).toBe('slow');
    await page.keyboard.press('Control+C');
    await expect(f.locator('.lem-rows')).toContainText('flood stopped', { timeout: 5000 });
    await hideFrame(f, true);
    await page.waitForTimeout(6000);
    await hideFrame(f, false);
    await page.waitForTimeout(1000);
    expect(await renderer(f)).toBe('dom');
    await typeMore(page, f);
  });
});

test('rows: a focused terminal at rest asks for no animation frame; its cursor blinks only while a program asks', async ({ page }) => {
  await page.context().addInitScript(() => {
    if (location.pathname !== '/__bb/term') return;
    const w = window as unknown as { __rafs: number };
    w.__rafs = 0;
    const raf = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (cb) => {
      w.__rafs++;
      return raf(cb);
    };
  });
  const f = await terminal(page);
  const rafsIn = async (ms: number) => {
    const a = await f.evaluate(() => (window as unknown as { __rafs: number }).__rafs);
    await page.waitForTimeout(ms);
    return (await f.evaluate(() => (window as unknown as { __rafs: number }).__rafs)) - a;
  };
  await page.waitForTimeout(500);
  expect(await rafsIn(1500), 'animation frames asked for by an idle, focused terminal').toBe(0);
  await hostPrint(RES.termA, '\x1b[?12h');
  await expect.poll(() => rafsIn(1300), { message: 'the cursor a program asked to blink did not' }).toBeGreaterThanOrEqual(2);
  await hostPrint(RES.termA, '\x1b[?12l');
  await page.waitForTimeout(700);
  expect(await rafsIn(1500), 'the cursor went on blinking').toBe(0);
});
