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
// where the browser gives a context, its DOM renderer where it does not,
// on a lost context (at once, never a blank grid), and while the frame is
// hidden past GPU.releaseAfter (its context given back), WebGL again when
// shown. In the harness's containers a GPU is software (Chromium's
// SwiftShader, Mesa's llvmpipe where WebKit and Firefox have WebGL at all):
// what is tested is the choice and the fallback, not a real GPU's speed.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, open, resourceFrame, signIn } from '../lib/rt.ts';
import { RENDERER, hookContext, termStats } from '../lib/term-hook.ts';

async function terminal(page: Page): Promise<Frame> {
  await signIn(page);
  await open(page, RES.termA);
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  await f.locator('.xterm').click();
  return f;
}

const renderer = async (f: Frame) => (await termStats(f)).renderer;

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

test('the terminal draws with WebGL where the browser has it (Chromium does, in software here)', async ({ page, browserName }) => {
  test.skip(RENDERER === 'dom', 'the run takes WebGL away');
  const f = await terminal(page);
  const r = await renderer(f);
  test.info().annotations.push({ type: 'renderer', description: `${browserName}: ${r}` });
  if (browserName === 'chromium') expect(r).toBe('webgl');
  else expect(['webgl', 'dom']).toContain(r);
  await page.keyboard.type('more\r');
  await expect(f.locator('.lem-test-rows')).toContainText('more-output-2');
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

test('a lost WebGL context falls back to the DOM at once, never a blank grid, and the terminal keeps drawing', async ({ page }) => {
  const f = await terminal(page);
  test.skip((await renderer(f)) !== 'webgl', 'no WebGL in this browser here');
  await page.keyboard.type('more\r');
  await expect(f.locator('.lem-test-rows')).toContainText('more-output-2');
  const t0 = Date.now();
  expect(await loseContext(f)).toBe(true);
  // xterm's addon alone waits 3 s for the context to come back, drawing
  // nothing; term.js falls back as the loss is reported.
  await expect.poll(() => renderer(f), { timeout: 2000, intervals: [50] }).toBe('dom');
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
  const iframe = await f.frameElement();
  const hide = (on: boolean) => iframe.evaluate((el, v) => void ((el as HTMLElement).style.display = v ? 'none' : ''), on);
  await hide(true);
  // Kept for GPU.releaseAfter (5 s: a tab switched away and back keeps
  // it), then given back.
  await page.waitForTimeout(2000);
  expect(await renderer(f), 'released at once: a quick tab switch would lose it').toBe('webgl');
  await expect.poll(() => renderer(f), { timeout: 10_000, intervals: [250] }).toBe('dom');
  expect(await hasContext(f), 'the context is given back, not only unused').toBe(false);
  await hide(false);
  await expect.poll(() => renderer(f), { timeout: 3000, intervals: [100] }).toBe('webgl');
  expect(await hasContext(f)).toBe(true);
  await f.locator('.xterm').click();
  await page.keyboard.type('more\r');
  await expect(f.locator('.lem-test-rows')).toContainText('more-output-2');
});
