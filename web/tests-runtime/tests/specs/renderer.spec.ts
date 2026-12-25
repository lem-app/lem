// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The harness's GL is software (Firefox has none), so term.js picks the DOM
// there; the WebGL paths run with the hook passing the software GL off as a
// GPU. What is tested is the choice and the fallback, not a GPU's speed.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, activateFrame, open, resourceFrame, signIn } from '../lib/rt.ts';
import { hookContext, termStats } from '../lib/term-hook.ts';
import { ROWS_ON } from '../lib/screen.ts';

test.skip(ROWS_ON, 'how xterm.js chooses its renderer: with the rows on it draws nothing, and rows-renderer.spec.ts says it for the rows');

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

/** `on` hides the frame, as the dashboard hides a pane. */
const hideFrame = async (f: Frame, on: boolean) => {
  const iframe = await f.frameElement();
  await iframe.evaluate((el, v) => void ((el as HTMLElement).style.display = v ? 'none' : ''), on);
};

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
    expect(await renderer(f), 'WebGL on a software GL, slower than the DOM').toBe('dom');
    // WebKit names its software GL "Apple GPU" on Linux, a mask; both are
    // refused as software.
    if (browserName === 'firefox') expect(why, 'Firefox here has no WebGL').toBe('none');
    else expect(why).toBe('software');
    // Judged on the addon's own context, which is given back at once.
    expect(await hasContext(f), 'the software GL\'s context was kept').toBe(false);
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
    await expect.poll(() => renderer(f), { message: 'a lost context left WebGL drawing (a blank grid)', timeout: 2000, intervals: [50] }).toBe('dom');
    expect(Date.now() - t0, 'the fallback took as long as the addon\'s own wait').toBeLessThan(2500);
    await expect(f.locator('.xterm-rows')).toContainText('more-output-2');
    await activateFrame(page, f);
    await f.locator('.xterm').click();
    await page.keyboard.type('lines\r');
    await expect(f.locator('.xterm-rows')).toContainText('line-200');
    // WebGL is not asked for again: it would take another frame's context.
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
    await expect.poll(() => renderer(f), { message: 'a hidden frame kept its WebGL context', timeout: 10_000, intervals: [250] }).toBe('dom');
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
    // Counts from the frame's start: the vendored script's global is wrapped
    // as it is defined.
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
    // term.js's SLOW_GPU.atlasArea.
    const budget = 4 * 1024 * 1024;
    // term.js does not count the addon's first page (512 px square); the wrapper here does.
    const past = budget + 512 * 512;
    await page.setViewportSize({ width: 640, height: 400 });
    const f = await terminal(page);
    expect(await renderer(f), 'the harness\'s forced WebGL did not draw').toBe('webgl');
    expect((await areas()).length, 'the counting wrapper missed the first addon').toBe(1);
    // Written to xterm.js, not sent by the machine: the slow-WebGL net judges the machine's
    // output alone, and on a loaded computer it rightly takes WebGL from a flood of that.
    const screenOfNewGlyphs = (n: number) => f.evaluate((from) => new Promise<void>((drawn) => {
      type Term = { cols: number; rows: number; write(s: string, parsed: () => void): void; onRender(f: () => void): { dispose(): void } };
      const { term } = (window as unknown as { __lemT: { term: Term } }).__lemT;
      const wide = Math.floor(term.cols / 2);
      let text = '';
      for (let k = 0; k < wide * term.rows; k++) {
        const id = from * wide * term.rows + k;
        text += `\x1b[${Math.floor(k / wide) + 1};${(k % wide) * 2 + 1}H\x1b[38;2;255;${(id >> 8) & 255};${id & 255}m${String.fromCodePoint(0x4e00 + (id % 0x5000))}`;
      }
      term.write(`${text}\x1b[0m`, () => {
        const r = term.onRender(() => {
          r.dispose();
          drawn();
        });
      });
    }), n);
    for (let n = 0; n < 60; n++) {
      const a = await areas();
      if (a.length > 1 || (a[0]?.now ?? 0) > past) break;
      await screenOfNewGlyphs(n);
    }
    expect(await renderer(f), `WebGL gave way during the glyphs (data-gpu ${await gpuWhy(f)}): the test measured nothing`).toBe('webgl');
    expect((await areas())[0]?.most ?? 0, 'the glyphs did not grow the atlas past the budget').toBeGreaterThan(budget);
    await expect.poll(async () => ({ addons: (await areas()).length, renderer: await renderer(f) }), { message: 'the atlas grew past SLOW_GPU.atlasArea and was kept: no new addon' }).toEqual({ addons: 2, renderer: 'webgl' });
    const a = await areas();
    test.info().annotations.push({ type: 'atlas', description: JSON.stringify(a) });
    expect(a[1]?.now ?? -1, 'the new addon\'s atlas').toBeLessThan(budget);
    await activateFrame(page, f);
    await f.locator('.xterm').click();
    await page.keyboard.type('more\r');
    await expect(f.locator('.lem-test-rows')).toContainText('more-output-2');
  });

  test('a terminal takes the one WebGL context it draws with, and none to ask about the GPU', async ({ page, browserName }) => {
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

  test('WebGL that falls behind a flood gives way to the DOM, for the rest of the page\'s life', async ({ page }) => {
    const f = await terminal(page);
    test.skip((await renderer(f)) !== 'webgl', 'no WebGL in this browser here');
    // A small grid keeps up in software here, so the slowness is planted:
    // every draw call takes 60 ms of the main thread.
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
    await expect.poll(() => renderer(f), { message: 'WebGL that fell behind kept drawing', timeout: 15_000, intervals: [250] }).toBe('dom');
    expect(await gpuWhy(f)).toBe('slow');
    await page.keyboard.press('Control+C');
    await expect(f.locator('.lem-test-rows')).toContainText('flood stopped', { timeout: 5000 });
    // Hidden past releaseAfter and shown again, it must stay on the DOM.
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

// The DOM renderer blinks a cursor with an animation that never ends. While one runs the
// browser makes a frame every 16.7 ms, and what arrives after a key is handled only after the
// next of them: in this harness a key's echo was then handed to xterm 11.7 ms after the key at
// the median, and 1.7 ms after it with no animation running.
test('a focused terminal at rest runs no animation: its cursor is steady, and blinks only while a program asks for it', async ({ page }) => {
  const f = await terminal(page);
  expect(await renderer(f)).toBe('dom');
  await expect(f.locator('.xterm-focus .xterm-cursor')).toHaveCount(1);
  const running = () => f.evaluate(() => document.getAnimations().filter((a) => a.playState === 'running').length);
  const write = (text: string) => f.evaluate((t) => (window as unknown as { __lemT: { term: { write(s: string): void } } }).__lemT.term.write(t), text);
  await page.waitForTimeout(300);
  expect(await running(), 'animations running in an idle, focused terminal').toBe(0);
  // The program's choice is kept, and the same count sees a cursor that blinks: none above is
  // not a count of nothing.
  await write('\x1b[?12h');
  await expect.poll(running).toBe(1);
  await write('\x1b[?12l');
  await expect.poll(running).toBe(0);
});
