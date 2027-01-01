// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A terminal whose connection is replaced keeps its last screen up, as it looked and taking no input,
// until the new connection's screen is there; a session that ended leaves nothing of it.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { HOST_API, RES, activateFrame, closeConnections, hostLog, hostPrint, open, reconnect, resourceFrame, setGlobalHooks, signIn, tab } from '../lib/rt.ts';
import { GRID, ROWS_ON } from '../lib/screen.ts';
import { live, shellAt, tabRt } from '../lib/tab-shell.ts';

const T = RES.termA;
const OLD = 'words of the old screen';

// What is painted is read from the page, where xterm.js's WebGL leaves no text.
test.use({ termRenderer: 'dom' });

test.beforeEach(({ browserName }) => {
  test.fixme(browserName === 'firefox', 'Firefox: a second connection in one origin gathers no candidates in this harness (web/tests-runtime/README.md, Skips)');
});

async function host(q: string): Promise<void> {
  expect((await fetch(`${HOST_API}/snapshot?${q}`)).status, `/snapshot?${q}`).toBe(200);
}

const rows = (f: Frame) => f.locator('.lem-test-rows');
const terminal = (f: Frame) => f.locator('#terminal');
const syns = async (t0: number) => (await hostLog('syn')).filter((l) => l.at >= t0 && l.resource === T.id && l.type === 'terminal').length;
// What came from a page. What the engine answers for a stream of frames is not: the one of the test before
// can still be there, its page gone.
const heard = async (t0: number) => {
  const all = await Promise.all((['stdin', 'scroll', 'history'] as const).map((kind) => hostLog(kind)));
  return all.flat().filter((l) => l.at >= t0 && l.terminal === T.id && l.by !== 'engine').map((l) => l.data ?? 'a scroll');
};

async function openTerminal(page: Page): Promise<Frame> {
  await signIn(page);
  await open(page, T);
  const f = await resourceFrame(page, T);
  await expect(rows(f)).toContainText('$');
  await activateFrame(page, f);
  await f.locator('.xterm').click();
  return f;
}

/** Reconnected to a stream that is answered and sent no screen yet. */
async function reconnected(page: Page): Promise<void> {
  await host('do=hold');
  const t0 = Date.now();
  await reconnect(page, T);
  await expect.poll(() => syns(t0), { timeout: 30_000 }).toBe(1);
}

interface Seen {
  /** Nothing, or kept and not the old screen whole, looking as it did. */
  blank: boolean;
  kept: boolean;
  /** The old connection's last screen, as if it were live. */
  stale: boolean;
}

/** What each frame painted of the grid, from now on; a run of the same is one. */
async function watch(f: Frame, old: string): Promise<() => Promise<Seen[]>> {
  await f.evaluate(([grid, old]) => {
    const w = window as unknown as { __seen: Seen[] };
    w.__seen = [];
    const look = () => {
      const { opacity, filter } = getComputedStyle(document.querySelector(grid) as Element);
      const text = document.querySelector('.lem-rows [role=document], .xterm:not(:has(.lem-rows)) .xterm-rows')?.textContent ?? '';
      const kept = document.querySelector('#terminal.lem-kept') !== null;
      const now = { blank: opacity !== '1' || filter !== 'none' || text.trim() === '' || (kept && !text.includes(old)), kept, stale: !kept && text.includes('[disconnected]') };
      const last = w.__seen.at(-1);
      if (JSON.stringify(last) !== JSON.stringify(now)) w.__seen.push(now);
    };
    // A size observer is called after a frame's callbacks, whichever of them drew, and before its paint.
    const probe = document.createElement('div');
    probe.style.position = 'fixed';
    document.body.append(probe);
    new ResizeObserver(look).observe(probe);
    let n = 0;
    const next = () => {
      probe.style.width = `${++n % 2}px`;
      requestAnimationFrame(next);
    };
    next();
  }, [GRID, old] as const);
  return () => f.evaluate(() => (window as unknown as { __seen: Seen[] }).__seen);
}
const LIVE: Seen = { blank: false, kept: false, stale: false };
const LIVE_KEPT_LIVE: Seen[] = [LIVE, { ...LIVE, kept: true }, LIVE];

test.describe('the new screen held back', () => {
  test.beforeEach(() => host('do=on'));
  test.afterEach(() => host('do=off'));

  /** Reconnected, with the old screen up: its program reads the mouse. */
  async function heldBack(page: Page): Promise<Frame> {
    const f = await openTerminal(page);
    await expect(rows(f)).toContainText('live after the snapshot');
    await host(`do=output&text=${encodeURIComponent(`\x1b[?1000h${OLD}`)}`);
    await expect(rows(f)).toContainText(OLD);
    return f;
  }

  test('the old screen stays as it looked, takes nothing, and gives way to the new one whole', { tag: '@security' }, async ({ page }) => {
    const f = await heldBack(page);
    const seen = await watch(f, OLD);
    await reconnected(page);
    await expect(terminal(f)).toHaveClass(/lem-kept/);
    await expect(rows(f)).toContainText(OLD);

    const t0 = Date.now();
    await activateFrame(page, f);
    await f.locator('.xterm').click();
    await page.keyboard.type('rm -r x\r');
    await page.mouse.wheel(0, -200);
    await f.locator('.xterm').evaluate((el) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', 'pasted');
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    });
    await expect(terminal(f)).toHaveClass(/lem-kept/);
    // More than xterm.js parses between two frames.
    await host('do=fresh&lines=40000');
    await expect(rows(f)).toContainText('live after fresh');
    await expect(terminal(f)).not.toHaveClass(/lem-kept/);
    await expect(rows(f)).not.toContainText(OLD);
    await expect.poll(seen).toEqual(LIVE_KEPT_LIVE);

    // In order: anything the old screen took would come before it.
    await page.keyboard.type('k');
    await expect.poll(() => heard(t0)).toContain('k');
    expect(await heard(t0), 'the old screen took input').toEqual(['k']);
  });

  for (const how of ['end', 'refuse'])
    test(`the session gone (${how}): nothing of the old screen is left`, { tag: '@security' }, async ({ page }) => {
      const f = await heldBack(page);
      await reconnected(page);
      await expect(rows(f)).toContainText(OLD);
      await expect(page.getByText('Connecting to')).toBeVisible();
      await host(`do=${how}`);
      await expect(rows(f)).toContainText('[session ended]');
      await expect(rows(f)).not.toContainText(OLD);
      await expect(terminal(f)).not.toHaveClass(/lem-kept/);
      await expect(page.getByText('Connecting to')).toBeHidden();
    });
});

/** Whether the page has shown the words there, each change from now on: '' for not. */
async function said(page: Page, selector: string, words: string): Promise<() => Promise<string[]>> {
  await page.evaluate(([selector, words]) => {
    const w = window as unknown as { __said: string[] };
    w.__said = [];
    const look = () => {
      const shown = [...document.querySelectorAll(selector)].some((e) => e.checkVisibility() && e.textContent?.includes(words));
      const now = shown ? words : '';
      if (w.__said.at(-1) !== now) w.__said.push(now);
      requestAnimationFrame(look);
    };
    look();
  }, [selector, words] as const);
  return () => page.evaluate(() => (window as unknown as { __said: string[] }).__said);
}

for (const [name, width, height] of [['phone', 390, 844], ['desktop', 1280, 800]] as const)
  test.describe(`the status over a kept screen, ${name}`, () => {
    test.use({ viewport: { width, height } });
    test.skip(ROWS_ON, 'a stream of frames is not held back here');
    test.afterEach(async () => {
      await host('do=off');
      await setGlobalHooks([]);
    });

    /** From the loss of the connection until the screen is drawn, held back meanwhile, and no longer. */
    async function heldThrough(page: Page, f: Frame, status: () => Promise<string[]>, words: string): Promise<void> {
      await host('do=hold');
      const t0 = Date.now();
      await closeConnections(page);
      await expect.poll(() => syns(t0), { timeout: 30_000 }).toBe(1);
      await page.waitForTimeout(1500); // wait-ok: that the status stays has no event to wait for
      await expect(terminal(f)).toHaveClass(/lem-kept/);
      expect(await status()).toEqual(['', words]);
      await hostPrint(T, 'the new screen');
      await expect(terminal(f)).not.toHaveClass(/lem-kept/);
      await expect.poll(status).toEqual(['', words, '']);
    }

    test('in the Workspace', async ({ page }) => {
      const f = await openTerminal(page);
      const status = await said(page, '[role=status]', 'Connecting to');
      await heldThrough(page, f, status, 'Connecting to');
      await expect(tab(page, T)).toHaveAttribute('data-status', 'open');
    });

    test('in a tab of its own', async ({ page, context }) => {
      await setGlobalHooks(['own-tab', 'lem-shell']);
      await tabRt('reset');
      await signIn(page);
      const p = await shellAt(context, T);
      await live(p);
      const frameOf = () => p.frames().find((x) => x.url().endsWith('/__bb/term'));
      await expect.poll(() => frameOf() !== undefined).toBe(true);
      const f = frameOf() as Frame;
      await expect(rows(f)).toContainText('$');
      const status = await said(p, '[data-testid=tab-status]', 'Connecting…');
      await heldThrough(page, f, status, 'Connecting…');
    });
  });

for (const by of ['bytes', 'frames'])
  test(`a stream of ${by}, with no snapshot: never a blank screen either`, async ({ page }) => {
    test.skip(ROWS_ON && by === 'bytes', 'every stream here is of frames');
    if (by === 'frames') await page.context().addInitScript(() => {
      if (location.pathname === '/__bb/term') localStorage.setItem('lem.term.rows.v1', 'on');
    });
    const f = await openTerminal(page);
    await expect(f.locator('.lem-rows')).toHaveCount(by === 'frames' ? 1 : 0);
    const seen = await watch(f, 'lem-rt shell');
    const t0 = Date.now();
    await reconnect(page, T);
    await expect.poll(() => syns(t0), { timeout: 30_000 }).toBe(1);
    await expect(rows(f)).not.toContainText('[disconnected]');
    await expect(terminal(f)).not.toHaveClass(/lem-kept/);
    // The rows' text follows their drawing, by up to a few frames: it does not say what was painted.
    await expect.poll(async () => {
      const painted = (await seen()).map((s) => (by === 'frames' ? { ...s, stale: false } : s));
      return painted.filter((s, i) => JSON.stringify(s) !== JSON.stringify(painted[i - 1]));
    }).toEqual(LIVE_KEPT_LIVE);
    await activateFrame(page, f);
    await f.locator('.xterm').click();
    await page.keyboard.type('k');
    await expect.poll(() => heard(t0)).toEqual(['k']);
  });

test.describe('a stream of bytes held back', () => {
  test.skip(ROWS_ON, 'every stream here is of frames');
  test.afterEach(() => host('do=off'));

  test('what the first output asks is answered, and no key typed or pressed on the key bar before it is sent', { tag: '@security' }, async ({ page }) => {
    const f = await openTerminal(page);
    await reconnected(page);
    await expect(terminal(f)).toHaveClass(/lem-kept/);
    const t0 = Date.now();
    await activateFrame(page, f);
    await f.locator('.xterm').click();
    await page.keyboard.type('x\r');
    const bar = (key: string) => f.locator(`.lem-keybar [data-key="${key}"]`).evaluate((b) => (b as HTMLElement).click());
    await bar('esc');
    await bar('slash');
    await hostPrint(T, '\x1b[6nthe new screen');
    await expect(rows(f)).toContainText('the new screen');
    await expect(terminal(f)).not.toHaveClass(/lem-kept/);
    await bar('slash');
    await page.keyboard.type('k');
    await expect.poll(() => heard(t0)).toContain('k');
    expect(await heard(t0)).toEqual(['\x1b[1;1R', '/', 'k']);
  });
});
