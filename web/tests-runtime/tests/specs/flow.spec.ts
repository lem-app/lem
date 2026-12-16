// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The frame grants the stream's SWSP credit back as xterm parses output, not as it arrives.
// The fake host keeps that credit as the engine does, and its "flood" writes as fast as the
// credit allows until ^C.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { ROWS_ON } from '../lib/screen.ts';
import { RES, activateFrame, hostLog, open, resourceFrame, signIn } from '../lib/rt.ts';
import { stall, termStats } from '../lib/term-hook.ts';

/** Must match connection.js's STREAM_WINDOW and the engine's. */
const WINDOW = 1 << 20;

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

const floodEvents = async (t0: number) => (await hostLog('flood')).filter((l) => l.at >= t0 && l.terminal === RES.termA.id);

test('a flood: xterm never holds more than the window unparsed, the flood keeps going, and ^C ends it at once', async ({ page }) => {
  test.skip(ROWS_ON, 'counts what xterm.js holds unparsed and the credit it grants; with the rows the window is frames in flight, paced by acks, which the engine\'s own tests hold');
  const f = await terminal(page);
  const t0 = Date.now();
  await page.keyboard.type('flood\r');
  await expect.poll(async () => (await floodEvents(t0)).length).toBeGreaterThan(0);
  const s0 = await termStats(f);
  await page.waitForTimeout(4000);
  const s1 = await termStats(f);
  expect(s1.parsed - s0.parsed, 'the flood stalled: no credit came back').toBeGreaterThan(2 * WINDOW);
  expect(s1.maxPending, `xterm held ${s1.maxPending} bytes unparsed: credit was granted as output arrived`).toBeLessThanOrEqual(WINDOW);
  const t1 = Date.now();
  await page.keyboard.press('Control+C');
  await expect(f.locator('.lem-test-rows'), '^C did not end the flood within 3 s').toContainText('flood stopped', { timeout: 3000 });
  test.info().annotations.push({ type: '^C to drawn', description: `${Date.now() - t1} ms; at most ${s1.maxPending} bytes unparsed` });
  const ev = await floodEvents(t0);
  expect(ev.map((e) => e['event'])).toEqual(['start', 'stop']);
});

test('a frame that stops parsing stops the flood a window on, and its keys still go through', async ({ page }) => {
  test.skip(ROWS_ON, 'counts what xterm.js holds unparsed and the credit it grants; with the rows the window is frames in flight, paced by acks, which the engine\'s own tests hold');
  const f = await terminal(page);
  await stall(f, true);
  const t0 = Date.now();
  await page.keyboard.type('flood\r');
  await expect.poll(async () => (await floodEvents(t0)).length).toBeGreaterThan(0);
  await page.waitForTimeout(2000);
  const a = await termStats(f);
  await page.waitForTimeout(2000);
  const b = await termStats(f);
  // Nothing granted back, so nothing more sent: at most the window plus what was granted
  // before the stall reached the frame.
  expect(b.written - a.written, 'the flood went on with no credit granted').toBe(0);
  expect(b.written, 'more than a window was sent with no credit granted').toBeLessThanOrEqual(2 * WINDOW);
  // Input has credit of its own: keys reach the shell while output waits.
  const t1 = Date.now();
  await page.keyboard.type('ab');
  await page.keyboard.press('Control+C');
  await expect
    .poll(async () => (await hostLog('stdin')).filter((l) => l.at >= t1 && l.terminal === RES.termA.id).map((l) => String(l['data'])).join(''), { timeout: 2000 })
    .toBe('ab\x03');
  await expect.poll(async () => (await floodEvents(t0)).map((e) => e['event']), { timeout: 2000 }).toEqual(['start', 'stop']);
  await stall(f, false);
  await expect(f.locator('.lem-test-rows')).toContainText('flood stopped', { timeout: 10_000 });
});

test('a hidden terminal does not deadlock its stream: shown again, the flood is there and ^C ends it', async ({ page }) => {
  test.skip(ROWS_ON, 'counts what xterm.js holds unparsed and the credit it grants; with the rows the window is frames in flight, paced by acks, which the engine\'s own tests hold');
  const f = await terminal(page);
  const iframe = await f.frameElement();
  const t0 = Date.now();
  await page.keyboard.type('flood\r');
  await expect.poll(async () => (await floodEvents(t0)).length).toBeGreaterThan(0);
  await iframe.evaluate((el) => void ((el as HTMLElement).style.display = 'none'));
  await page.waitForTimeout(3000);
  const hidden = await termStats(f);
  await iframe.evaluate((el) => void ((el as HTMLElement).style.display = ''));
  await page.waitForTimeout(1500);
  const shown = await termStats(f);
  expect(shown.parsed, 'the stream stopped while hidden and did not start again').toBeGreaterThan(hidden.parsed);
  expect(shown.maxPending).toBeLessThanOrEqual(WINDOW);
  await activateFrame(page, f);
  await f.locator('.xterm').click();
  await page.keyboard.press('Control+C');
  await expect(f.locator('.lem-test-rows')).toContainText('flood stopped', { timeout: 3000 });
});
