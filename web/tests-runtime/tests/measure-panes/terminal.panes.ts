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

// The real terminal frame (term.js, xterm 5.5) with the fake host:
//   M-6  resize messages that reach the engine while a divider between two
//        terminals is dragged and applied live, against applied once on
//        release;
//   M-7  what the frame, xterm and the engine get for Ctrl+Shift+Space and
//        Ctrl+Space, and what D's own document gets; under navigator.platform
//        as Linux reports it here, and as macOS and Windows report it (which
//        changes xterm's and term.js's Mac branches, not the system's keys:
//        a container has no macOS, Windows or ChromeOS keyboard, IME or
//        system shortcut).

import { test, type Page } from '@playwright/test';
import { hostLog, open, RES, signIn } from '../lib/rt.ts';
import { focusTerm, termFrame, tile } from './live.ts';
import { record, sleep } from './lib.ts';

test.setTimeout(10 * 60_000);

async function resizesSince(t: number): Promise<Record<string, unknown>[]> {
  return (await hostLog('resize')).filter((l) => l.at >= t).map((l) => ({ terminal: l['terminal'], cols: l['cols'], rows: l['rows'], at: l.at - t }));
}

test('M-6 resize messages: a divider dragged live against applied on release', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  // The frames' warnings and errors, for a connection that fails here.
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') console.log(`CONSOLE ${m.type()} ${m.location().url.slice(0, 60)}: ${m.text().slice(0, 300)}`);
  });
  await signIn(page);
  await open(page, RES.termA);
  await open(page, RES.termB);
  await tile(page, [RES.termA, RES.termB], 2);
  await sleep(1500);
  const setCols = (a: number, b: number) =>
    page.evaluate(([x, y]) => {
      const p = document.querySelector<HTMLElement>('[data-testid=panes]');
      if (p) p.style.gridTemplateColumns = `minmax(0, ${x}fr) minmax(0, ${y}fr)`;
    }, [a, b] as const);
  const out: Record<string, unknown>[] = [];
  // Live: the divider follows the pointer, one step per animation frame,
  // from 50 % to 75 % over about a second.
  {
    const t = Date.now();
    await page.evaluate(async () => {
      const p = document.querySelector<HTMLElement>('[data-testid=panes]');
      if (!p) return;
      for (let i = 1; i <= 60; i++) {
        const x = 50 + (25 * i) / 60;
        p.style.gridTemplateColumns = `minmax(0, ${x}fr) minmax(0, ${100 - x}fr)`;
        await new Promise((r) => requestAnimationFrame(r));
      }
    });
    await sleep(1500);
    const r = await resizesSince(t);
    out.push({ mode: 'live, 60 steps over ~1 s, 50 % to 75 %', messages: r.length, perTerminal: count(r), sizes: r });
  }
  // On release: one change from 75 % back to 50 %.
  {
    const t = Date.now();
    await setCols(50, 50);
    await sleep(1500);
    const r = await resizesSince(t);
    out.push({ mode: 'on release, 75 % to 50 % at once', messages: r.length, perTerminal: count(r), sizes: r });
  }
  // The keyboard: four 5 % presses 100 ms apart, live, then the same
  // applied once 300 ms after the last.
  {
    const t = Date.now();
    for (let i = 1; i <= 4; i++) {
      await setCols(50 + 5 * i, 50 - 5 * i);
      await sleep(100);
    }
    await sleep(1500);
    const r = await resizesSince(t);
    out.push({ mode: 'keyboard, 4 presses applied live', messages: r.length, perTerminal: count(r) });
    const t2 = Date.now();
    await setCols(50, 50);
    await sleep(1500);
    const r2 = await resizesSince(t2);
    out.push({ mode: 'keyboard, applied once after the last press', messages: r2.length, perTerminal: count(r2) });
  }
  record('M-6 resize messages', out);
});

function count(r: Record<string, unknown>[]): Record<string, number> {
  const o: Record<string, number> = {};
  for (const x of r) o[String(x['terminal'])] = (o[String(x['terminal'])] ?? 0) + 1;
  return o;
}

const KEY_PROBE = `(() => {
  window.__keys = [];
  addEventListener('keydown', (e) => {
    const k = { key: e.key, code: e.code, ctrl: e.ctrlKey, shift: e.shiftKey, alt: e.altKey, meta: e.metaKey, trusted: e.isTrusted };
    window.__keys.push(k);
    setTimeout(() => { k.defaultPrevented = e.defaultPrevented; }, 0);
  }, true);
  addEventListener('keypress', (e) => window.__keys.push({ keypress: e.key }), true);
  addEventListener('beforeinput', (e) => window.__keys.push({ beforeinput: e.inputType, data: e.data }), true);
  return navigator.platform;
})()`;

const hex = (s: string) => [...s].map((c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join(' ');

test('M-7 the chord and Ctrl+Space in the terminal frame and in D', async ({ browser }) => {
  const out: Record<string, unknown>[] = [];
  for (const platform of ['as is', 'MacIntel', 'Win32'] as const) {
    const context = await browser.newContext({ viewport: { width: 1920, height: 1080 }, ignoreHTTPSErrors: browser.browserType().name() === 'firefox' });
    if (platform !== 'as is') {
      await context.addInitScript((p) => {
        Object.defineProperty(Navigator.prototype, 'platform', { get: () => p, configurable: true });
      }, platform);
    }
    const page: Page = await context.newPage();
    await signIn(page);
    await open(page, RES.termA);
    await tile(page, [RES.termA], 1);
    const f = await termFrame(page, RES.termA);
    const seenPlatform = await f.evaluate(KEY_PROBE);
    await focusTerm(page, RES.termA);
    const results: Record<string, unknown>[] = [];
    for (const key of ['Control+Shift+Space', 'Control+Space', 'Control+Shift+KeyA', 'x']) {
      await f.evaluate(() => ((window as unknown as { __keys: unknown[] }).__keys.length = 0));
      const t = Date.now();
      await page.keyboard.press(key);
      await sleep(500);
      const stdin = (await hostLog('stdin')).filter((l) => l.at >= t && l['terminal'] === RES.termA.id).map((l) => hex(String(l['data'])));
      const events = await f.evaluate(() => (window as unknown as { __keys: unknown[] }).__keys.slice());
      results.push({ key, frameEvents: events, engineGot: stdin });
    }
    // In D's own document: the keys on D (a click on its top bar).
    await page.evaluate(() => {
      (window as unknown as { __dkeys: unknown[] }).__dkeys = [];
      addEventListener('keydown', (e) => (window as unknown as { __dkeys: unknown[] }).__dkeys.push({ key: e.key, code: e.code, ctrl: e.ctrlKey, shift: e.shiftKey }), true);
    });
    await page.mouse.click(960, 20);
    await sleep(200);
    await page.keyboard.press('Control+Shift+Space');
    await sleep(300);
    const dEvents = await page.evaluate(() => (window as unknown as { __dkeys: unknown[] }).__dkeys.slice());
    out.push({ platform, navigatorPlatformInFrame: seenPlatform, inTerminal: results, inD: dEvents });
    await context.close();
  }
  record('M-7 keys', out);
});
