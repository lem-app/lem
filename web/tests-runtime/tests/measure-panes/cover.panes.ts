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

// M-5 (ADR-0015 §5.2): the drag cover. A drag starts on a pane's header
// (D's, touch-action: none), crosses two other panes' frames and is
// released over the last; each frame counts every pointer, mouse and touch
// event it gets. Variants of what D does on the drag's first move: `full`
// is §5.2 (pointer capture on the header, a transparent cover over the
// container, every slot pointer-events: none, restored 300 ms after the
// release); `capture`, `cover` and `pe` are each part alone; `none` is a
// header with no handling, the control. Then a click at the release point
// at once (inside the settle) and one 400 ms later.
//
// Input: the mouse on every engine; touch and pen on Chromium only, as CDP
// Input events (real input to the browser, not synthetic DOM events).
// Playwright cannot drag a touch on Firefox or WebKit.

import { test, type BrowserContext, type CDPSession, type Page } from '@playwright/test';
import { at, dUrl, startFixture, type CoverVariant, type DConfig } from './fixture.ts';
import { fxCmd, fxDid, fxLog, fxNow, record, sleep, xMouse, type XMouse } from './lib.ts';

const NAMES = ['p0', 'p1', 'p2'] as const;
const cfg = (cover: CoverVariant): DConfig => ({
  cover,
  frames: [
    { name: 'p0', host: 'p0', kind: 'term' },
    { name: 'p1', host: 'p1', kind: 'app' },
    { name: 'p2', host: 'p2', kind: 'app' },
  ],
});

test.beforeAll(async () => {
  await startFixture();
});

async function load(context: BrowserContext, c: DConfig): Promise<Page> {
  const page = await context.newPage();
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto(dUrl(c));
  const end = Date.now() + 15_000;
  while ((await fxLog(page)).filter((l) => l.ev === 'loaded').length < c.frames.length) {
    if (Date.now() > end) throw new Error('frames did not load');
    await sleep(50);
  }
  await sleep(300);
  return page;
}

async function counts(page: Page): Promise<Record<string, unknown>> {
  const t = await fxNow(page);
  for (const n of NAMES) await fxCmd(page, n, { do: 'counts' });
  const out: Record<string, unknown> = {};
  for (const n of NAMES) {
    const d = await fxDid(page, n, 'counts', t);
    out[n] = { ...(d['counts'] as object), kinds: d['kinds'] };
  }
  return out;
}

async function reset(page: Page): Promise<void> {
  const t = await fxNow(page);
  for (const n of NAMES) await fxCmd(page, n, { do: 'resetcounts' });
  for (const n of NAMES) await fxDid(page, n, 'resetcounts', t);
}

// The path: header of p0, then the centres of p1 and p2, in small steps.
const start = at(0, 'head');
const path = (steps: number) => {
  const pts: { x: number; y: number }[] = [];
  const a = at(0, 'head'), b = at(1, 'centre'), c = at(2, 'centre');
  for (let i = 1; i <= steps; i++) pts.push({ x: a.x + ((b.x - a.x) * i) / steps, y: a.y + ((b.y - a.y) * i) / steps });
  for (let i = 1; i <= steps; i++) pts.push({ x: b.x + ((c.x - b.x) * i) / steps, y: b.y + ((c.y - b.y) * i) / steps });
  return pts;
};
const end = at(2, 'centre');

type Input = 'mouse' | 'xmouse' | 'touch' | 'pen';

async function drag(page: Page, input: Input, cdp: CDPSession | null, xm: XMouse | null): Promise<void> {
  if (input === 'xmouse') {
    if (xm === null) throw new Error('no X mouse');
    await xm.move(start.x, start.y);
    await xm.down();
    for (const p of path(20)) await xm.move(p.x, p.y);
    await xm.up();
    return;
  }
  if (input === 'mouse') {
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    for (const p of path(20)) await page.mouse.move(p.x, p.y);
    await page.mouse.up();
    return;
  }
  if (cdp === null) throw new Error('no CDP');
  if (input === 'touch') {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: start.x, y: start.y, id: 1 }] });
    for (const p of path(20)) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: p.x, y: p.y, id: 1 }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    return;
  }
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: start.x, y: start.y, pointerType: 'pen' });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: start.x, y: start.y, button: 'left', buttons: 1, clickCount: 1, pointerType: 'pen' });
  for (const p of path(20)) await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y, button: 'left', buttons: 1, pointerType: 'pen' });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: end.x, y: end.y, button: 'left', buttons: 0, clickCount: 1, pointerType: 'pen' });
}

async function tapOrClick(page: Page, input: Input, cdp: CDPSession | null, xm: XMouse | null): Promise<void> {
  if (input === 'xmouse' && xm !== null) {
    await xm.click(end.x, end.y);
    return;
  }
  if (input === 'touch' && cdp !== null) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: end.x, y: end.y, id: 2 }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    return;
  }
  await page.mouse.click(end.x, end.y);
}

async function one(context: BrowserContext, variant: CoverVariant, input: Input): Promise<Record<string, unknown>> {
  const page = await load(context, cfg(variant));
  const cdp = input === 'touch' || input === 'pen' ? await context.newCDPSession(page) : null;
  const xm = input === 'xmouse' ? await xMouse(page) : null;
  if (input === 'xmouse' && xm === null) {
    await page.close();
    return { variant, input, skipped: 'no display or no calibration' };
  }
  await reset(page);
  const t = await fxNow(page);
  await drag(page, input, cdp, xm);
  // At once: a click (or tap) at the release point, inside the 300 ms
  // settle. Its events are told from the drag's by type: the drag pressed
  // on D's header, so a down or click in a frame is this click's.
  await tapOrClick(page, input, cdp, xm);
  await sleep(50);
  const during = await counts(page);
  const log = await fxLog(page);
  const endAt = log.find((l) => l.ev === 'd-drag-end' && l.t >= t);
  const downs = log.filter((l) => l.ev === 'd-pointerdown' && l.t >= t);
  await reset(page);
  await sleep(450);
  await tapOrClick(page, input, cdp, xm);
  await sleep(50);
  const after = await counts(page);
  const dState = await page.evaluate(() => (window as unknown as { fx: { drag: unknown } }).fx.drag);
  await page.close();
  const second = downs[1];
  return {
    variant,
    input,
    dragThenClickInFrames: during,
    // When D saw the second press (the click), after the drag's end; null
    // if the press went to a frame, not D.
    clickAfterReleaseMs: endAt && second ? second.t - endAt.t : null,
    dPresses: downs.map((l) => l['target']),
    dragEnd: endAt ? endAt['why'] : null,
    clickAfter450ms: after,
    d: dState,
  };
}

test('M-5 the drag cover: mouse', async ({ context }) => {
  const out: Record<string, unknown>[] = [];
  for (const v of ['full', 'early', 'capture', 'cover', 'pe', 'none'] as const) out.push(await one(context, v, 'mouse'));
  record('M-5 cover, mouse', out);
});

test('M-5 the drag cover: mouse, real X input', async ({ context }) => {
  const out: Record<string, unknown>[] = [];
  for (const v of ['full', 'early', 'capture', 'cover', 'pe', 'none'] as const) out.push(await one(context, v, 'xmouse'));
  record('M-5 cover, mouse (real X input)', out);
});

test('M-5 the drag cover: touch and pen (Chromium)', async ({ browser }, info) => {
  test.skip(info.project.name !== 'chromium', 'CDP touch and pen input: Chromium only');
  const out: Record<string, unknown>[] = [];
  const touch = await browser.newContext({ hasTouch: true, viewport: { width: 1920, height: 1080 } });
  for (const v of ['full', 'early', 'capture', 'cover', 'pe', 'none'] as const) out.push(await one(touch, v, 'touch'));
  await touch.close();
  const pen = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  for (const v of ['full', 'early', 'none'] as const) out.push(await one(pen, v, 'pen'));
  await pen.close();
  record('M-5 cover, touch and pen', out);
});
