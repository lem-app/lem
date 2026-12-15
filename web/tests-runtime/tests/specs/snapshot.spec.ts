// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A snapshot stream: the engine keeps the terminal's screen and history and sends them as a
// snapshot (terminal tag 8), then the program's own bytes. The fake host speaks it while
// /snapshot?do=on holds, and is driven by name, so its stdin log holds only what the frame sent.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { HOST_API, RES, activateFrame, hostLog, open, paneHead, reconnect, resourceFrame, signIn } from '../lib/rt.ts';
import { termStats } from '../lib/term-hook.ts';
import { openAsViewer } from '../lib/viewer.ts';

const T = RES.termA;
/** Must match connection.js's STREAM_WINDOW. */
const WINDOW = 1 << 20;

async function host(q: string): Promise<number> {
  const r = await fetch(`${HOST_API}/snapshot?${q}`);
  expect(r.status, `/snapshot?${q}`).toBe(200);
  return ((await r.json()) as { streams: number }).streams;
}

test.beforeEach(async () => {
  await host('do=on');
});
test.afterEach(async () => {
  await host('do=off');
});

const rows = (f: Frame) => f.locator('.lem-test-rows');

interface Buffer {
  type: string;
  viewportY: number;
  baseY: number;
  lines: string[];
  primary: string[];
}

/** Both screens whole, scrollback included: what xterm itself holds. */
function buffer(f: Frame): Promise<Buffer> {
  return f.evaluate(() => {
    interface Buf {
      type: string;
      viewportY: number;
      baseY: number;
      length: number;
      getLine(i: number): { translateToString(trim: boolean): string } | undefined;
    }
    const term = (window as unknown as { __lemT: { term: { buffer: { active: Buf; normal: Buf } } } }).__lemT.term;
    const all = (b: Buf) => {
      const out: string[] = [];
      for (let i = 0; i < b.length; i++) out.push(b.getLine(i)?.translateToString(true) ?? '');
      while (out.length > 0 && out[out.length - 1] === '') out.pop();
      return out;
    };
    const b = term.buffer.active;
    return { type: b.type, viewportY: b.viewportY, baseY: b.baseY, lines: all(b), primary: all(term.buffer.normal) };
  });
}

async function attached(page: Page): Promise<Frame> {
  await signIn(page);
  await open(page, T);
  const f = await resourceFrame(page, T);
  await expect(rows(f)).toContainText('live after the snapshot');
  await activateFrame(page, f);
  await f.locator('.xterm').click();
  return f;
}

const sent = async (kind: 'stdin' | 'scroll' | 'history' | 'view-in', t0: number) =>
  (await hostLog(kind)).filter((l) => l.at >= t0 && l.terminal === T.id);

async function overGrid(page: Page, f: Frame): Promise<void> {
  const s = await f.locator('.xterm-screen').boundingBox();
  if (s === null) throw new Error('no grid');
  await page.mouse.move(s.x + s.width / 2, s.y + s.height / 2);
}

/** The wheel, a notch at a time as a mouse gives it, until the oldest row is at the top. */
async function toStart(page: Page, f: Frame): Promise<void> {
  await overGrid(page, f);
  await expect
    .poll(
      async () => {
        for (let i = 0; i < 40; i++) await page.mouse.wheel(0, -100);
        return (await buffer(f)).viewportY;
      },
      { timeout: 30_000 },
    )
    .toBe(0);
}

const titleOf = (page: Page) => paneHead(page, T).getByTestId('term-title');
const stateOf = (page: Page) => paneHead(page, T).getByTestId('term-state');

test('attach: the snapshot is xterm\'s own scrollback; the wheel scrolls it and typing comes back, with no scroll or history request', async ({ page }) => {
  const t0 = Date.now();
  const f = await attached(page);
  const b = await buffer(f);
  expect(b.type).toBe('normal');
  expect(b.lines[0]).toBe('snap-1 of 600');
  expect(b.lines[599]).toBe('snap-600 of 600');
  expect(b.lines.slice(600)).toEqual(['snap $ live after the snapshot', '$ ']);
  // The title and the program's state came at the head of the snapshot.
  await expect(titleOf(page)).toHaveText('snap title');
  await expect(stateOf(page)).toHaveAttribute('data-state', 'working');

  await toStart(page, f);
  await expect(rows(f).locator('div').first()).toHaveText('snap-1 of 600');
  await expect(f.locator('.lem-history'), 'the tmux history view opened').toBeHidden();
  await expect(f.locator('.lem-live')).toBeHidden();
  expect(await sent('scroll', t0), 'tag 5 was sent').toEqual([]);
  expect(await sent('history', t0), 'tag 6 was sent').toEqual([]);
  expect(await sent('stdin', t0), 'the wheel typed into the shell').toEqual([]);

  await page.keyboard.type('x');
  await expect.poll(async () => (await buffer(f)).viewportY === (await buffer(f)).baseY, { message: 'typing did not come back to the live screen' }).toBe(true);
  await expect.poll(async () => (await sent('stdin', t0)).map((l) => l.data)).toEqual(['x']);
  expect(await sent('scroll', t0), 'typing sent tag 5').toEqual([]);
  const syn = (await hostLog('syn')).filter((l) => l.at >= t0 && l.resource === T.id);
  expect(syn.map((l) => l.mode)).toEqual(['control']);
});

test('find searches the whole scrollback', async ({ page }) => {
  const f = await attached(page);
  await page.keyboard.press('Control+Shift+F');
  await expect(f.locator('.lem-find')).toBeVisible();
  await expect(f.locator('.lem-find-hint'), 'find said it searches only what is on screen').toBeHidden();
  await page.keyboard.type('snap-17 of');
  await expect(f.locator('.lem-find-count')).toHaveText('1 of 1');
  await expect(rows(f)).toContainText('snap-17 of 600');
});

test('a fresh snapshot mid-stream replaces the screen, the scrollback, the title and the program\'s state', async ({ page }) => {
  const f = await attached(page);
  await host(`do=output&text=${encodeURIComponent('before-the-fresh-one \x1b[?1h\x1b]2;half a ti')}`);
  await expect(rows(f)).toContainText('before-the-fresh-one');
  await host('do=fresh&lines=40&title=fresh+title&status=done');
  await expect(rows(f)).toContainText('live after fresh');
  let b = await buffer(f);
  expect(b.lines[0]).toBe('fresh-1 of 40');
  expect(b.lines.slice(39)).toEqual(['fresh-40 of 40', 'fresh $ live after fresh', '$ ']);
  await expect(f.locator('#terminal')).not.toHaveClass(/lem-loading/);
  await expect(titleOf(page)).toHaveText('fresh title');
  await expect(stateOf(page)).toHaveAttribute('data-state', 'done');
  expect(await f.evaluate(() => (window as unknown as { __lemT: { term: { modes: { applicationCursorKeysMode: boolean } } } }).__lemT.term.modes.applicationCursorKeysMode), 'a mode outlived the snapshot').toBe(false);

  // One that sets neither: nothing of the last one's is kept.
  await host('do=fresh&lines=3');
  await expect.poll(async () => (await buffer(f)).lines).toEqual(['fresh-1 of 3', 'fresh-2 of 3', 'fresh-3 of 3', 'fresh $ live after fresh', '$ ']);
  await expect(titleOf(page)).toHaveCount(0);
  await expect(stateOf(page)).toHaveCount(0);

  // The alternate screen on top of the primary one and its scrollback.
  await host('do=fresh&lines=200&alt=1&status=working');
  await expect(rows(f)).toContainText('live after fresh');
  b = await buffer(f);
  expect(b.type).toBe('alternate');
  expect(b.lines.slice(0, 2)).toEqual(['fresh full screen', 'fresh $ live after fresh']);
  expect(b.primary[0]).toBe('fresh-1 of 200');
  expect(b.primary[199]).toBe('fresh-200 of 200');
  await expect(stateOf(page)).toHaveAttribute('data-state', 'working');
});

test('a full reconnect is a new attach: one snapshot drawn, not two, and nothing of the screen before it', async ({ page, browserName }) => {
  test.fixme(browserName === 'firefox', 'Firefox: a second connection in one origin gathers no candidates in this harness (web/tests-runtime/README.md, Skips)');
  const t0 = Date.now();
  const f = await attached(page);
  await host('do=output&text=typed-before-the-reconnect');
  await expect(rows(f)).toContainText('typed-before-the-reconnect');
  await reconnect(page, T);
  await expect.poll(async () => (await hostLog('syn')).filter((l) => l.at >= t0 && l.resource === T.id).length, { timeout: 30_000 }).toBe(2);
  await expect.poll(async () => (await buffer(f)).lines.slice(600), { timeout: 30_000 }).toEqual(['snap $ live after the snapshot', '$ ']);
  const b = await buffer(f);
  expect(b.lines[0]).toBe('snap-1 of 600');
  expect(b.lines[599]).toBe('snap-600 of 600');
  await expect(titleOf(page)).toHaveText('snap title');
  await expect(stateOf(page)).toHaveAttribute('data-state', 'working');
});

test('pieces that are no snapshot are dropped: a chunk with no begin, an abandoned begin, output inside one', async ({ page }) => {
  const f = await attached(page);
  await host('do=broken');
  await expect(rows(f)).toContainText('broken sent');
  const b = await buffer(f);
  expect(b.lines).toEqual(['kept-1', 'kept-2', 'broken sent', '$ ']);
});

test('nothing half-drawn shows: the grid is hidden from a begin to its end, and shown again when the stream ends without one', async ({ page }) => {
  const f = await attached(page);
  await host('do=half');
  await expect(f.locator('#terminal')).toHaveClass(/lem-loading/);
  await expect(f.locator('.xterm-screen')).toBeHidden();
  await host('do=end');
  await expect(f.locator('#terminal')).not.toHaveClass(/lem-loading/);
  await expect(f.locator('.xterm-screen')).toBeVisible();
  await expect(rows(f)).toContainText('[session ended]');
});

test('a snapshot larger than the stream\'s window arrives under its flow control', async ({ page }) => {
  test.slow();
  const f = await attached(page);
  await host('do=fresh&lines=60000');
  await expect(rows(f)).toContainText('live after fresh', { timeout: 60_000 });
  const s = await termStats(f);
  expect(s.written, 'the snapshot was under a window: nothing proven').toBeGreaterThan(WINDOW);
  expect(s.maxPending, `xterm held ${s.maxPending} bytes unparsed: credit was granted as chunks arrived`).toBeLessThanOrEqual(WINDOW);
  const b = await buffer(f);
  expect(b.lines.slice(-3)).toEqual(['fresh-60000 of 60000', 'fresh $ live after fresh', '$ ']);
  // The frame keeps 5,000 rows of scrollback and the screen.
  expect(b.lines.length).toBeLessThanOrEqual(5000 + s.rows);
  expect(b.lines.length).toBeGreaterThan(5000);
});

// The control: the engine answers a program's queries from its own terminal state, so a frame
// that answered too would type each answer into the program again, once per attached frame.
test('no byte goes back for a query in the output: device attributes, reports, modes, settings, colours, version, the clipboard, in live output and in a snapshot', async ({ page }) => {
  const f = await attached(page);
  expect(await f.evaluate(() => document.hasFocus()), 'the frame has the keys, as when it answers').toBe(true);
  const t0 = Date.now();
  await host('do=reports');
  await expect(rows(f)).toContainText('reports all done');
  // The queries all ran, in both places.
  expect((await buffer(f)).lines.join('\n')).toContain('reports done');
  await page.waitForTimeout(1000);
  expect((await sent('stdin', t0)).map((l) => l.data), 'the frame answered a query').toEqual([]);
  // What the user types still goes.
  await page.keyboard.type('ok');
  await expect.poll(async () => (await sent('stdin', t0)).map((l) => l.data).join('')).toBe('ok');
});

test('a program\'s copy (OSC 52) in a snapshot copies nothing and asks nothing; in live output it asks, as on any stream', async ({ page }) => {
  await page.context().addInitScript(() => {
    const w = window as unknown as { __writes: string[] };
    w.__writes = [];
    const clip = navigator.clipboard as Clipboard | undefined;
    if (clip === undefined) return;
    const write = clip.writeText.bind(clip);
    clip.writeText = (t: string) => {
      w.__writes.push(t);
      return write(t);
    };
  });
  const f = await attached(page);
  const ask = page.getByTestId('copy-ask');
  // Right after the user's own input there, the frame focused: when a live copy would ask.
  await f.locator('.xterm').click();
  await host('do=copy');
  await expect(rows(f)).toContainText('snapshot copy sent');
  await page.waitForTimeout(500);
  await expect(ask, 'a copy inside a snapshot asked to be allowed').toHaveCount(0);
  expect(await f.evaluate(() => (window as unknown as { __writes: string[] }).__writes)).toEqual([]);
  await f.locator('.xterm').click();
  await host('do=copy-live');
  await expect(ask).toBeVisible();
  expect(await f.evaluate(() => (window as unknown as { __writes: string[] }).__writes)).toEqual([]);
});

const notice = (f: Frame) => f.locator('.lem-notice');

test('a notice: the engine\'s kinds in the frame\'s own words, outside the grid, a status and no control, gone in 5 seconds', async ({ page }) => {
  const f = await attached(page);
  await expect(notice(f)).toBeHidden();
  await host('do=notice-line');
  await expect(notice(f)).toBeVisible();
  await expect(notice(f)).toHaveText('"Ada Lovelace" joined (can type), "Grace" left, program copy is paused while someone else can type here, 2 more viewing');
  await expect(notice(f)).toHaveAttribute('role', 'status');
  const shape = await notice(f).evaluate((n) => ({
    inGrid: document.getElementById('terminal')?.contains(n) === true,
    children: n.childElementCount,
    controls: n.querySelectorAll('button, a, input, [role=button], [tabindex]').length,
    pointer: getComputedStyle(n).pointerEvents,
    cursor: getComputedStyle(n).cursor,
    border: getComputedStyle(n).borderTopWidth,
  }));
  expect(shape).toEqual({ inGrid: false, children: 0, controls: 0, pointer: 'none', cursor: 'auto', border: '0px' });
  // Nothing of it is in the terminal's own text.
  expect((await buffer(f)).lines.join('\n')).not.toContain('Ada');
  await host(`do=notice&kind=6`);
  await expect(notice(f)).toHaveText('Program copy is paused while someone else can type here');
  await expect(notice(f)).toBeHidden({ timeout: 8000 });
});

// The planted attack: a guest's display name, and bytes that are no notice at all.
test('a notice shows a name as a name: no markup, no second notice, no reordering; what is no notice shows nothing', async ({ page }) => {
  const f = await attached(page);
  await host('do=notice-bad');
  await expect(rows(f)).toContainText('bad notices sent');
  await expect(notice(f), 'bytes that are no notice were shown').toBeHidden();
  expect(await notice(f).evaluate((n) => n.textContent)).toBe('');

  await host('do=notice-hostile');
  await expect(notice(f)).toBeVisible();
  await expect(notice(f)).toHaveText('"img srcx onerrorwindow.top.pwned4 left,…" joined (can type)');
  expect(await notice(f).evaluate((n) => n.childElementCount), 'the name was rendered as markup').toBe(0);
  expect(await f.evaluate(() => document.querySelectorAll('img').length)).toBe(0);
  expect(await page.evaluate(() => (window as unknown as { pwned?: number }).pwned)).toBeUndefined();
});

test('a view on a snapshot stream: the snapshot and its scrollback, and nothing sent, for a wheel or a query', async ({ page }) => {
  const t0 = Date.now();
  await openAsViewer(page);
  const f = await resourceFrame(page, T);
  await expect(rows(f)).toContainText('live after the snapshot');
  const syn = (await hostLog('syn')).filter((l) => l.at >= t0 && l.resource === T.id);
  expect(syn.map((l) => l.mode)).toEqual(['view']);
  expect((await buffer(f)).lines[0]).toBe('snap-1 of 600');
  await toStart(page, f);
  await expect(f.locator('.lem-history')).toBeHidden();
  await host('do=reports');
  await expect(rows(f)).toContainText('reports all done');
  await page.waitForTimeout(1000);
  expect((await sent('view-in', t0)).map((l) => l.tag), 'the view frame sent something').toEqual([]);
});
