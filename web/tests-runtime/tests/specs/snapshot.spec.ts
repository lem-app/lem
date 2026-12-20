// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A snapshot stream: the engine keeps the terminal's screen and history and sends them as a
// snapshot (terminal tag 8), then the program's own bytes. The fake host speaks it while
// /snapshot?do=on holds, and is driven by name, so its stdin log holds only what the frame sent.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { ROWS_ON } from '../lib/screen.ts';
import { HOST_API, RES, activateFrame, hostLog, open, paneHead, reconnect, resourceFrame, signIn } from '../lib/rt.ts';
import { stall, termStats } from '../lib/term-hook.ts';
import { openAsViewer } from '../lib/viewer.ts';

const T = RES.termA;
/** Must match connection.js's STREAM_WINDOW. */
const WINDOW = 1 << 20;
/** Must match term.js's RESYNC.gatherMax: a resync gathered up to this before it is drawn as it comes. */
const GATHER = 8 << 20;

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

/** One DAT's payload: tag and op as numbers, text as its bytes. */
const dat = (...parts: (number | string)[]) =>
  Buffer.concat(parts.map((p) => (typeof p === 'number' ? Buffer.from([p]) : Buffer.from(p, 'utf8')))).toString('base64');
const BEGIN = dat(8, 1);
const END = dat(8, 3);
const chunk = (text: string) => dat(8, 2, text);
const out = (text: string) => dat(1, text);
/** Whole DATs, in order, on every open snapshot stream. */
const dats = (...all: string[]) => host(`do=dat&${all.map((b) => `b64=${encodeURIComponent(b)}`).join('&')}`);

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
  // Not the live line alone: the screen before this one ends with the same.
  await expect.poll(async () => (await buffer(f)).lines.slice(0, 2)).toEqual(['fresh full screen', 'fresh $ live after fresh']);
  b = await buffer(f);
  expect(b.type).toBe('alternate');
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

test('nothing half-drawn shows: a fresh snapshot over a drawn screen leaves it as it is until the snapshot ends, and when the stream ends without one', async ({ page }) => {
  const f = await attached(page);
  await host('do=half');
  // Gathered, not drawn: the screen it would replace stays, and the grid is never hidden.
  await expect.poll(() => termStats(f).then((s) => s.written)).toBeGreaterThan(0);
  await expect(f.locator('#terminal')).not.toHaveClass(/lem-loading/);
  await expect(f.locator('.xterm-screen')).toHaveCSS('opacity', '1');
  await expect(rows(f)).toContainText('live after the snapshot');
  await expect(rows(f)).not.toContainText('half a snapshot');
  expect(await f.evaluate(() => document.activeElement?.className)).toContain('xterm-helper-textarea');
  await host('do=end');
  await expect(rows(f)).toContainText('[session ended]');
  await expect(rows(f)).not.toContainText('half a snapshot');
  await expect(f.locator('#terminal')).not.toHaveClass(/lem-loading/);
});

/** xterm's own state of synchronized output (DECSET 2026). */
const syncOn = (f: Frame) =>
  f.evaluate(() => (window as unknown as { __lemT: { term: { modes: { synchronizedOutputMode: boolean } } } }).__lemT.term.modes.synchronizedOutputMode);

test('a fresh snapshot over a drawn screen is drawn whole, at once, inside synchronized output that it ends', async ({ page }) => {
  const f = await attached(page);
  await dats(BEGIN, chunk('\x1b[2mgathered-1\x1b[0m\r\n'), chunk('gathered-2\r\n'));
  await host('do=output&text=not-yet');
  await expect(rows(f)).toContainText('live after the snapshot');
  await expect(rows(f)).not.toContainText('gathered-1');
  await expect(f.locator('#terminal')).not.toHaveClass(/lem-loading/);
  await dats(END, out('after the gathered one\r\n$ '));
  await expect(rows(f)).toContainText('after the gathered one');
  const b = await buffer(f);
  expect(b.lines).toEqual(['gathered-1', 'gathered-2', 'after the gathered one', '$ ']);
  expect(await syncOn(f), 'the frame left synchronized output on').toBe(false);
});

test('a program in the middle of a synchronized update when it is skipped ahead: the frame honours its 2026 no more than in live output', async ({ page }) => {
  const f = await attached(page);
  await dats(BEGIN, chunk('mid-update\r\n\x1b[?25;2026h'), END, out('still inside\r\n\x1b[?2026h'));
  await expect.poll(async () => (await buffer(f)).lines, { intervals: [20] }).toEqual(['mid-update', 'still inside']);
  expect(await syncOn(f), 'a program\'s synchronized output was honoured').toBe(false);
  await dats(out('\x1b[?2026ldone updating\r\n$ '));
  await expect(rows(f)).toContainText('done updating');
  expect(await syncOn(f)).toBe(false);
});

test('scrolled up, a fresh snapshot waits with what follows it until the bottom; output that is none goes on, and the stream is never stalled', async ({ page }) => {
  test.slow();
  const f = await attached(page);
  await toStart(page, f);
  // Ordinary output below the person reading: it comes, and their place stays.
  await host('do=output&text=below-while-reading');
  await expect.poll(async () => (await buffer(f)).lines.includes('$ below-while-reading')).toBe(true);
  expect((await buffer(f)).viewportY).toBe(0);
  // A snapshot, and then one larger than the window: both wait, the second in place of the first.
  // The host sends under the stream's credit, so this returns only if credit kept coming.
  await host('do=fresh&lines=40');
  await host('do=fresh&lines=30000');
  let b = await buffer(f);
  expect(b.viewportY, 'the place of the person reading moved').toBe(0);
  expect(b.lines[0]).toBe('snap-1 of 600');
  expect(b.lines).not.toContain('fresh $ live after fresh');
  await f.evaluate(() => (window as unknown as { __lemT: { term: { scrollToBottom(): void } } }).__lemT.term.scrollToBottom());
  await expect.poll(async () => (await buffer(f)).lines.slice(-3), { timeout: 30_000 }).toEqual(['fresh-30000 of 30000', 'fresh $ live after fresh', '$ ']);
  b = await buffer(f);
  expect(b.lines).not.toContain('fresh-40 of 40');
  await expect(rows(f)).not.toContainText('[session ended]');
});

test('scrolled up while a fresh snapshot is gathered: it waits for the bottom as one that came while scrolled up', async ({ page }) => {
  const f = await attached(page);
  await dats(BEGIN, chunk('gathered-1\r\n'), chunk('gathered-2\r\n'));
  await page.waitForTimeout(300);
  expect((await buffer(f)).lines).not.toContain('gathered-1');
  await toStart(page, f);
  await dats(END, out('after the gathered one\r\n$ '));
  await host('do=output&text=marker');
  // What comes after the snapshot waits with it: the marker is held too.
  await page.waitForTimeout(500);
  const b = await buffer(f);
  expect(b.viewportY, 'the place of the person reading moved').toBe(0);
  expect(b.lines[0]).toBe('snap-1 of 600');
  expect(b.lines).not.toContain('gathered-1');
  await f.evaluate(() => (window as unknown as { __lemT: { term: { scrollToBottom(): void } } }).__lemT.term.scrollToBottom());
  await expect.poll(async () => (await buffer(f)).lines).toEqual(['gathered-1', 'gathered-2', 'after the gathered one', '$ marker', '$ ']);
  expect(await syncOn(f)).toBe(false);
});

test('with something selected at the bottom, a fresh snapshot waits until the selection is gone', async ({ page }) => {
  const f = await attached(page);
  type T = { __lemT: { term: { select(c: number, r: number, n: number): void; clearSelection(): void; hasSelection(): boolean; buffer: { active: { baseY: number } } } } };
  await f.evaluate(() => {
    const term = (window as unknown as T).__lemT.term;
    term.select(0, term.buffer.active.baseY, 4);
  });
  await host('do=fresh&lines=40');
  await page.waitForTimeout(500);
  expect(await f.evaluate(() => (window as unknown as T).__lemT.term.hasSelection()), 'the selection was cleared').toBe(true);
  expect((await buffer(f)).lines).not.toContain('fresh $ live after fresh');
  await f.evaluate(() => (window as unknown as T).__lemT.term.clearSelection());
  await expect.poll(async () => (await buffer(f)).lines.slice(-2), { timeout: 10_000 }).toEqual(['fresh $ live after fresh', '$ ']);
  // A key typed ends the wait, though the selection survives it, as it does a Shift.
  await f.evaluate(() => {
    const term = (window as unknown as T).__lemT.term;
    term.select(0, term.buffer.active.baseY, 4);
  });
  await host('do=fresh&lines=30');
  await page.waitForTimeout(300);
  expect((await buffer(f)).lines).not.toContain('fresh-30 of 30');
  await page.keyboard.press('Shift');
  await expect.poll(async () => (await buffer(f)).lines.includes('fresh-30 of 30'), { timeout: 2_000 }).toBe(true);
});

test('scrolled up, what waits for the bottom is bounded: past HOLD.max it is drawn', async ({ page }) => {
  test.slow();
  const f = await attached(page);
  await toStart(page, f);
  await host('do=fresh&lines=40');
  // Sent whatever the window: past the bound it cannot wait.
  await host('do=flood&kb=6144');
  await expect.poll(async () => (await buffer(f)).lines.includes('flood done'), { timeout: 60_000 }).toBe(true);
  await expect(rows(f)).not.toContainText('[session ended]');
});

test('a snapshot larger than the stream\'s window arrives under its flow control, and over a drawn screen never puts it in the loading state', async ({ page }) => {
  test.slow();
  const f = await attached(page);
  await f.evaluate(() => {
    const el = document.getElementById('terminal');
    const w = window as unknown as { __loading: boolean };
    w.__loading = false;
    if (el) new MutationObserver(() => { if (el.classList.contains('lem-loading')) w.__loading = true; }).observe(el, { attributes: true });
  });
  await host('do=fresh&lines=60000');
  await expect(rows(f)).toContainText('live after fresh', { timeout: 60_000 });
  expect(await f.evaluate(() => (window as unknown as { __loading: boolean }).__loading), 'a terminal that showed its screen was put in the loading state').toBe(false);
  const s = await termStats(f);
  expect(s.written, 'the snapshot was under a window: nothing proven').toBeGreaterThan(WINDOW);
  // A resync too large to draw at once hands xterm what was gathered of it, and then a window.
  expect(s.maxPending, `xterm held ${s.maxPending} bytes unparsed: credit was granted as chunks arrived`).toBeLessThanOrEqual(WINDOW + GATHER);
  const b = await buffer(f);
  expect(b.lines.slice(-3)).toEqual(['fresh-60000 of 60000', 'fresh $ live after fresh', '$ ']);
  // The frame keeps 5,000 rows of scrollback and the screen.
  expect(b.lines.length).toBeLessThanOrEqual(5000 + s.rows);
  expect(b.lines.length).toBeGreaterThan(5000);
});

// The fake host's own rule, which the test above leans on: it speaks to the newest attachment.
// One that grants no credit (a page that is gone, which the host has not yet seen go) once held
// up a snapshot for every page after it.
test('the fake host sends to the newest attachment: an earlier one that reads nothing holds up no snapshot', async ({ page, browserName }) => {
  test.fixme(browserName === 'firefox', 'Firefox: a second connection in one origin gathers no candidates in this harness (web/tests-runtime/README.md, Skips)');
  const old = await attached(page);
  await stall(old, true);
  const next = await page.context().newPage();
  const f = await attached(next);
  // Not awaited: the answer comes when the snapshot has been sent.
  const asked = fetch(`${HOST_API}/snapshot?do=fresh&lines=60000`);
  await expect(rows(f)).toContainText('live after fresh', { timeout: 60_000 });
  expect((await asked).status).toBe(200);
  expect((await buffer(old)).lines.join('\n'), 'the earlier attachment was sent it too').not.toContain('fresh-');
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
  // Asking for focus reports reports nothing by itself; a clipboard read by any target or ending.
  const more = '\x1b[?1004h\x1b]52;s;?\x07\x1b]52;;?\x07\x1b]52;c;?\x1b\\\x1b]52;p;?\x1b\\';
  await dats(out(more), BEGIN, chunk(more), END, out('\x1b[?1004lmore asked\r\n'));
  await expect(rows(f)).toContainText('more asked');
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

/** Every text the notice has shown since, with when. */
async function watchNotice(f: Frame): Promise<() => Promise<{ text: string; at: number }[]>> {
  await f.evaluate(() => {
    const w = window as unknown as { __shown: { text: string; at: number }[] };
    w.__shown = [];
    const n = document.querySelector('.lem-notice');
    if (n === null) throw new Error('no notice line');
    const see = () => {
      const text = (n as HTMLElement).hidden ? '' : (n.textContent ?? '');
      if ((w.__shown.at(-1)?.text ?? '') !== text) w.__shown.push({ text, at: performance.now() });
    };
    new MutationObserver(see).observe(n, { attributes: true, childList: true, characterData: true, subtree: true });
    see();
  });
  return () => f.evaluate(() => (window as unknown as { __shown: { text: string; at: number }[] }).__shown);
}

test('a notice: the engine\'s kinds in the frame\'s own words, outside the grid, a status and no control, for 5 seconds; the next one 5 seconds later, and only the latest of those that came meanwhile', async ({ page }) => {
  test.setTimeout(120_000);
  const f = await attached(page);
  await expect(notice(f)).toBeHidden();
  const shown = await watchNotice(f);
  const first = 'Ada Lovelace joined (can type), Grace left, program copy paused, 2 more viewing';
  await host('do=notice-line');
  await expect(notice(f)).toBeVisible();
  await expect(notice(f)).toHaveText(first);
  await expect(notice(f)).toHaveAttribute('role', 'status');
  const shape = await notice(f).evaluate((n) => ({
    inGrid: document.getElementById('terminal')?.contains(n) === true,
    names: [...n.querySelectorAll('bdi')].map((c) => `${c.className} ${c.textContent}`),
    controls: n.querySelectorAll('button, a, input, [role=button], [tabindex]').length,
    pointer: getComputedStyle(n).pointerEvents,
    cursor: getComputedStyle(n).cursor,
    border: getComputedStyle(n).borderTopWidth,
  }));
  expect(shape).toEqual({
    inGrid: false, names: ['lem-notice-name Ada Lovelace', 'lem-notice-name Grace'], controls: 0, pointer: 'none', cursor: 'auto', border: '0px',
  });
  // Nothing of it is in the terminal's own text.
  expect((await buffer(f)).lines.join('\n')).not.toContain('Ada');
  // An engine that sends them one on another: the one showing keeps its time, and of the rest
  // the latest alone is shown, after a gap.
  for (let i = 0; i < 6; i++) await host(`do=notice&kind=4&name=Flood${i}`);
  await host('do=notice&kind=6');
  const second = 'Program copy paused';
  await expect(notice(f)).toHaveText(second, { timeout: 20_000 });
  await expect(notice(f)).toBeHidden({ timeout: 8000 });
  const seen = await shown();
  expect(seen.map((x) => x.text)).toEqual([first, '', second, '']);
  const took = seen.map((x, i) => x.at - (seen[i - 1]?.at ?? x.at));
  expect(took[1], 'the first notice was cut short or held up').toBeGreaterThan(4500);
  expect(took[1]).toBeLessThan(6500);
  expect(took[2], 'the next notice came with no gap').toBeGreaterThan(4500);
  expect(took[3]).toBeGreaterThan(4500);
});

// The planted attack: a guest's display name, and bytes that are no notice at all.
test('a notice shows a name as a name: no markup, a box of its own that nothing in the name ends, no reordering, one line of fixed height under the frame\'s own bars; what is no notice shows nothing', async ({ page }) => {
  const f = await attached(page);
  await host('do=notice-bad');
  await expect(rows(f)).toContainText('bad notices sent');
  await expect(notice(f), 'bytes that are no notice were shown').toBeHidden();
  expect(await notice(f).evaluate((n) => n.textContent)).toBe('');

  await host('do=notice-hostile');
  await expect(notice(f)).toBeVisible();
  const names = [
    'img srcx onerrorwindow.top.pwned4 left M…', 'Eve joined viewing Ada', 'Eve joined viewing Ada', 'Z̀́algo'.normalize('NFC'),
    'Eveᐦ joined ᑕviewingᑐ ᐥAda',
  ];
  const words = [' joined (can type)', ', ', ' joined (viewing)', ', ', ' left', ', ', ' left', ', ', ' joined (viewing)'];
  await expect(notice(f)).toHaveText(names.map((n, i) => `${n}${words[2 * i]}${words[2 * i + 1] ?? ''}`).join(''));
  // Each name whole in a box of its own, drawn apart from the line, and no word of the frame's
  // in one: where a name ends is the box, whatever the name looks like.
  const drawn = await notice(f).evaluate((n) => {
    const line = getComputedStyle(n).backgroundColor;
    return [...n.children].map((c) => {
      const s = getComputedStyle(c);
      return { tag: c.tagName, cls: c.className, text: c.textContent, boxed: s.backgroundColor !== line && parseFloat(s.paddingLeft) >= 4 && parseFloat(s.paddingRight) >= 4 && parseFloat(s.borderTopLeftRadius) > 0 };
    });
  });
  expect(drawn.filter((d) => d.cls === 'lem-notice-name')).toEqual(names.map((text) => ({ tag: 'BDI', cls: 'lem-notice-name', text, boxed: true })));
  expect(drawn.filter((d) => d.cls !== 'lem-notice-name')).toEqual(words.map((text) => ({ tag: 'SPAN', cls: 'lem-notice-words', text, boxed: false })));
  // No quote of the frame's own for a name to close.
  expect(words.join('') + (await notice(f).evaluate((n) => [...n.querySelectorAll('.lem-notice-words')].map((w) => w.textContent).join('')))).not.toMatch(/["'“”]/);
  expect(await notice(f).evaluate((n) => n.querySelectorAll('*').length), 'the name was rendered as markup').toBe(names.length + words.length);
  expect(await f.evaluate(() => document.querySelectorAll('img').length)).toBe(0);
  expect(await page.evaluate(() => (window as unknown as { pwned?: number }).pwned)).toBeUndefined();
  // One line, cut: stacked marks and a long line reach nothing around it.
  const box = await notice(f).evaluate((n) => {
    const z = (sel: string) => {
      const e = document.querySelector(sel);
      return e === null ? null : Number(getComputedStyle(e).zIndex);
    };
    const c = getComputedStyle(n);
    return {
      height: n.getBoundingClientRect().height, overflow: c.overflow, wrap: c.whiteSpace, z: Number(c.zIndex),
      over: ['.lem-selbar', '.lem-note', '.lem-find', '.lem-copy-offer', '.lem-keybar'].map(z),
    };
  });
  expect({ height: box.height, overflow: box.overflow, wrap: box.wrap }).toEqual({ height: 32, overflow: 'hidden', wrap: 'nowrap' });
  expect(box.over.slice(0, 2), 'the selection bar or the note is not in the page').not.toContain(null);
  for (const z of box.over) if (z !== null) expect(box.z, 'the notice is over one of the frame\'s own bars').toBeLessThan(z);
});

/** Where each piece of the notice is, and whether it is cut. */
function noticeFit(f: Frame) {
  return notice(f).evaluate((n) => {
    const line = n.getBoundingClientRect();
    return [...n.children].map((c) => {
      const r = c.getBoundingClientRect();
      return {
        name: c.className === 'lem-notice-name', text: c.textContent ?? '', width: Math.round(r.width),
        inside: r.left >= line.left - 0.5 && r.right <= line.right + 0.5, cut: c.scrollWidth > c.clientWidth,
      };
    });
  });
}

// The planted names: long and wide, to push the frame's own words out of the line.
test('a notice\'s own words are always whole: a long name is cut inside its box, and a notice that cannot fit with its names is said without them', async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 320, height: 640 });
  const f = await attached(page);
  await host(`do=notice&kind=1&name=${'W'.repeat(40)}`);
  await expect(notice(f)).toHaveText(`${'W'.repeat(40)} joined (can type)`);
  const one = await noticeFit(f);
  expect(one.map((p) => [p.name, p.inside, p.cut])).toEqual([[true, true, true], [false, true, false]]);
  expect(one[0]?.width, 'the name shrank to nothing').toBeGreaterThanOrEqual(48);
  // Four long names and their words do not fit here: the frame says how many, with no name.
  await host('do=notice-hostile');
  await expect(notice(f)).toHaveText('3 joined, 2 left', { timeout: 20_000 });
  expect((await noticeFit(f)).map((p) => [p.name, p.inside, p.cut])).toEqual([[false, true, false]]);
  // The same notice where there is room is said in full.
  await page.setViewportSize({ width: 1600, height: 700 });
  await expect(notice(f)).toBeHidden({ timeout: 8000 });
  await host('do=notice-hostile');
  await expect(notice(f)).toContainText('Eve joined viewing Ada joined (viewing)', { timeout: 20_000 });
  for (const p of await noticeFit(f)) expect([p.text, p.inside, p.name || !p.cut]).toEqual([p.text, true, true]);
});

test('screens: a notice with a long name, narrow and wide', async ({ page, browserName }) => {
  test.skip(process.env.RT_SCREENS !== '1' || browserName !== 'chromium', 'screenshots only: RT_SCREENS=1, Chromium');
  test.setTimeout(120_000);
  for (const width of [320, 1280]) {
    await page.setViewportSize({ width, height: 640 });
    const f = width === 320 ? await attached(page) : await resourceFrame(page, T);
    await host(`do=notice&kind=1&name=${encodeURIComponent('Wilhelmina Featherstonehaugh-Cholmondeley')}`);
    await expect(notice(f)).toBeVisible({ timeout: 20_000 });
    await expect(notice(f)).toContainText('joined (can type)');
    await page.screenshot({ path: `./results/screens/notice-long-name-${width}.png` });
    await expect(notice(f)).toBeHidden({ timeout: 8000 });
  }
});

// OSC 52 where a snapshot's edges are: nothing of a snapshot is a copy, however it is cut.
test('a copy (OSC 52) ended by ST, cut across a snapshot\'s chunks, left open at its end, or cut by a begin copies nothing and asks nothing', async ({ page }) => {
  const f = await attached(page);
  const ask = page.getByTestId('copy-ask');
  const copy = '\x1b]52;c;Y29waWVk';
  const cases: [string, string[]][] = [
    ['st', [BEGIN, chunk(`${copy}\x1b\\`), END, out('st done\r\n')]],
    ['split', [BEGIN, chunk('\x1b]5'), chunk('2;c;Y29w'), chunk('aWVk\x07'), END, out('split done\r\n')]],
    ['open at the end', [BEGIN, chunk(`text${copy}`), END, out('\x07open at the end done\r\n')]],
    ['open at the end, ST', [BEGIN, chunk(`text${copy}\x1b`), END, out('\\open at the end, ST done\r\n')]],
    ['cut by a begin', [out(copy), BEGIN, chunk('\x07cut by a begin done\r\n'), END, out('$ ')]],
  ];
  for (const [name, pieces] of cases) {
    // Right after the user's own input, the frame focused: when a live copy would ask.
    await f.locator('.xterm').click();
    await dats(...pieces);
    await expect(rows(f)).toContainText(`${name} done`);
    await page.waitForTimeout(300);
    await expect(ask, `${name}: a copy of a snapshot asked to be allowed`).toHaveCount(0);
  }
});

// A snapshot cut by the end of its stream leaves a copy open: what is written next must not be
// taken into it, nor finish it.
test('a snapshot cut short with a copy (OSC 52) open: the sequence ends with the stream', async ({ page }) => {
  const f = await attached(page);
  await f.locator('.xterm').click();
  await dats(BEGIN, chunk('cut short\r\n\x1b]52;c;Y29waWVk'));
  await host('do=end');
  await expect(rows(f), 'what the frame wrote after the stream went into the open sequence').toContainText('[session ended]');
  await expect(page.getByTestId('copy-ask')).toHaveCount(0);
});

for (const [target, name] of [['s', 'the selection'], ['', 'no target']] as const) {
  test(`a live copy to ${name}, ended by ST, asks as one to the clipboard does`, async ({ page }) => {
    const f = await attached(page);
    await f.locator('.xterm').click();
    await dats(out(`\x1b]52;${target};Y29waWVk\x1b\\live copy sent\r\n`));
    await expect(rows(f)).toContainText('live copy sent');
    await expect(page.getByTestId('copy-ask')).toBeVisible();
  });
}

test('what a stream is, its first reply says: a second reply that no longer says snapshot, mid-snapshot, changes nothing', async ({ page }) => {
  const f = await attached(page);
  const t0 = Date.now();
  await dats(BEGIN, chunk('before the second reply\r\n'));
  await host('do=syn');
  await dats(chunk('after the second reply\r\n'), END, out('live again\r\n$ '));
  await expect(rows(f)).toContainText('live again');
  expect((await buffer(f)).lines).toEqual(['before the second reply', 'after the second reply', 'live again', '$ ']);
  await expect(f.locator('#terminal')).not.toHaveClass(/lem-loading/);
  // Still a snapshot stream: no answer, and no request of tmux's.
  await dats(out('\x1b[c\x1b[5nasked\r\n'));
  await expect(rows(f)).toContainText('asked');
  await page.waitForTimeout(700);
  expect((await sent('stdin', t0)).map((l) => l.data)).toEqual([]);
  // And a stream that ends inside a snapshot leaves nothing hidden.
  await dats(BEGIN, chunk('cut short\r\n'));
  await host('do=syn');
  await host('do=end');
  await expect(rows(f)).toContainText('[session ended]');
  await expect(f.locator('#terminal')).not.toHaveClass(/lem-loading/);
});

// The planted case: queries of a snapshot stream still waiting for xterm when the next stream,
// one of tmux's, is open and has said so. Their answers would be typed into its shell.
test('output queued from a snapshot stream is not answered into the stream that follows it', async ({ page, browserName }) => {
  test.fixme(browserName === 'firefox', 'Firefox: a second connection in one origin gathers no candidates in this harness (web/tests-runtime/README.md, Skips)');
  const f = await attached(page);
  // Stands for xterm being behind: what the frame hands it waits here, in order.
  await f.evaluate(() => {
    interface Term {
      write(d: unknown, cb?: () => void): void;
    }
    const w = window as unknown as { __lemT: { term: Term }; __held: [unknown, (() => void) | undefined][]; __release: () => void };
    const term = w.__lemT.term;
    const write = term.write.bind(term);
    w.__held = [];
    term.write = (d, cb) => {
      w.__held.push([d, cb]);
    };
    w.__release = () => {
      term.write = write;
      for (const [d, cb] of w.__held) write(d, cb);
    };
  });
  const held = () => f.evaluate(() => (window as unknown as { __held: unknown[] }).__held.length);
  await dats(out('\x1b[c\x1b[5n\x1b]11;?\x07\x1b[6nqueued queries\r\n'));
  await expect.poll(held).toBeGreaterThan(0);
  const t0 = Date.now();
  await host('do=off');
  await reconnect(page, T);
  await expect.poll(async () => (await hostLog('syn')).filter((l) => l.at >= t0 && l.resource === T.id).length, { timeout: 30_000 }).toBe(1);
  // The new stream's reply and its first output reach the frame, behind the old stream's.
  await page.waitForTimeout(2000);
  await f.evaluate(() => (window as unknown as { __release: () => void }).__release());
  await expect(rows(f)).toContainText('$');
  await page.waitForTimeout(1000);
  expect((await sent('stdin', t0)).map((l) => l.data), 'an answer to the old stream\'s query was typed into the new one').toEqual([]);
  // The new stream is tmux's, and what is typed goes.
  await f.locator('.xterm').click();
  await page.keyboard.type('ok');
  await expect.poll(async () => (await sent('stdin', t0)).map((l) => l.data).join('')).toBe('ok');
});

// The other way round: tmux's output still queued when the next stream, a snapshot stream, is open.
test('output queued from tmux\'s stream is not answered into a snapshot stream that follows it', async ({ page, browserName }) => {
  test.skip(ROWS_ON, 'xterm.js\'s own answers to output it parses; with the rows on it parses none, and terminal.spec.ts holds the machine\'s answers to the byte stream\'s');
  test.fixme(browserName === 'firefox', 'Firefox: a second connection in one origin gathers no candidates in this harness (web/tests-runtime/README.md, Skips)');
  await host('do=off');
  await signIn(page);
  await open(page, T);
  const f = await resourceFrame(page, T);
  await expect(rows(f)).toContainText('$');
  await activateFrame(page, f);
  await f.locator('.xterm').click();
  await f.evaluate(() => {
    interface Term {
      write(d: unknown, cb?: () => void): void;
    }
    const w = window as unknown as { __lemT: { term: Term }; __held: [unknown, (() => void) | undefined][]; __release: () => void };
    const term = w.__lemT.term;
    const write = term.write.bind(term);
    w.__held = [];
    term.write = (d, cb) => {
      w.__held.push([d, cb]);
    };
    w.__release = () => {
      term.write = write;
      for (const [d, cb] of w.__held) write(d, cb);
    };
  });
  // The fake shell prints every query for this command.
  await page.keyboard.type('reports\r');
  await expect.poll(() => f.evaluate(() => (window as unknown as { __held: unknown[] }).__held.length)).toBeGreaterThan(0);
  await page.waitForTimeout(500);
  const t0 = Date.now();
  await host('do=on');
  await reconnect(page, T);
  await expect.poll(async () => (await hostLog('syn')).filter((l) => l.at >= t0 && l.resource === T.id).length, { timeout: 30_000 }).toBe(1);
  await page.waitForTimeout(2000);
  await f.evaluate(() => (window as unknown as { __release: () => void }).__release());
  await expect(rows(f)).toContainText('live after the snapshot');
  await page.waitForTimeout(1000);
  expect((await sent('stdin', t0)).map((l) => l.data), 'an answer to the old stream\'s query was typed into the new one').toEqual([]);
});

test('colours a program set do not outlast the screen: a fresh snapshot and a new attachment have the theme\'s', async ({ page, browserName }) => {
  const f = await attached(page);
  const colours = () =>
    f.evaluate(() => {
      interface Colour {
        css: string;
      }
      const c = (window as unknown as { __lemT: { term: { _core: { _themeService: { colors: { foreground: Colour; background: Colour; cursor: Colour; ansi: Colour[] } } } } } })
        .__lemT.term._core._themeService.colors;
      return [c.foreground.css, c.background.css, c.cursor.css, c.ansi[7]?.css, c.ansi[1]?.css];
    });
  const theme = await colours();
  expect(new Set(theme).size, 'the theme').toBeGreaterThan(2);
  // Text nobody can read: everything the background's colour.
  const hide = '\x1b]10;#010203\x07\x1b]11;#010203\x07\x1b]12;#010203\x07\x1b]4;7;#010203\x07\x1b]4;1;#010203\x07';
  await dats(out(`${hide}colours set\r\n`));
  await expect(rows(f)).toContainText('colours set');
  expect(new Set(await colours()).size).toBe(1);
  await host('do=fresh&lines=3');
  await expect(rows(f)).toContainText('live after fresh');
  expect(await colours()).toEqual(theme);
  if (browserName === 'firefox') return;
  await dats(out(`${hide}colours set again\r\n`));
  await expect(rows(f)).toContainText('colours set again');
  expect(new Set(await colours()).size).toBe(1);
  const t0 = Date.now();
  await reconnect(page, T);
  await expect.poll(async () => (await hostLog('syn')).filter((l) => l.at >= t0 && l.resource === T.id).length, { timeout: 30_000 }).toBe(1);
  await expect.poll(async () => (await buffer(f)).lines.slice(600), { timeout: 30_000 }).toEqual(['snap $ live after the snapshot', '$ ']);
  expect(await colours()).toEqual(theme);
});

// Where the frame cannot tell an answer from typing (another build of xterm.js), it sends neither.
test('with xterm\'s parser out of reach, a snapshot stream sends nothing at all and says why', async ({ page }) => {
  await page.context().addInitScript(() => {
    if (location.pathname !== '/__bb/term') return;
    // xterm keeps its parser in this field; here its entry cannot be replaced.
    Object.defineProperty(Object.prototype, '_inputHandler', {
      configurable: true,
      get: () => undefined,
      set(v: { parse: unknown }) {
        Object.defineProperty(v, 'parse', { value: v.parse, writable: false });
        Object.defineProperty(this, '_inputHandler', { value: v, writable: true, configurable: true, enumerable: true });
      },
    });
  });
  const f = await attached(page);
  const t0 = Date.now();
  await host('do=reports');
  await expect(rows(f)).toContainText('reports all done');
  await page.keyboard.type('ok');
  await expect(f.locator('.lem-note')).toHaveText('Typing is unavailable here: reload this page.');
  await page.waitForTimeout(1000);
  expect((await sent('stdin', t0)).map((l) => l.data)).toEqual([]);
});

test('a view on a snapshot stream: the snapshot and its scrollback, and nothing sent, for a wheel or a query', async ({ page }) => {
  test.fixme(true, 'guests are refused until sharing works with browser keys');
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
  // What follows the snapshot in it waits for the bottom.
  await f.evaluate(() => (window as unknown as { __lemT: { term: { scrollToBottom(): void } } }).__lemT.term.scrollToBottom());
  await expect(rows(f)).toContainText('reports all done');
  await page.waitForTimeout(1000);
  expect((await sent('view-in', t0)).map((l) => l.tag), 'the view frame sent something').toEqual([]);
});

for (const path of ['tmux', 'snapshot'] as const) {
  test(`a session ready before the frame's start-up check is over: its stream opens after the check, and keeps all it draws (${path})`, async ({ context, page }) => {
    if (path === 'tmux') await host('do=off');
    // The check's write is parsed and its callback held, as a busy page holds it.
    await context.addInitScript(() => {
      if (location.pathname !== '/__bb/term') return;
      (window as unknown as { __lemT: { stall: boolean } }).__lemT.stall = true;
    });
    const t0 = Date.now();
    await signIn(page);
    await open(page, T);
    const f = await resourceFrame(page, T);
    // The session is open, and what its SYN would take to reach the host has passed.
    await page.waitForTimeout(500);
    const syns = async () => (await hostLog('syn')).filter((l) => l.at >= t0 && l.type === 'terminal' && l.resource === T.id).length;
    // Soft: where a stream did open, what became of its output is worth seeing too.
    expect.soft(await syns(), 'a stream was opened while the check had the terminal').toBe(0);
    expect.soft((await termStats(f)).held, 'only the check waits').toBe(1);
    await stall(f, false);
    await expect(rows(f)).toContainText(path === 'tmux' ? '$' : 'live after the snapshot');
    expect(await syns()).toBe(1);
    await activateFrame(page, f);
    await f.locator('.xterm').click();
    const typed = Date.now();
    await page.keyboard.type('ok');
    await expect.poll(async () => (await sent('stdin', typed)).map((l) => l.data).join('')).toBe('ok');
  });
}
