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

// A view frame (term.js view mode, ADR-0010 §7.2, §16 items 18 and 19): a
// "Can view" guest's window onto someone else's terminal, opened the way a
// guest opens it: Shared with me, Open. The dashboard says mode "view" on
// the frame's offer for a connection whose permit only views. The fake CP
// has no sharing, so the sharing answers are given here as the control
// plane gives them (asViewer): GET /v1/me says sharing is on, Shared with me
// lists termA as a Can view share, and the guest's permit request (which
// names the share) reaches the fake without it, answered with mode "view".
// The fake engine answers a view SYN as the engine does (fakehost/view.go):
// the window's size (100 x 30), history, no scroll; it logs every DAT the
// frame sends on it ("view-in"), and the owner's side is driven from its
// test API (/view). Whatever the page does, the frame must send nothing but
// history requests (tag 6); the dashboard shows the size and the view's end,
// and asks for nothing because of them.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { HOST_API, RES, SECURE, hostLog, reconnect, resourceFrame, tab, workspace } from '../lib/rt.ts';
import { Finger, blankAfterPrompt, grid, type Pt } from '../lib/touch.ts';
import { clickText } from '../lib/term-hook.ts';
import { openAsViewer, type Viewer } from '../lib/viewer.ts';

const T = RES.termA;

/** Signs in as the viewer, opens termA from Shared with me (lib/viewer.ts),
 * checks that the frame opened a view stream (every test: the frame
 * offered a view opens nothing else), and waits for the view's first
 * output. */
async function viewerWith(page: Page, { output = true } = {}): Promise<{ f: Frame; v: Viewer }> {
  const t0 = Date.now();
  const v = await openAsViewer(page, { expectOpen: output });
  await expect.poll(() => v.permits(), { message: 'one permit, through the share' }).toBe(1);
  const syns = async () => (await hostLog('syn')).filter((l) => l.at >= t0 && l.resource === T.id);
  await expect.poll(async () => (await syns()).length, { message: 'no terminal SYN' }).toBeGreaterThan(0);
  const s = await syns();
  expect(s.map((l) => [l.mode, l.copy]), `${SECURE} the frame opened something other than a view stream, or took copies`)
    .toEqual(s.map(() => ['view', false]));
  const f = await resourceFrame(page, T);
  if (output) await expect(f.locator('.lem-test-rows')).toContainText('lem-rt view');
  return { f, v };
}

async function viewer(page: Page, opts: { output?: boolean } = {}): Promise<Frame> {
  return (await viewerWith(page, opts)).f;
}

/** The owner's side (fakehost/view.go viewAPI). */
async function owner(q: string): Promise<void> {
  const r = await fetch(`${HOST_API}/view?${q}`);
  expect(r.status, `/view?${q}`).toBe(200);
}

/** The tags of every DAT the frame sent on termA's view stream since t0
 * other than history requests: none, ever. */
async function sentSince(t0: number): Promise<number[]> {
  // What is in flight lands first.
  await new Promise((r) => setTimeout(r, 1000));
  return (await hostLog('view-in')).filter((l) => l.at >= t0 && l.terminal === T.id && l.tag !== 6).map((l) => Number(l.tag));
}

/** The grid and the pane: the drawn screen's box, the pane's, and the rows. */
async function box(f: Frame) {
  return f.evaluate(() => {
    const s = document.querySelector('.xterm-screen')?.getBoundingClientRect();
    const p = document.getElementById('terminal')?.getBoundingClientRect();
    return {
      rows: document.querySelectorAll('.lem-test-rows > div').length,
      inside: s !== undefined && p !== undefined && s.width > 0 && s.left >= p.left - 0.5 && s.right <= p.right + 0.5 &&
        s.top >= p.top - 0.5 && s.bottom <= p.bottom + 0.5,
      centred: s !== undefined && p !== undefined && Math.abs((s.left - p.left) - (p.right - s.right)) <= 2 &&
        Math.abs((s.top - p.top) - (p.bottom - s.bottom)) <= 2,
      hatched: getComputedStyle(document.getElementById('terminal') as Element).backgroundImage.includes('gradient'),
    };
  });
}

test('[secure] a view frame sends no input: keys, paste, clicks, drags, the wheel; and shows no keyboard', async ({ page, browserName }) => {
  const t0 = Date.now();
  const f = await viewer(page);
  const grid = f.locator('.xterm-screen');
  await grid.click();
  await page.keyboard.type('echo typed\r');
  for (const k of ['Enter', 'ArrowUp', 'Tab', 'Escape', 'Backspace', 'Control+C', 'Control+D', 'Control+V', 'Shift+Insert', 'F1', 'Alt+B']) {
    await page.keyboard.press(k);
  }
  if (browserName !== 'firefox') {
    await f.evaluate(() => {
      const dt = new DataTransfer();
      dt.setData('text/plain', 'pasted\r');
      document.querySelector('.xterm-helper-textarea')?.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    });
  }
  const b = await grid.boundingBox();
  if (b === null) throw new Error('no grid');
  await page.mouse.move(b.x + 20, b.y + 20);
  await page.mouse.down();
  await page.mouse.move(b.x + 200, b.y + 60, { steps: 5 });
  await page.mouse.up();
  await page.mouse.wheel(0, -300);
  await page.mouse.wheel(0, 300);
  await grid.click({ button: 'right' });
  await grid.click({ button: 'middle' });
  const field = await f.evaluate(() => {
    const t = document.querySelector('.xterm-helper-textarea') as HTMLTextAreaElement | null;
    return { readOnly: t?.readOnly, inputmode: t?.getAttribute('inputmode') };
  });
  // (Its value is not checked: xterm puts the selection there on a right
  // click, for the browser's own Copy.)
  expect(field, `${SECURE} the view's textarea takes text, or brings up a keyboard`).toEqual({ readOnly: true, inputmode: 'none' });
  expect(await sentSince(t0), `${SECURE} the view frame sent input`).toEqual([]);
});

test('[secure] a view frame sends no answers to a program: device attributes, cursor report, focus and mouse reports', async ({ page }) => {
  const t0 = Date.now();
  const f = await viewer(page);
  const grid = f.locator('.xterm-screen');
  await grid.click();
  await owner('do=probe');
  await expect(f.locator('.lem-test-rows')).toContainText('probe done');
  // Mouse tracking (SGR) and focus reports are on now: each of these is a
  // report an xterm makes, and the owner's terminal would take it as input.
  await grid.click();
  await grid.click({ button: 'right' });
  await page.mouse.wheel(0, -200);
  // Focus out and back in: xterm's focus reports.
  await f.evaluate(() => (document.querySelector('.xterm-helper-textarea') as HTMLElement | null)?.blur());
  await grid.click();
  await page.keyboard.type('x');
  expect(await sentSince(t0), `${SECURE} the view frame answered the program`).toEqual([]);
});

test('[secure] a view frame sends no resize: the engine\'s size, whole and centred, follows tag 7', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const t0 = Date.now();
  const f = await viewer(page);
  await expect.poll(() => box(f), { message: 'the view at 100x30' }).toEqual({ rows: 30, inside: true, centred: true, hatched: true });
  await owner('do=size&cols=120&rows=40');
  await expect(f.locator('.lem-test-rows')).toContainText('window 120x40');
  await expect.poll(() => box(f), { message: 'the view at 120x40' }).toEqual({ rows: 40, inside: true, centred: true, hatched: true });
  // The pane shrinks, to a phone's: the window is drawn smaller, never cut.
  for (const size of [{ width: 1000, height: 600 }, { width: 390, height: 844 }, { width: 1280, height: 720 }]) {
    await page.setViewportSize(size);
    await expect.poll(() => box(f), { message: `the view at ${size.width}x${size.height}` }).toEqual({ rows: 40, inside: true, centred: true, hatched: true });
  }
  // A burst of sizes: the last is what is shown.
  await owner('do=burst');
  await expect(f.locator('.lem-test-rows')).toContainText('window 90x28');
  await expect.poll(() => box(f), { message: 'the view at 90x28' }).toEqual({ rows: 28, inside: true, centred: true, hatched: true });
  expect(await sentSince(t0), `${SECURE} the view frame sent a resize (or anything else)`).toEqual([]);
});

test('[secure] a view frame opens a view stream, declines copies, and takes no program copy', async ({ page }) => {
  await page.addInitScript(() => {
    if (window !== window.top) return;
    const w = window as unknown as { __posts: string[] };
    w.__posts = [];
    addEventListener('message', (e: MessageEvent) => {
      const t: unknown = (e.data as { t?: unknown } | null)?.t;
      if (typeof t === 'string') w.__posts.push(t);
    }, true);
  });
  // viewer() checks the SYN: a view stream, copies declined.
  const f = await viewer(page);
  // The user's own click, then a program copy (OSC 52) moments after it:
  // what a terminal of their own would ask about.
  await f.locator('.xterm-screen').click();
  await owner('do=probe');
  await expect(f.locator('.lem-test-rows')).toContainText('probe done');
  await page.waitForTimeout(800);
  await expect(page.getByTestId('copy-ask'), `${SECURE} a program's copy reached the viewer's dashboard`).toHaveCount(0);
  const posts = await page.evaluate(() => (window as unknown as { __posts: string[] }).__posts);
  expect(posts.filter((t) => t === 'copy_ask' || t === 'copy_supported'), `${SECURE} the view frame asked for, or offered, program copy`).toEqual([]);
});

test('a view keeps its own selection and copy, and the history view', async ({ page }) => {
  await page.context().addInitScript(() => {
    const w = window as unknown as { __copies: string[] };
    w.__copies = [];
    const set = DataTransfer.prototype.setData;
    DataTransfer.prototype.setData = function (this: DataTransfer, type: string, data: string) {
      w.__copies.push(data);
      set.call(this, type, data);
    };
  });
  const t0 = Date.now();
  const f = await viewer(page);
  await clickText(f, 'lem-rt', { clicks: 2 });
  await page.keyboard.press('Control+C');
  const copied = await f.evaluate(() => (window as unknown as { __copies: string[] }).__copies);
  expect(copied).toHaveLength(1);
  expect(await f.locator('.lem-test-rows').innerText()).toContain(copied[0]);
  // tmux's screen (the alternate one), the pane's history behind it: the
  // wheel opens the history view, which reads it (tag 6) and sends nothing
  // else.
  await owner('do=alt');
  await expect(f.locator('.lem-test-rows')).toContainText('alt screen');
  const s = await f.locator('.xterm-screen').boundingBox();
  if (s === null) throw new Error('no grid');
  await page.mouse.move(s.x + s.width / 2, s.y + s.height / 2);
  await page.mouse.wheel(0, -120);
  await expect(f.locator('.lem-history')).toBeVisible();
  await expect(f.locator('.lem-history .lem-hl', { hasText: /^history-1500$/ })).toBeVisible();
  const opens = (await hostLog('history')).filter((l) => l.at >= t0 && l.terminal === T.id && l.op === 1);
  expect(opens.length).toBe(1);
  expect(await sentSince(t0)).toEqual([]);
});

interface Post {
  origin: string;
  data: Record<string, unknown>;
}

/** Records every message D's page is posted from a frame, whole. */
async function watchPosts(page: Page): Promise<() => Promise<Post[]>> {
  await page.addInitScript(() => {
    if (window !== window.top) return;
    const w = window as unknown as { __all: Post[] };
    w.__all = [];
    addEventListener('message', (e: MessageEvent) => {
      if (e.origin === location.origin) return;
      w.__all.push({ origin: e.origin, data: JSON.parse(JSON.stringify(e.data)) as Record<string, unknown> });
    }, true);
  });
  return () => page.evaluate(() => (window as unknown as { __all: Post[] }).__all);
}

const ID16 = /^[A-Za-z0-9_-]{22}$/;
const cells = (n: unknown) => Number.isInteger(n) && (n as number) >= 2 && (n as number) <= 1000;

/** Every view_size and stream_end is exactly its members: the frame's cid,
 * numbers in 2..1000, or an enum. */
function checkShapes(posts: Post[]): { sizes: [number, number][]; ends: string[] } {
  const sizes: [number, number][] = [];
  const ends: string[] = [];
  for (const { data: m } of posts) {
    if (m.t === 'view_size') {
      expect(Object.keys(m).sort(), `${SECURE} view_size carries more than its members`).toEqual(['cid', 'cols', 'rows', 't', 'v']);
      expect(ID16.test(String(m.cid)) && cells(m.cols) && cells(m.rows), `${SECURE} view_size out of its rules: ${JSON.stringify(m)}`).toBe(true);
      sizes.push([m.cols as number, m.rows as number]);
    } else if (m.t === 'stream_end') {
      expect(Object.keys(m).sort(), `${SECURE} stream_end carries more than its members`).toEqual(['cid', 'reason', 't', 'v']);
      expect(ID16.test(String(m.cid)) && (m.reason === 'refused' || m.reason === 'ended'), `${SECURE} stream_end out of its rules: ${JSON.stringify(m)}`).toBe(true);
      ends.push(m.reason as string);
    } else if (m.t === 'keys') {
      // Whether the frame's window has the keys: a boolean, nothing of the
      // engine's, the pane's or the user's.
      expect(Object.keys(m).sort(), `${SECURE} keys carries more than its members`).toEqual(['has', 't', 'v']);
      expect(m.v === 1 && typeof m.has === 'boolean', `${SECURE} keys out of its rules: ${JSON.stringify(m)}`).toBe(true);
    }
  }
  return { sizes, ends };
}

test('[secure] view_size and stream_end carry numbers and an enum only, whatever the engine and the pane send', async ({ page }) => {
  const posts = await watchPosts(page);
  const f = await viewer(page);
  await expect.poll(async () => checkShapes(await posts()).sizes, { message: 'the SYN reply\'s size' }).toEqual([[100, 30]]);
  await owner('do=size&cols=120&rows=40');
  await expect(f.locator('.lem-test-rows')).toContainText('window 120x40');
  // Tag 7s outside the rules: no view_size, and the grid stays.
  await owner('do=badsize');
  await expect(f.locator('.lem-test-rows')).toContainText('bad sizes sent');
  await page.waitForTimeout(300); // past VIEW_SIZE_GAP: nothing waiting is replaced
  expect(checkShapes(await posts()).sizes, `${SECURE} a tag 7 outside the rules made a view_size`).toEqual([[100, 30], [120, 40]]);
  await owner('do=size&cols=90&rows=28');
  await expect(f.locator('.lem-test-rows')).toContainText('window 90x28');
  await expect.poll(async () => checkShapes(await posts()).sizes, { message: `${SECURE} a tag 7 outside the rules made a view_size` })
    .toEqual([[100, 30], [120, 40], [90, 28]]);
  // The engine's words, then the end: stream_end says ended, and nothing more.
  // (A view's status and bell are its program's, for the guest's tab: the
  // dashboard's own words only. Never a title: status.spec.ts.)
  await owner('do=end');
  await expect(f.locator('.lem-test-rows')).toContainText('[session ended]');
  await expect.poll(async () => checkShapes(await posts()).ends, { message: 'stream_end' }).toEqual(['ended']);
  const all = await posts();
  checkShapes(all);
  const types = [...new Set(all.map((p) => String(p.data.t)))].sort();
  // keys (ADR-0015 §6.6): the frame's window took or lost the keys, a
  // boolean (checkShapes). The dashboard takes them back from a view that
  // ended (§6.3 rule 3), so this one says has: false after stream_end.
  // bell and status (terminal-status.md) are the dashboard's own words; a
  // view never sends a title.
  expect(types.filter((t) => !['answer', 'bell', 'fp', 'ice', 'keys', 'ready', 'state', 'status', 'stream_end', 'view_size'].includes(t)),
    `${SECURE} the view frame posted a message it has no reason to`).toEqual([]);
  expect(JSON.stringify(all), `${SECURE} the engine's words reached the dashboard`).not.toMatch(/onerror|viewing ended|owned/);
});

test('[secure] a refused view says refused, and none of the engine\'s words', async ({ page }) => {
  const posts = await watchPosts(page);
  await owner('do=refuse-next');
  const f = await viewer(page, { output: false });
  await expect(f.locator('.lem-test-rows')).toContainText('[session ended]');
  await expect.poll(async () => checkShapes(await posts()).ends, { message: 'stream_end' }).toEqual(['refused']);
  const all = await posts();
  expect(checkShapes(all).sizes, 'a refused view has no size').toEqual([]);
  expect(JSON.stringify(all), `${SECURE} the engine's words reached the dashboard`).not.toMatch(/onerror|viewing ended|owned/);
});

test('[secure] a flood of sizes costs a few resizes, not one each, and the view ends at the last', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const posts = await watchPosts(page);
  const f = await viewer(page);
  await expect.poll(async () => checkShapes(await posts()).sizes.length).toBe(1);
  // 3000 tag 7s, 1000 x 1000 and 2 x 2 in turn, then 90 x 28.
  const t0 = Date.now();
  await owner('do=storm');
  await expect(f.locator('.lem-test-rows'), `${SECURE} the view never drew the size after a flood`).toContainText('window 90x28', { timeout: 15_000 });
  await expect.poll(() => box(f), { message: 'the view at 90x28' }).toEqual({ rows: 28, inside: true, centred: true, hatched: true });
  const { sizes } = checkShapes(await posts());
  expect(sizes.at(-1), 'the last size wins').toEqual([90, 28]);
  expect(sizes.length, `${SECURE} each tag 7 of a flood was drawn (and told) on its own`).toBeLessThan(40);
  // The tab still answers at once.
  const t1 = Date.now();
  await f.evaluate(() => 1);
  expect(Date.now() - t1, 'the frame is responsive').toBeLessThan(1000);
  expect(Date.now() - t0, 'the flood was drawn in time').toBeLessThan(15_000);
});

test('[secure] a size parsed after its stream ended is not applied', async ({ page }) => {
  const posts = await watchPosts(page);
  const f = await viewer(page);
  await expect.poll(async () => checkShapes(await posts()).sizes).toEqual([[100, 30]]);
  // A backlog, then a tag 7, then FIN: the size is reached after the end.
  await owner('do=lag-end');
  await expect(f.locator('.lem-test-rows')).toContainText('[session ended]', { timeout: 20_000 });
  await expect.poll(async () => checkShapes(await posts()).ends).toEqual(['ended']);
  await page.waitForTimeout(500);
  expect(checkShapes(await posts()).sizes, `${SECURE} a size from an ended stream was applied`).toEqual([[100, 30]]);
  expect(await f.evaluate(() => document.querySelectorAll('.lem-test-rows > div').length), `${SECURE} the grid took an ended stream's size`).toBe(30);
});

test('[secure] a link in a view shows its target and opens only when asked', async ({ page, context }) => {
  const f = await viewer(page);
  await owner('do=link');
  await expect(f.locator('.lem-test-rows')).toContainText('link shown');
  const link = { hover: () => clickText(f, 'docs.example.com', { clicks: 0 }), click: () => clickText(f, 'docs.example.com', { mod: 'Control' }) };
  await link.hover();
  await expect(f.locator('#terminal'), 'the target on hover').toHaveAttribute('title', 'https://evil.test/landing\nCtrl+click to open');
  const opened = context.waitForEvent('page', { timeout: 1500 }).then(() => true, () => false);
  await link.click();
  expect(await opened, `${SECURE} a click on a link in a view opened it without asking`).toBe(false);
  const ask = f.getByRole('dialog', { name: 'Open link' });
  await expect(ask, 'the question shows the target').toContainText('https://evil.test/landing');
  await ask.getByRole('button', { name: 'Cancel' }).click();
  await expect(ask).toBeHidden();
  // xterm finds the link under the pointer as it moves: over it again first.
  await f.locator('.xterm-screen').hover({ position: { x: 2, y: 2 } });
  await link.hover();
  await expect(f.locator('#terminal')).toHaveAttribute('title', 'https://evil.test/landing\nCtrl+click to open');
  await link.click();
  await expect(ask).toBeVisible();
  const popup = context.waitForEvent('page');
  await ask.getByRole('button', { name: 'Open' }).click();
  const p = await popup;
  await p.waitForLoadState();
  expect(p.url()).toBe('https://evil.test/landing');
  expect(await p.evaluate(() => window.opener), SECURE).toBeNull();
});

test('a frame offered control after a view takes its usual font again, not the one the view was fitted in', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 700 });
  // The reader's own size (a pinch's, kept): a view is fitted at or below
  // it; control is drawn at it.
  await page.addInitScript(() => {
    try {
      localStorage.setItem('lem.term.font.v1', '20');
    } catch {
      // Storage refused: the test's check below says so.
    }
  });
  const { f, v } = await viewerWith(page);
  await expect.poll(async () => (await grid(f)).font, { message: 'the view fitted below the chosen size' }).toBeLessThan(20);
  // The same frame (not a reload, which would start at the chosen size).
  await f.evaluate(() => { (window as { lemSame?: boolean }).lemSame = true; });
  const t0 = Date.now();
  // The next permit controls (as a Can type share's): D's offer says no mode.
  v.control();
  await reconnect(page, T);
  await expect.poll(async () => (await hostLog('syn')).filter((l) => l.at >= t0 && l.resource === T.id).map((l) => l.mode),
    { message: 'a control stream after the reconnect' }).toContain('control');
  expect(await f.evaluate(() => (window as { lemSame?: boolean }).lemSame), 'the frame was not reloaded').toBe(true);
  await expect.poll(async () => (await grid(f)).font, { message: 'the chosen size after the view' }).toBe(20);
});

// A view on a phone (term.js "Touch paste"): the paste field that lies over
// the grid on a touch screen is not there in a view, so a long press opens
// no system menu with a Paste; it comes back with control.
test.describe('a view on a touch screen', () => {
  test.use({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    deviceScaleFactor: 3,
    isMobile: async ({ browserName }, use) => use(browserName !== 'firefox'),
  });

  /** The paste field: shown, under p (frame coordinates), and over the whole grid. */
  const layerAt = (f: Frame, p: Pt) =>
    f.evaluate(({ x, y }) => {
      const l = document.querySelector('.lem-paste-layer');
      const s = document.querySelector('.xterm-screen')?.getBoundingClientRect();
      const r = l?.getBoundingClientRect();
      return {
        shown: l !== null && getComputedStyle(l).display !== 'none',
        under: document.elementFromPoint(x, y)?.classList.contains('lem-paste-layer') ?? false,
        covers: r !== undefined && s !== undefined && r.width > 0 && r.left <= s.left && r.top <= s.top && r.right >= s.right && r.bottom >= s.bottom,
      };
    }, p);

  test('[secure] a view has no paste field over the grid: a long press on a blank cell offers no Paste, and a paste sends nothing; control brings the field back', async ({ page, browserName }) => {
    const t0 = Date.now();
    const { f, v } = await viewerWith(page);
    const at = await blankAfterPrompt(f, 4);
    expect(await layerAt(f, at), `${SECURE} the paste field is over a view's grid`).toEqual({ shown: false, under: false, covers: false });

    const finger = await Finger.on(page, f, browserName);
    await finger.press(at);
    const after = await f.evaluate(() => {
      const a = document.activeElement;
      const bar = document.querySelector('.lem-selbar') as HTMLElement | null;
      return { field: a instanceof HTMLTextAreaElement && !a.readOnly, bar: bar !== null && !bar.hidden };
    });
    expect(after, `${SECURE} a long press in a view focused a field that takes a paste, or opened the bar`).toEqual({ field: false, bar: false });

    // The system's Paste, had one been offered: at the field, and at the bar's.
    if (browserName !== 'firefox') {
      await f.evaluate(() => {
        for (const sel of ['.lem-paste-layer', '.lem-paste']) {
          const dt = new DataTransfer();
          dt.setData('text/plain', 'pasted\r');
          document.querySelector(sel)?.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
        }
      });
    }
    // And the system's own insert (AutoFill, Scan Text): a paste in all but
    // name, and a key's character.
    await f.evaluate(() => {
      for (const sel of ['.lem-paste-layer', '.lem-paste']) {
        for (const data of ['one\x1b[201~two\nrm -rf x', 'y']) {
          document.querySelector(sel)?.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertText', data, bubbles: true, cancelable: true }));
        }
      }
    });
    expect(await sentSince(t0), `${SECURE} the view frame sent input`).toEqual([]);

    // Control on the same frame (not a reload): the field is back, over the
    // whole grid, now drawn at its own size and unscaled again.
    await f.evaluate(() => { (window as { lemSame?: boolean }).lemSame = true; });
    const t1 = Date.now();
    v.control();
    await reconnect(page, T);
    await expect.poll(async () => (await hostLog('syn')).filter((l) => l.at >= t1 && l.resource === T.id).map((l) => l.mode),
      { message: 'a control stream after the reconnect' }).toContain('control');
    expect(await f.evaluate(() => (window as { lemSame?: boolean }).lemSame), 'the frame was not reloaded').toBe(true);
    await expect(f.locator('.lem-test-rows')).toContainText('$ ');
    await expect.poll(async () => layerAt(f, await blankAfterPrompt(f)), { message: 'the paste field did not come back with control' })
      .toEqual({ shown: true, under: true, covers: true });
    expect(await f.evaluate(() => getComputedStyle(document.querySelector('.xterm') as Element).transform), 'the view\'s scale stayed').toBe('none');
  });
});

// ---- the dashboard's side: view_size and stream_end, display only ----------

const ENGINE_WORDS = /onerror|viewing ended|owned/;

test("the guest's tab: someone else's terminal, View only and the owner's window size, which follows tag 7 without moving the line", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await viewer(page);
  const ws = workspace(page);
  await expect(ws.getByTestId('guest-marker')).toHaveText('Shared with you');
  await expect(ws.getByTestId('view-only')).toHaveText('View only');
  const size = ws.getByTestId('view-size');
  await expect(size).toHaveText(/100×30$/);
  const before = await size.boundingBox();
  await owner('do=size&cols=120&rows=40');
  await expect(size).toHaveText(/120×40$/);
  await owner('do=size&cols=9&rows=7');
  await expect(size).toHaveText(/9×7$/);
  const after = await size.boundingBox();
  expect([after?.x, after?.y, after?.width], 'the size line kept its place and width').toEqual([before?.x, before?.y, before?.width]);
  // Nothing for a viewer to answer: no program-copy question in its pane.
  await expect(page.getByTestId('copy-ask')).toHaveCount(0);
});

test('[secure] the view ended: the dashboard says so in its own words, and reconnects nothing by itself', async ({ page }) => {
  const { v } = await viewerWith(page);
  await owner('do=end');
  const end = workspace(page).getByTestId('view-end');
  await expect(end).toHaveAttribute('data-reason', 'ended');
  await expect(end).toHaveText('The view ended.Try again');
  expect(await workspace(page).innerText(), `${SECURE} the engine's words reached the dashboard`).not.toMatch(ENGINE_WORDS);
  await page.waitForTimeout(4000);
  expect(v.permits(), `${SECURE} the view's end made a permit request (a reconnect)`).toBe(1);
  await expect(end).toBeVisible();
  // Try again is the user's: one permit, a view again.
  await end.getByRole('button', { name: 'Try again' }).click();
  await expect(tab(page, T)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  expect(v.permits()).toBe(2);
  await expect(end).toHaveCount(0);
});

test('[secure] a refused view: the engine is too old to view, said plainly; nothing is tried again by itself', async ({ page }) => {
  await owner('do=refuse-next');
  const { v } = await viewerWith(page, { output: false });
  const end = workspace(page).getByTestId('view-end');
  await expect(end).toHaveAttribute('data-reason', 'refused', { timeout: 30_000 });
  await expect(end).toHaveText("This terminal can't be viewed yet.Its machine needs a newer Lem Engine.Try again");
  expect(await workspace(page).innerText(), `${SECURE} the engine's words reached the dashboard`).not.toMatch(ENGINE_WORDS);
  await page.waitForTimeout(4000);
  expect(v.permits(), `${SECURE} a refused view made a permit request (a reconnect)`).toBe(1);
});

test('the view ended and Shared with me says the owner stopped sharing: the reason, and no Try again', async ({ page }) => {
  const { v } = await viewerWith(page);
  v.share({ state: 'revoked', ended_at: Date.now() });
  await owner('do=end');
  const end = workspace(page).getByTestId('view-end');
  // The shell reads Shared with me every 10 s.
  await expect(end).toHaveText('The view ended."Alice Martin" stopped sharing.', { timeout: 15_000 });
  await expect(end.getByRole('button')).toHaveCount(0);
  expect(v.permits()).toBe(1);
});
