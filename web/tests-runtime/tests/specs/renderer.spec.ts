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
import { RES, SECURE, activateFrame, open, resourceFrame, signIn } from '../lib/rt.ts';
import { hookContext, termStats } from '../lib/term-hook.ts';

async function terminal(page: Page): Promise<Frame> {
  await signIn(page);
  await open(page, RES.termA);
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  // A pane whose keys left it (hidden, say) is under the focus guard's cover.
  await activateFrame(page, f);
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
    // Judged on the addon's own context, which is given back at once.
    expect(await hasContext(f), 'the software GL\'s context was kept').toBe(false);
    // Hidden and shown again: still the DOM, no context asked for.
    await hideFrame(f, true);
    await page.waitForTimeout(1500);
    await hideFrame(f, false);
    await page.waitForTimeout(1500);
    expect(await renderer(f)).toBe('dom');
    await activateFrame(page, f);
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
    await activateFrame(page, f);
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
    await activateFrame(page, f);
    await f.locator('.xterm').click();
    await page.keyboard.type('more\r');
    await expect(f.locator('.lem-test-rows')).toContainText('more-output-2');
  });

  test('the WebGL glyph atlas starts again from one page once its pages pass SLOW_GPU.atlasArea, so a flood of new glyphs cannot grow it without bound', async ({ page, browserName }) => {
    test.skip(browserName === 'firefox', 'no WebGL in Firefox here');
    test.setTimeout(240_000);
    // Every WebGL addon the frame makes, and the area of the pages each
    // one's atlas adds past its first (the addon's own events), counted
    // from the frame's start: the vendored script's global is wrapped as it
    // is defined.
    await page.context().addInitScript(() => {
      if (location.pathname !== '/__bb/term') return;
      type Canvas = { width: number; height: number };
      type Addon = { onAddTextureAtlasCanvas(f: (c: Canvas) => void): unknown; onRemoveTextureAtlasCanvas(f: (c: Canvas) => void): unknown };
      const w = window as unknown as { __areas: { now: number; most: number }[] };
      w.__areas = [];
      let mod: { WebglAddon: new (...a: unknown[]) => Addon } | undefined;
      Object.defineProperty(window, 'WebglAddon', {
        configurable: true,
        get: () => mod,
        set: (v: { WebglAddon: new (...a: unknown[]) => Addon }) => {
          const Base = v.WebglAddon;
          v.WebglAddon = class extends Base {
            constructor(...a: unknown[]) {
              super(...a);
              const area = { now: 0, most: 0 };
              w.__areas.push(area);
              this.onAddTextureAtlasCanvas((c) => {
                area.now += c.width * c.height;
                area.most = Math.max(area.most, area.now);
              });
              this.onRemoveTextureAtlasCanvas((c) => void (area.now -= c.width * c.height));
            }
          };
          mod = v;
        },
      });
    });
    const areas = () => f.evaluate(() => (window as unknown as { __areas: { now: number; most: number }[] }).__areas);
    const gpu = () => f.evaluate(() => document.getElementById('terminal')?.dataset['gpu'] ?? null);
    // term.js's SLOW_GPU.atlasArea.
    const budget = 4 * 1024 * 1024;
    // A small grid, and new glyphs only in bursts (the fake host's
    // "glyphburst": a few lines in one write) with over two quiet windows
    // of term.js's after each: its slow-WebGL net (SLOW_GPU.windows = three
    // slow windows running, each SLOW_GPU.window = 1 s) sees at most two
    // windows with output in a row, however slow the software GL, so WebGL
    // draws throughout and nothing here depends on its speed. (A paced
    // flood stopped by a ^C spanned three windows on a loaded CI runner:
    // WebGL gave way, and the test measured nothing.)
    await page.setViewportSize({ width: 640, height: 400 });
    const f = await terminal(page);
    // On WebGL, or the test tests nothing: the harness forces it here.
    expect(await renderer(f), 'the harness\'s forced WebGL did not draw').toBe('webgl');
    expect((await areas()).length, 'the counting wrapper missed the first addon').toBe(1);
    // Bursts of new glyphs until a new addon came (or the first atlas has
    // grown far past the budget without one, or WebGL gave way).
    for (let i = 0; i < 60; i++) {
      const a = await areas();
      if (a.length > 1 || (a[0]?.most ?? 0) > 3 * budget || (await renderer(f)) !== 'webgl') break;
      await page.keyboard.type(`glyphburst ${i}\r`);
      await expect(f.locator('.lem-test-rows')).toContainText(`burst ${i} done`, { timeout: 5000 });
      await page.waitForTimeout(2200);
    }
    expect(await renderer(f), `WebGL gave way during the glyphs (data-gpu ${await gpu()}): the test measured nothing`).toBe('webgl');
    const a = await areas();
    test.info().annotations.push({ type: 'atlas', description: JSON.stringify(a) });
    expect(a[0]?.most ?? 0, 'the glyphs did not grow the atlas past the budget').toBeGreaterThan(budget);
    expect(a.length, `${SECURE} the atlas grew past SLOW_GPU.atlasArea and was kept: no new addon`).toBe(2);
    // Not before the budget: the first addon went only once past it, and
    // within about a second of drawing more.
    expect(a[0]?.most ?? 0).toBeLessThan(3 * budget);
    // The new addon starts from one page.
    expect(a[1]?.now ?? -1, 'the new addon\'s atlas').toBeLessThan(budget);
    await activateFrame(page, f);
    await f.locator('.xterm').click();
    await page.keyboard.type('more\r');
    await expect(f.locator('.lem-test-rows')).toContainText('more-output-2');
  });

  test('a terminal takes the one WebGL context it draws with, and none to ask about the GPU', async ({ page, browserName }) => {
    test.skip(browserName === 'firefox', 'no WebGL in Firefox here');
    // Every WebGL context the terminal frame is given, counted from the start.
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
    await activateFrame(page, f);
    await f.locator('.xterm').click();
    await page.keyboard.type('more\r');
    await expect(f.locator('.xterm-rows')).toContainText('more-output-2');
  });
});
