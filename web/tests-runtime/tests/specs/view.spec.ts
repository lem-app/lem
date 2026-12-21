// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The fake CP has no sharing, so lib/viewer.ts routes those answers. The fake
// engine logs every DAT the view frame sends ("view-in"): whatever the page
// does, the frame must send nothing but history requests (tag 6).

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { GRID } from '../lib/screen.ts';
import { HOST_API, RES, hostLog, reconnect, resourceFrame, tab, workspace } from '../lib/rt.ts';
import { Finger, blankAfterPrompt, grid, type Pt } from '../lib/touch.ts';
import { clickText } from '../lib/term-hook.ts';
import { openAsViewer, type Viewer } from '../lib/viewer.ts';

const T = RES.termA;

// Every test also checks that the frame opened a view stream and nothing else.
async function viewerWith(page: Page, { output = true } = {}): Promise<{ f: Frame; v: Viewer }> {
  const t0 = Date.now();
  const v = await openAsViewer(page, { expectOpen: output });
  await expect.poll(() => v.permits(), { message: 'a permit, through the share' }).toBeGreaterThan(0);
  expect(v.strays(), 'a permit other than the first and its relay fallback').toBe(0);
  const syns = async () => (await hostLog('syn')).filter((l) => l.at >= t0 && l.resource === T.id);
  await expect.poll(async () => (await syns()).length, { message: 'no terminal SYN' }).toBeGreaterThan(0);
  const s = await syns();
  expect(s.map((l) => [l.mode, l.copy]), 'the frame opened something other than a view stream, or took copies')
    .toEqual(s.map(() => ['view', false]));
  const f = await resourceFrame(page, T);
  if (output) await expect(f.locator('.lem-test-rows')).toContainText('lem-rt view');
  return { f, v };
}

async function viewer(page: Page, opts: { output?: boolean } = {}): Promise<Frame> {
  return (await viewerWith(page, opts)).f;
}

// Drives the owner's side of the fake engine.
async function owner(q: string): Promise<void> {
  const r = await fetch(`${HOST_API}/view?${q}`);
  expect(r.status, `/view?${q}`).toBe(200);
}

// Everything but history requests (tag 6): must always be empty.
async function sentSince(t0: number): Promise<number[]> {
  // Lets what is in flight land first.
  await new Promise((r) => setTimeout(r, 1000));
  return (await hostLog('view-in')).filter((l) => l.at >= t0 && l.terminal === T.id && l.tag !== 6).map((l) => Number(l.tag));
}

async function box(f: Frame) {
  return f.evaluate(() => {
    const s = document.querySelector('.lem-rows, .xterm:not(:has(.lem-rows)) .xterm-screen')?.getBoundingClientRect();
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

test('a view frame sends no input: keys, paste, clicks, drags, the wheel; and shows no keyboard', async ({ page, browserName }) => {
  test.fixme(true, 'guests are refused until sharing works with browser keys');
  const t0 = Date.now();
  const f = await viewer(page);
  const grid = f.locator(GRID);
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
  // Its value is not checked: xterm puts the selection there on a right click.
  expect(field, "the view's textarea takes text, or brings up a keyboard").toEqual({ readOnly: true, inputmode: 'none' });
  expect(await sentSince(t0), 'the view frame sent input').toEqual([]);
});

test('a view frame sends no answers to a program: device attributes, cursor report, focus and mouse reports', async ({ page }) => {
  test.fixme(true, 'guests are refused until sharing works with browser keys');
  const t0 = Date.now();
  const f = await viewer(page);
  const grid = f.locator(GRID);
  await grid.click();
  await owner('do=probe');
  await expect(f.locator('.lem-test-rows')).toContainText('probe done');
  // The probe turned on mouse tracking and focus reports: each of these would
  // make xterm report, which the owner's terminal takes as input.
  await grid.click();
  await grid.click({ button: 'right' });
  await page.mouse.wheel(0, -200);
  await f.evaluate(() => (document.querySelector('.xterm-helper-textarea') as HTMLElement | null)?.blur());
  await grid.click();
  await page.keyboard.type('x');
  expect(await sentSince(t0), 'the view frame answered the program').toEqual([]);
});

test('a view frame sends no resize: the engine\'s size, whole and centred, follows tag 7', async ({ page }) => {
  test.fixme(true, 'guests are refused until sharing works with browser keys');
  await page.setViewportSize({ width: 1440, height: 900 });
  const t0 = Date.now();
  const f = await viewer(page);
  await expect.poll(() => box(f), { message: 'the view at 100x30' }).toEqual({ rows: 30, inside: true, centred: true, hatched: true });
  await owner('do=size&cols=120&rows=40');
  await expect(f.locator('.lem-test-rows')).toContainText('window 120x40');
  await expect.poll(() => box(f), { message: 'the view at 120x40' }).toEqual({ rows: 40, inside: true, centred: true, hatched: true });
  for (const size of [{ width: 1000, height: 600 }, { width: 390, height: 844 }, { width: 1280, height: 720 }]) {
    await page.setViewportSize(size);
    await expect.poll(() => box(f), { message: `the view at ${size.width}x${size.height}` }).toEqual({ rows: 40, inside: true, centred: true, hatched: true });
  }
  await owner('do=burst');
  await expect(f.locator('.lem-test-rows')).toContainText('window 90x28');
  await expect.poll(() => box(f), { message: 'the view at 90x28' }).toEqual({ rows: 28, inside: true, centred: true, hatched: true });
  expect(await sentSince(t0), 'the view frame sent a resize (or anything else)').toEqual([]);
});

test('a view frame opens a view stream, declines copies, and takes no program copy', async ({ page }) => {
  test.fixme(true, 'guests are refused until sharing works with browser keys');
  await page.addInitScript(() => {
    if (window !== window.top) return;
    const w = window as unknown as { __posts: string[] };
    w.__posts = [];
    addEventListener('message', (e: MessageEvent) => {
      const t: unknown = (e.data as { t?: unknown } | null)?.t;
      if (typeof t === 'string') w.__posts.push(t);
    }, true);
  });
  const f = await viewer(page);
  // A click just before the program's OSC 52 copy: what a terminal of their
  // own would ask about.
  await f.locator(GRID).click();
  await owner('do=probe');
  await expect(f.locator('.lem-test-rows')).toContainText('probe done');
  await page.waitForTimeout(800);
  await expect(page.getByTestId('copy-ask'), "a program's copy reached the viewer's dashboard").toHaveCount(0);
  const posts = await page.evaluate(() => (window as unknown as { __posts: string[] }).__posts);
  expect(posts.filter((t) => t === 'copy_ask' || t === 'copy_supported'), 'the view frame asked for, or offered, program copy').toEqual([]);
});

test('a view keeps its own selection and copy, and the history view', async ({ page }) => {
  test.fixme(true, 'guests are refused until sharing works with browser keys');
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
  // On the alternate screen the wheel opens the history view instead of scrolling.
  await owner('do=alt');
  await expect(f.locator('.lem-test-rows')).toContainText('alt screen');
  const s = await f.locator(GRID).boundingBox();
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

// No member beyond the cid, numbers in 2..1000 and an enum, so no engine text
// can ride along.
function checkShapes(posts: Post[]): { sizes: [number, number][]; ends: string[] } {
  const sizes: [number, number][] = [];
  const ends: string[] = [];
  for (const { data: m } of posts) {
    if (m.t === 'view_size') {
      expect(Object.keys(m).sort(), 'view_size carries more than its members').toEqual(['cid', 'cols', 'rows', 't', 'v']);
      expect(ID16.test(String(m.cid)) && cells(m.cols) && cells(m.rows), `view_size out of its rules: ${JSON.stringify(m)}`).toBe(true);
      sizes.push([m.cols as number, m.rows as number]);
    } else if (m.t === 'stream_end') {
      expect(Object.keys(m).sort(), 'stream_end carries more than its members').toEqual(['cid', 'reason', 't', 'v']);
      expect(ID16.test(String(m.cid)) && (m.reason === 'refused' || m.reason === 'ended'), `stream_end out of its rules: ${JSON.stringify(m)}`).toBe(true);
      ends.push(m.reason as string);
    } else if (m.t === 'keys') {
      expect(Object.keys(m).sort(), 'keys carries more than its members').toEqual(['has', 't', 'v']);
      expect(m.v === 1 && typeof m.has === 'boolean', `keys out of its rules: ${JSON.stringify(m)}`).toBe(true);
    }
  }
  return { sizes, ends };
}

test('view_size and stream_end carry numbers and an enum only, whatever the engine and the pane send', async ({ page }) => {
  test.fixme(true, 'guests are refused until sharing works with browser keys');
  const posts = await watchPosts(page);
  const f = await viewer(page);
  await expect.poll(async () => checkShapes(await posts()).sizes, { message: 'the SYN reply\'s size' }).toEqual([[100, 30]]);
  await owner('do=size&cols=120&rows=40');
  await expect(f.locator('.lem-test-rows')).toContainText('window 120x40');
  await owner('do=badsize');
  await expect(f.locator('.lem-test-rows')).toContainText('bad sizes sent');
  await page.waitForTimeout(300); // past VIEW_SIZE_GAP: nothing waiting is replaced
  expect(checkShapes(await posts()).sizes, 'a tag 7 outside the rules made a view_size').toEqual([[100, 30], [120, 40]]);
  await owner('do=size&cols=90&rows=28');
  await expect(f.locator('.lem-test-rows')).toContainText('window 90x28');
  await expect.poll(async () => checkShapes(await posts()).sizes, { message: 'a tag 7 outside the rules made a view_size' })
    .toEqual([[100, 30], [120, 40], [90, 28]]);
  await owner('do=end');
  await expect(f.locator('.lem-test-rows')).toContainText('[session ended]');
  await expect.poll(async () => checkShapes(await posts()).ends, { message: 'stream_end' }).toEqual(['ended']);
  const all = await posts();
  checkShapes(all);
  const types = [...new Set(all.map((p) => String(p.data.t)))].sort();
  // bell and status are shown in the dashboard's own words; a view never sends a title. pong
  // answers the dashboard's ping and carries nothing.
  expect(types.filter((t) => !['answer', 'bell', 'fp', 'ice', 'keys', 'pong', 'ready', 'state', 'status', 'stream_end', 'view_size'].includes(t)),
    'the view frame posted a message it has no reason to').toEqual([]);
  expect(JSON.stringify(all), "the engine's words reached the dashboard").not.toMatch(/onerror|viewing ended|owned/);
});

test('a refused view says refused, and none of the engine\'s words', async ({ page }) => {
  test.fixme(true, 'guests are refused until sharing works with browser keys');
  const posts = await watchPosts(page);
  await owner('do=refuse-next');
  const f = await viewer(page, { output: false });
  await expect(f.locator('.lem-test-rows')).toContainText('[session ended]');
  await expect.poll(async () => checkShapes(await posts()).ends, { message: 'stream_end' }).toEqual(['refused']);
  const all = await posts();
  expect(checkShapes(all).sizes, 'a refused view has no size').toEqual([]);
  expect(JSON.stringify(all), "the engine's words reached the dashboard").not.toMatch(/onerror|viewing ended|owned/);
});

test('a flood of sizes costs a few resizes, not one each, and the view ends at the last', async ({ page }) => {
  test.fixme(true, 'guests are refused until sharing works with browser keys');
  await page.setViewportSize({ width: 1440, height: 900 });
  const posts = await watchPosts(page);
  const f = await viewer(page);
  await expect.poll(async () => checkShapes(await posts()).sizes.length).toBe(1);
  // 3000 tag 7s alternating 1000 x 1000 and 2 x 2, then 90 x 28.
  const t0 = Date.now();
  await owner('do=storm');
  await expect(f.locator('.lem-test-rows'), 'the view never drew the size after a flood').toContainText('window 90x28', { timeout: 15_000 });
  await expect.poll(() => box(f), { message: 'the view at 90x28' }).toEqual({ rows: 28, inside: true, centred: true, hatched: true });
  const { sizes } = checkShapes(await posts());
  expect(sizes.at(-1), 'the last size wins').toEqual([90, 28]);
  expect(sizes.length, 'each tag 7 of a flood was drawn (and told) on its own').toBeLessThan(40);
  const t1 = Date.now();
  await f.evaluate(() => 1);
  expect(Date.now() - t1, 'the frame is responsive').toBeLessThan(1000);
  expect(Date.now() - t0, 'the flood was drawn in time').toBeLessThan(15_000);
});

test('a size parsed after its stream ended is not applied', async ({ page }) => {
  test.fixme(true, 'guests are refused until sharing works with browser keys');
  const posts = await watchPosts(page);
  const f = await viewer(page);
  await expect.poll(async () => checkShapes(await posts()).sizes).toEqual([[100, 30]]);
  // A backlog, then a tag 7 on the FIN: the size is parsed after the end.
  await owner('do=lag-end');
  await expect(f.locator('.lem-test-rows')).toContainText('[session ended]', { timeout: 20_000 });
  await expect.poll(async () => checkShapes(await posts()).ends).toEqual(['ended']);
  await page.waitForTimeout(500);
  expect(checkShapes(await posts()).sizes, 'a size from an ended stream was applied').toEqual([[100, 30]]);
  expect(await f.evaluate(() => document.querySelectorAll('.lem-test-rows > div').length), "the grid took an ended stream's size").toBe(30);
});

test('a link in a view shows its target and opens only when asked', async ({ page, context }) => {
  test.fixme(true, 'guests are refused until sharing works with browser keys');
  const f = await viewer(page);
  await owner('do=link');
  await expect(f.locator('.lem-test-rows')).toContainText('link shown');
  const link = { hover: () => clickText(f, 'docs.example.com', { clicks: 0 }), click: () => clickText(f, 'docs.example.com', { mod: 'Control' }) };
  await link.hover();
  await expect(f.locator('#terminal'), 'the target on hover').toHaveAttribute('title', 'https://evil.test/landing\nCtrl+click to open');
  const opened = context.waitForEvent('page', { timeout: 1500 }).then(() => true, () => false);
  await link.click();
  expect(await opened, 'a click on a link in a view opened it without asking').toBe(false);
  const ask = f.getByRole('dialog', { name: 'Open link' });
  await expect(ask, 'the question shows the target').toContainText('https://evil.test/landing');
  await ask.getByRole('button', { name: 'Cancel' }).click();
  await expect(ask).toBeHidden();
  // xterm finds the link only as the pointer moves, so move off and back.
  await f.locator(GRID).hover({ position: { x: 2, y: 2 } });
  await link.hover();
  await expect(f.locator('#terminal')).toHaveAttribute('title', 'https://evil.test/landing\nCtrl+click to open');
  await link.click();
  await expect(ask).toBeVisible();
  // Open answers only once the question has been there for half a second.
  await page.waitForTimeout(600);
  const popup = context.waitForEvent('page');
  await ask.getByRole('button', { name: 'Open' }).click();
  const p = await popup;
  await p.waitForLoadState();
  expect(p.url()).toBe('https://evil.test/landing');
  expect(await p.evaluate(() => window.opener)).toBeNull();
});

test('a frame offered control after a view takes its usual font again, not the one the view was fitted in', async ({ page }) => {
  test.fixme(true, 'guests are refused until sharing works with browser keys');
  await page.setViewportSize({ width: 900, height: 700 });
  // The reader's chosen size: a view is fitted at or below it.
  await page.addInitScript(() => {
    try {
      localStorage.setItem('lem.term.font.v1', '20');
    } catch {
      // Storage refused: the test's check below says so.
    }
  });
  const { f, v } = await viewerWith(page);
  await expect.poll(async () => (await grid(f)).font, { message: 'the view fitted below the chosen size' }).toBeLessThan(20);
  // Marked: a reload would start at the chosen size and pass for no reason.
  await f.evaluate(() => { (window as { lemSame?: boolean }).lemSame = true; });
  const t0 = Date.now();
  v.control();
  await reconnect(page, T);
  await expect.poll(async () => (await hostLog('syn')).filter((l) => l.at >= t0 && l.resource === T.id).map((l) => l.mode),
    { message: 'a control stream after the reconnect' }).toContain('control');
  expect(await f.evaluate(() => (window as { lemSame?: boolean }).lemSame), 'the frame was not reloaded').toBe(true);
  await expect.poll(async () => (await grid(f)).font, { message: 'the chosen size after the view' }).toBe(20);
});

// On a touch screen the paste field over the grid is what makes a long press
// offer the system's Paste.
test.describe('a view on a touch screen', () => {
  test.use({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    deviceScaleFactor: 3,
    isMobile: async ({ browserName }, use) => use(browserName !== 'firefox'),
  });

  const layerAt = (f: Frame, p: Pt) =>
    f.evaluate(({ x, y }) => {
      const l = document.querySelector('.lem-paste-layer');
      const s = document.querySelector('.lem-rows, .xterm:not(:has(.lem-rows)) .xterm-screen')?.getBoundingClientRect();
      const r = l?.getBoundingClientRect();
      return {
        shown: l !== null && getComputedStyle(l).display !== 'none',
        under: document.elementFromPoint(x, y)?.classList.contains('lem-paste-layer') ?? false,
        covers: r !== undefined && s !== undefined && r.width > 0 && r.left <= s.left && r.top <= s.top && r.right >= s.right && r.bottom >= s.bottom,
      };
    }, p);

  test('a view has no paste field over the grid: a long press on a blank cell offers no Paste, and a paste sends nothing; control brings the field back', async ({ page, browserName }) => {
    test.fixme(true, 'guests are refused until sharing works with browser keys');
    const t0 = Date.now();
    const { f, v } = await viewerWith(page);
    const at = await blankAfterPrompt(f, 4);
    expect(await layerAt(f, at), "the paste field is over a view's grid").toEqual({ shown: false, under: false, covers: false });

    const finger = await Finger.on(page, f, browserName);
    await finger.press(at);
    const after = await f.evaluate(() => {
      const a = document.activeElement;
      const bar = document.querySelector('.lem-selbar') as HTMLElement | null;
      return { field: a instanceof HTMLTextAreaElement && !a.readOnly, bar: bar !== null && !bar.hidden };
    });
    expect(after, 'a long press in a view focused a field that takes a paste, or opened the bar').toEqual({ field: false, bar: false });

    // The system's Paste, had one been offered.
    if (browserName !== 'firefox') {
      await f.evaluate(() => {
        for (const sel of ['.lem-paste-layer', '.lem-paste']) {
          const dt = new DataTransfer();
          dt.setData('text/plain', 'pasted\r');
          document.querySelector(sel)?.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
        }
      });
    }
    // The system's own insert (AutoFill, Scan Text) is a paste in all but name.
    await f.evaluate(() => {
      for (const sel of ['.lem-paste-layer', '.lem-paste']) {
        for (const data of ['one\x1b[201~two\nrm -rf x', 'y']) {
          document.querySelector(sel)?.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertText', data, bubbles: true, cancelable: true }));
        }
      }
    });
    expect(await sentSince(t0), 'the view frame sent input').toEqual([]);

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

const ENGINE_WORDS = /onerror|viewing ended|owned/;

test("the guest's tab: someone else's terminal, View only and the owner's window size, which follows tag 7 without moving the line", async ({ page }) => {
  test.fixme(true, 'guests are refused until sharing works with browser keys');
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
  await expect(page.getByTestId('copy-ask')).toHaveCount(0);
});

test('the view ended: the dashboard says so in its own words, and reconnects nothing by itself', async ({ page }) => {
  test.fixme(true, 'guests are refused until sharing works with browser keys');
  const { v } = await viewerWith(page);
  const n = v.permits();
  await owner('do=end');
  const end = workspace(page).getByTestId('view-end');
  await expect(end).toHaveAttribute('data-reason', 'ended');
  await expect(end).toHaveText('The view ended.Try again');
  expect(await workspace(page).innerText(), "the engine's words reached the dashboard").not.toMatch(ENGINE_WORDS);
  await page.waitForTimeout(4000);
  expect(v.permits(), "the view's end made a permit request (a reconnect)").toBe(n);
  await expect(end).toBeVisible();
  await end.getByRole('button', { name: 'Try again' }).click();
  await expect(tab(page, T)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  expect(v.permits()).toBe(n + 1);
  await expect(end).toHaveCount(0);
});

test('a refused view: the engine is too old to view, said plainly; nothing is tried again by itself', async ({ page }) => {
  test.fixme(true, 'guests are refused until sharing works with browser keys');
  await owner('do=refuse-next');
  const { v } = await viewerWith(page, { output: false });
  const end = workspace(page).getByTestId('view-end');
  await expect(end).toHaveAttribute('data-reason', 'refused', { timeout: 30_000 });
  await expect(end).toHaveText("This terminal can't be viewed yet.Its machine needs a newer Lem Engine.Try again");
  const n = v.permits();
  expect(await workspace(page).innerText(), "the engine's words reached the dashboard").not.toMatch(ENGINE_WORDS);
  await page.waitForTimeout(4000);
  expect(v.permits(), 'a refused view made a permit request (a reconnect)').toBe(n);
  expect(v.strays()).toBe(0);
});

test('the view ended and Shared with me says the owner stopped sharing: the reason, and no Try again', async ({ page }) => {
  test.fixme(true, 'guests are refused until sharing works with browser keys');
  const { v } = await viewerWith(page);
  const n = v.permits();
  v.share({ state: 'revoked', ended_at: Date.now() });
  await owner('do=end');
  const end = workspace(page).getByTestId('view-end');
  // Shared with me is reread every 10 s, hence the timeout.
  await expect(end).toHaveText('The view ended."Alice Martin" stopped sharing.', { timeout: 15_000 });
  await expect(end.getByRole('button')).toHaveCount(0);
  expect(v.permits()).toBe(n);
});

// The view gate stands before input is cut into frames: input of any size is no frame at all.
// xterm drops input itself in a view; that is undone here, so it is the page's own gate that holds.
test('a view frame sends nothing of a large paste or of large input', async ({ page }) => {
  test.fixme(true, 'guests are refused until sharing works with browser keys');
  const t0 = Date.now();
  const f = await viewer(page);
  await f.evaluate(() => {
    const term = (window as unknown as { __lemT: { term: { options: { disableStdin: boolean }; paste(s: string): void; input(s: string): void } } }).__lemT.term;
    term.options.disableStdin = false;
    term.paste('pasted into a view '.repeat(12_000));
    term.input('typed into a view '.repeat(120_000));
  });
  expect(await sentSince(t0), 'a view frame sent input').toEqual([]);
  expect((await hostLog('dropped')).filter((l) => l.at >= t0), 'a view frame sent a frame the host dropped').toEqual([]);
});
