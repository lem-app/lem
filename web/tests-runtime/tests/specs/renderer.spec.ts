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

// The terminal's renderer (term.js, Renderer): xterm's WebGL renderer
// where the browser gives a context on a real GPU, its DOM renderer where
// it does not (no WebGL2, or a software GL), on a lost context (at once,
// never a blank grid), while the frame is hidden past GPU.releaseAfter (its
// context given back; WebGL again when shown), and for good once WebGL
// falls behind (SlowGpu). In the harness's containers the GL is software
// (Chromium's SwiftShader, WebKit's software GL; Firefox has none):
// term.js picks the DOM at once, by the GL's name on Chromium, by WebKit's
// "Apple GPU" off an Apple device (a mask that tells nothing), and on
// Firefox for want of WebGL2, as for a user with no GPU. The WebGL paths
// are tested with the hook passing the software GL off as a GPU
// (termRenderer 'webgl'). What is tested is the choice and the fallback,
// not a real GPU's speed.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, SECURE, open, resourceFrame, signIn } from '../lib/rt.ts';
import { hookContext, termStats } from '../lib/term-hook.ts';

async function terminal(page: Page): Promise<Frame> {
  await signIn(page);
  await open(page, RES.termA);
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  await f.locator('.xterm').click();
  return f;
}

const renderer = async (f: Frame) => (await termStats(f)).renderer;

/** Why the DOM draws for good (term.js's data-gpu): 'none', 'software', 'slow', or null. */
const gpuWhy = (f: Frame) => f.evaluate(() => document.getElementById('terminal')?.dataset['gpu'] ?? null);

/** Shows (false) or hides (true) the frame, as the dashboard hides a pane. */
const hideFrame = async (f: Frame, on: boolean) => {
  const iframe = await f.frameElement();
  await iframe.evaluate((el, v) => void ((el as HTMLElement).style.display = v ? 'none' : ''), on);
};

/** The WebGL context of the frame's grid gone, as a GPU reset or the browser's limit takes it. */
const loseContext = (f: Frame) =>
  f.evaluate(() => {
    for (const c of document.querySelectorAll('.xterm-screen canvas')) {
      const gl = (c as HTMLCanvasElement).getContext('webgl2');
      const lose = gl?.getExtension('WEBGL_lose_context');
      if (lose) {
        lose.loseContext();
        return true;
      }
    }
    return false;
  });

/** Whether the grid holds a live WebGL context. */
const hasContext = (f: Frame) =>
  f.evaluate(() => [...document.querySelectorAll('.xterm-screen canvas')].some((c) => {
    const gl = (c as HTMLCanvasElement).getContext('webgl2');
    return gl !== null && !gl.isContextLost();
  }));

test.describe('as it is', () => {
  test.use({ termRenderer: 'auto' });

  test('a software GL (this container\'s) draws with the DOM, for good, as no GPU does', async ({ page, browserName }) => {
    const f = await terminal(page);
    const why = await gpuWhy(f);
    test.info().annotations.push({ type: 'gpu', description: `${browserName}: ${why}` });
    expect(await renderer(f), `${SECURE} WebGL on a software GL, slower than the DOM`).toBe('dom');
    // Chromium has WebGL here, in SwiftShader, and says so; WebKit names
    // it "Apple GPU" on Linux (a mask): both refused as software.
    if (browserName === 'firefox') expect(why, 'Firefox here has no WebGL').toBe('none');
    else expect(why).toBe('software');
    // Hidden and shown again: still the DOM, no context asked for.
    await hideFrame(f, true);
    await page.waitForTimeout(1500);
    await hideFrame(f, false);
    await page.waitForTimeout(1500);
    expect(await renderer(f)).toBe('dom');
    await f.locator('.xterm').click();
    await page.keyboard.type('more\r');
    await expect(f.locator('.xterm-rows')).toContainText('more-output-2');
  });
});

test('where WebGL cannot be had the terminal draws with the DOM, and works', async ({ browser }) => {
  const context = await browser.newContext();
  await hookContext(context, 'dom');
  const page = await context.newPage();
  try {
    const f = await terminal(page);
    expect(await renderer(f)).toBe('dom');
    await page.keyboard.type('more\r');
    // Drawn by xterm's DOM renderer itself, not only in the hook's mirror.
    await expect(f.locator('.xterm-rows')).toContainText('more-output-2');
  } finally {
    await context.close();
  }
});

test.describe('on a GPU (the software GL passed off as one)', () => {
  test.use({ termRenderer: 'webgl' });

  test('the terminal draws with WebGL where the browser gives a GPU context', async ({ page, browserName }) => {
    const f = await terminal(page);
    const r = await renderer(f);
    test.info().annotations.push({ type: 'renderer', description: `${browserName}: ${r}` });
    if (browserName === 'chromium') expect(r).toBe('webgl');
    else expect(['webgl', 'dom']).toContain(r);
    // Idle and typing, it keeps up: no fallback.
    await page.keyboard.type('more\r');
    await expect(f.locator('.lem-test-rows')).toContainText('more-output-2');
    await page.waitForTimeout(4000);
    expect(await renderer(f)).toBe(r);
  });

  test('a lost WebGL context falls back to the DOM at once, never a blank grid, and the terminal keeps drawing', async ({ page }) => {
    const f = await terminal(page);
    test.skip((await renderer(f)) !== 'webgl', 'no WebGL in this browser here');
    await page.keyboard.type('more\r');
    await expect(f.locator('.lem-test-rows')).toContainText('more-output-2');
    const t0 = Date.now();
    expect(await loseContext(f)).toBe(true);
    // xterm's addon alone waits 3 s for the context to come back, drawing
    // nothing; term.js falls back as the loss is reported.
    await expect.poll(() => renderer(f), { message: `${SECURE} a lost context left WebGL drawing (a blank grid)`, timeout: 2000, intervals: [50] }).toBe('dom');
    expect(Date.now() - t0, 'the fallback took as long as the addon\'s own wait').toBeLessThan(2500);
    // The DOM renderer has the screen as it was, and draws what comes next.
    await expect(f.locator('.xterm-rows')).toContainText('more-output-2');
    await f.locator('.xterm').click();
    await page.keyboard.type('lines\r');
    await expect(f.locator('.xterm-rows')).toContainText('line-200');
    // Still shown: WebGL is not asked for again (it would take another
    // frame's context).
    await page.waitForTimeout(1500);
    expect(await renderer(f)).toBe('dom');
  });

  test('a hidden terminal gives its WebGL context back, and takes one again when shown, with what came meanwhile', async ({ page }) => {
    const f = await terminal(page);
    test.skip((await renderer(f)) !== 'webgl', 'no WebGL in this browser here');
    const hide = (on: boolean) => hideFrame(f, on);
    await hide(true);
    // Kept for GPU.releaseAfter (5 s: a tab switched away and back keeps
    // it), then given back.
    await page.waitForTimeout(2000);
    expect(await renderer(f), 'released at once: a quick tab switch would lose it').toBe('webgl');
    await expect.poll(() => renderer(f), { message: `${SECURE} a hidden frame kept its WebGL context`, timeout: 10_000, intervals: [250] }).toBe('dom');
    expect(await hasContext(f), 'the context is given back, not only unused').toBe(false);
    await hide(false);
    await expect.poll(() => renderer(f), { timeout: 3000, intervals: [100] }).toBe('webgl');
    expect(await hasContext(f)).toBe(true);
    await f.locator('.xterm').click();
    await page.keyboard.type('more\r');
    await expect(f.locator('.lem-test-rows')).toContainText('more-output-2');
  });

  test('the WebGL glyph atlas starts again every so many MiB of output, so a flood of new glyphs cannot grow it without bound', async ({ page }) => {
    const f = await terminal(page);
    test.skip((await renderer(f)) !== 'webgl', 'no WebGL in this browser here');
    // Counted on the instance term.js made (the hook's).
    await f.evaluate(() => {
      const w = window as unknown as { __lemT: { term: { clearTextureAtlas(): void } }; __cleared: number };
      w.__cleared = 0;
      const term = w.__lemT.term;
      const clear = term.clearTextureAtlas.bind(term);
      term.clearTextureAtlas = () => {
        w.__cleared++;
        clear();
      };
    });
    const t0 = (await termStats(f)).parsed;
    await page.keyboard.type('flood\r');
    await expect
      .poll(async () => ((await termStats(f)).parsed - t0) / 2 ** 20, { message: 'the flood did not reach 20 MiB', timeout: 30_000, intervals: [500] })
      .toBeGreaterThan(20);
    await page.keyboard.press('Control+C');
    const cleared = await f.evaluate(() => (window as unknown as { __cleared: number }).__cleared);
    const r = await renderer(f);
    // Fallen behind meanwhile (a software GL here): the atlas went with the
    // addon, which is the bound too.
    if (r === 'webgl') expect(cleared, `${SECURE} the atlas was never cleared in 20 MiB of output`).toBeGreaterThanOrEqual(1);
    else expect(await gpuWhy(f)).toBe('slow');
  });

  test('WebGL that falls behind a flood gives way to the DOM, for the rest of the page\'s life', async ({ page }) => {
    const f = await terminal(page);
    test.skip((await renderer(f)) !== 'webgl', 'no WebGL in this browser here');
    // A GPU too slow for the work: every draw call takes 60 ms of the
    // frame's main thread, as a software GL's does under load (a small
    // grid in software keeps up here, so the slowness is planted). A flood
    // then leaves output waiting and frames far apart (SLOW_GPU), window
    // after window.
    await f.evaluate(() => {
      for (const C of [WebGL2RenderingContext, WebGLRenderingContext]) {
        for (const name of ['drawElementsInstanced', 'drawArraysInstanced', 'drawElements', 'drawArrays'] as const) {
          const proto = C.prototype as unknown as Record<string, ((...a: unknown[]) => unknown) | undefined>;
          const draw = proto[name];
          if (draw === undefined) continue;
          proto[name] = function (this: unknown, ...a: unknown[]) {
            const until = performance.now() + 60;
            while (performance.now() < until);
            return draw.apply(this, a);
          };
        }
      }
    });
    await page.keyboard.type('flood\r');
    await expect.poll(() => renderer(f), { message: `${SECURE} WebGL that fell behind kept drawing`, timeout: 15_000, intervals: [250] }).toBe('dom');
    expect(await gpuWhy(f)).toBe('slow');
    await page.keyboard.press('Control+C');
    await expect(f.locator('.lem-test-rows')).toContainText('flood stopped', { timeout: 5000 });
    // No going back: hidden past releaseAfter and shown, idle, it stays.
    await hideFrame(f, true);
    await page.waitForTimeout(6000);
    await hideFrame(f, false);
    await page.waitForTimeout(2000);
    expect(await renderer(f)).toBe('dom');
    await f.locator('.xterm').click();
    await page.keyboard.type('more\r');
    await expect(f.locator('.xterm-rows')).toContainText('more-output-2');
  });
});
