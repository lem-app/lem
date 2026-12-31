// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Between the grid and the edge of its pane the colours of the cells beside it go on: a program that
// paints its own background has no border in the theme's, and a shell has the theme's all round.

import type { Frame, Page } from '@playwright/test';
import { STORY, agent, layoutButton, state, view } from '../lib/agent.ts';
import { expect, test } from '../lib/fixtures.ts';
import { RES, activateFrame, go, hostPrint, open, paneItem, resourceFrame, safariKeyboard, setTheme, signIn } from '../lib/rt.ts';
import { ROWS_ON, shown } from '../lib/screen.ts';
import { taken } from '../lib/toolbar.ts';
import { Finger } from '../lib/touch.ts';
import { openAsViewer } from '../lib/viewer.ts';

const DARK = '#0a0a0a';
const LIGHT = '#fafafa';
const BAR = '#3465a4';
const sgr = (hex: string) => `\x1b[48;2;${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(';')}m`;
/** Paints every cell in bg, and the last row in bar. */
const paint = (rows: number, bg: string, bar = bg) => `${sgr(bg)}\x1b[2J${sgr(bar)}\x1b[${rows};1H\x1b[2K\x1b[H`;
const NO_CURSOR = '\x1b[?25l';
const ALTERNATE = '\x1b[?1049h';

type Colours = Record<string, string[]>;
type Box = { x: number; y: number; width: number; height: number };

/** The colours on the screen in each part of clip, which are CSS pixels from its top left; an edge
 * between two device pixels takes the one outside the grid. */
async function coloursIn(page: Page, clip: Box, parts: Record<string, Box>): Promise<Colours> {
  const png = (await page.screenshot({ clip, scale: 'device' })).toString('base64');
  return page.evaluate(
    async ({ png, parts, width }) => {
      const img = await createImageBitmap(new Blob([Uint8Array.from(atob(png), (c) => c.charCodeAt(0))]));
      const at = new OffscreenCanvas(img.width, img.height).getContext('2d') as OffscreenCanvasRenderingContext2D;
      at.drawImage(img, 0, 0);
      const k = img.width / width;
      const out: Record<string, string[]> = {};
      for (const [name, b] of Object.entries(parts)) {
        const x = Math.ceil(b.x * k), y = Math.ceil(b.y * k);
        const d = at.getImageData(x, y, Math.floor((b.x + b.width) * k) - x, Math.floor((b.y + b.height) * k) - y).data;
        const seen = new Set<string>();
        for (let i = 0; i < d.length; i += 4) seen.add(`#${[0, 1, 2].map((j) => (d[i + j] as number).toString(16).padStart(2, '0')).join('')}`);
        out[name] = [...seen].sort();
      }
      return out;
    },
    { png, parts, width: clip.width },
  );
}

/** The terminal's frame on the page, once it is laid out: one drawn anew has no width at first. */
async function paneOf(f: Frame): Promise<Box> {
  const el = await f.frameElement();
  let pane: Box | null = null;
  await expect.poll(async () => (pane = await el.boundingBox())?.width ?? 0, { message: 'the terminal is laid out' }).toBeGreaterThan(0);
  return pane as unknown as Box;
}

/** The part of the pane that is on the page: a phone's terminal reaches below it. */
async function visible(f: Frame): Promise<Box> {
  const pane = await paneOf(f);
  return { ...pane, height: Math.min(pane.height, (await f.page().evaluate(() => innerHeight)) - pane.y) };
}

/** Between the grid and each edge of the pane; corner: the bottom right one. */
async function ring(page: Page): Promise<Colours> {
  const f = await resourceFrame(page, RES.termA);
  const { box: g } = await shown(f);
  const pane = await visible(f);
  const right = { x: g.left + g.width, width: pane.width - g.left - g.width };
  const bottom = { y: g.top + g.height, height: pane.height - g.top - g.height };
  return coloursIn(page, pane, {
    top: { x: g.left, width: g.width, y: 0, height: g.top },
    bottom: { x: g.left, width: g.width, ...bottom },
    left: { x: 0, width: g.left, y: g.top, height: g.height },
    right: { ...right, y: g.top, height: g.height },
    corner: { ...right, ...bottom },
  });
}

const all = (c: string): Colours => ({ top: [c], bottom: [c], left: [c], right: [c], corner: [c] });

for (const c of [
  { name: 'a phone', viewport: { width: 390, height: 844 }, touch: true },
  { name: 'a desktop', viewport: { width: 1280, height: 720 }, touch: false },
]) {
  test.describe(c.name, () => {
    test.use({
      viewport: c.viewport,
      hasTouch: c.touch,
      // Chromium draws a frame of another site at 1 whatever is asked here, and enlarges it blurred.
      deviceScaleFactor: async ({ browserName }, use) => use(c.touch && browserName !== 'chromium' ? 3 : 1),
      isMobile: async ({ browserName }, use) => use(c.touch && browserName !== 'firefox'),
    });

    for (const t of [
      { theme: 'Solarized Light', ground: ROWS_ON ? '#000000' : '#fdf6e3', program: DARK },
      { theme: 'Tokyo Night', ground: ROWS_ON ? '#000000' : '#1a1b26', program: LIGHT },
    ]) {
      test(`${t.theme}: a program's own background reaches the edges, and a shell keeps the theme's`, async ({ page }) => {
        await signIn(page);
        await setTheme(page, t.theme);
        await open(page, RES.termA);
        const f = await resourceFrame(page, RES.termA);
        await expect(f.locator('.lem-test-rows')).toContainText('$');
        const looks = (message: string, want: Colours) => expect.poll(() => ring(page), { message }).toEqual(want);
        // Inside the grid: a letter at its edge is drawn a pixel over the padding.
        await hostPrint(RES.termA, '\x1b[2J\x1b[2;2H$ ');
        await looks('a shell', all(t.ground));
        const { rows } = await shown(f);
        await hostPrint(RES.termA, NO_CURSOR + ALTERNATE + paint(rows, t.program));
        await looks('a program with a background of its own', all(t.program));
        await hostPrint(RES.termA, paint(rows, t.program, BAR));
        await looks('its bar in the last row', {
          ...all(t.program), bottom: [BAR], corner: [BAR], left: [BAR, t.program].sort(), right: [BAR, t.program].sort(),
        });
        await hostPrint(RES.termA, '\x1b[0m\x1b[?1049l\x1b[2J');
        await looks('the shell it was started from', all(t.ground));
        await hostPrint(RES.termA, `\x1b[${rows};1H${sgr(BAR)} ~ \x1b[0m > `);
        await looks('a prompt with a colour, on the last row', { ...all(t.ground), left: [BAR, t.ground].sort() });
      });
    }

    test('an open history has its own ground to the edges', async ({ page, browserName }) => {
      await signIn(page);
      await setTheme(page, 'Solarized Light');
      await open(page, RES.termA);
      const f = await resourceFrame(page, RES.termA);
      await expect(f.locator('.lem-test-rows')).toContainText('$');
      await activateFrame(page, f, { tap: c.touch });
      await (c.touch ? f.locator('.xterm').tap() : f.locator('.xterm').click());
      // The fake host's tmux keeps the shell on the alternate screen; the rows have their own scrollback.
      await page.keyboard.type(ROWS_ON ? 'scrollback\r' : 'alt\r');
      await expect(f.locator('.lem-test-rows')).toContainText(ROWS_ON ? 'history-1500' : 'alt screen');
      const { box } = await shown(f);
      const x = box.left + box.width / 2;
      if (c.touch) await (await Finger.on(page, f, browserName)).drag({ x, y: box.top + 40 }, { x, y: box.top + 160 });
      else {
        const pane = await paneOf(f);
        await page.mouse.move(pane.x + x, pane.y + box.top + 40);
        await page.mouse.wheel(0, -120);
      }
      await expect(f.locator('.lem-history')).toBeVisible();
      // At the right and the bottom are the way back to the live screen and a phone's keys.
      await expect.poll(async () => {
        const seen = await ring(page);
        return { top: seen.top, left: seen.left, themes: Object.values(seen).flat().includes('#fdf6e3') };
      }).toEqual({ top: ['#000000'], left: ['#000000'], themes: false });
    });
  });
}

// Chromium only: CDP can set the insets env(safe-area-inset-*) reads.
test.describe("a phone's home indicator", () => {
  const PAGE = { width: 390, height: 844 };
  const INDICATOR = 34;
  test.use({ viewport: PAGE, hasTouch: true, isMobile: async ({ browserName }, use) => use(browserName !== 'firefox') });
  test.skip(({ browserName }) => browserName !== 'chromium', 'CDP sets the safe-area insets');

  for (const t of [
    { theme: 'Solarized Light', ground: ROWS_ON ? '#000000' : '#fdf6e3', program: DARK },
    { theme: 'Tokyo Night', ground: ROWS_ON ? '#000000' : '#1a1b26', program: LIGHT },
  ]) {
    test(`${t.theme}: from the last row to the end of the page and below it is the terminal's, and no row is there`, async ({ page }) => {
      const cdp = await page.context().newCDPSession(page);
      // (Not in Playwright's CDP types.)
      await (cdp.send as (m: string, p: object) => Promise<unknown>)('Emulation.setSafeAreaInsetsOverride', { insets: { bottom: INDICATOR } });
      await signIn(page);
      await setTheme(page, t.theme);
      await open(page, RES.termA);
      const f = await resourceFrame(page, RES.termA);
      await expect(f.locator('.lem-test-rows')).toContainText('$');
      const { box, rows } = await shown(f);
      const pane = await paneOf(f);
      const end = pane.y + box.top + box.height;
      expect(end, 'the last row is clear of the indicator').toBeLessThanOrEqual(PAGE.height - INDICATOR);
      expect(end, 'and no row is missing above it').toBeGreaterThan(PAGE.height - INDICATOR - 4 - box.height / rows);
      const strip = { x: 0, y: Math.ceil(end), width: PAGE.width, height: PAGE.height - Math.ceil(end) };
      const looks = (message: string, colour: string) =>
        expect.poll(() => coloursIn(page, strip, { all: { ...strip, y: 0 } }), { message }).toEqual({ all: [colour] });
      await hostPrint(RES.termA, '\x1b[2J\x1b[2;2H$ ');
      await looks('a shell', t.ground);
      await hostPrint(RES.termA, NO_CURSOR + ALTERNATE + paint(rows, t.program));
      await looks('a program with a background of its own', t.program);
      await hostPrint(RES.termA, paint(rows, t.program, BAR));
      await looks('its bar in the last row', BAR);
      // The part below the page, brought into sight.
      await page.evaluate(() => { document.querySelector<HTMLElement>('#root > div')!.style.transform = 'translateY(-120px)'; });
      await looks('and below the page', BAR);
    });
  }
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: async ({ browserName }, use) => use(browserName !== 'firefox') });

  // Safari on an iPhone cuts the terminal where the document ends.
  test('the document is as long as the terminal, and does not scroll', async ({ page }) => {
    await signIn(page);
    await open(page, RES.termA);
    const pane = await paneOf(await resourceFrame(page, RES.termA));
    expect(pane.y + pane.height, 'it reaches below the page').toBeGreaterThan(844 + 100);
    expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBeGreaterThanOrEqual(pane.y + pane.height);
    await page.evaluate(() => scrollTo(0, 100));
    await expect.poll(() => page.evaluate(() => scrollY)).toBe(0);
  });
});

test.describe("the colour under Safari's toolbar", () => {
  const PHONE = { width: 390, height: 844 };
  test.use({ viewport: PHONE, hasTouch: true, isMobile: async ({ browserName }, use) => use(browserName !== 'firefox') });
  test.afterEach(() => agent.off());

  const INK = 'rgb(26, 27, 38)';
  const SOLARIZED = 'rgb(253, 246, 227)';
  const PAGE = 'rgb(252, 251, 247)';

  test('is the terminal\'s, follows its theme and its view, and is no other page\'s', async ({ page }) => {
    await agent.on();
    await signIn(page);
    await setTheme(page, 'Tokyo Night');
    await open(page, RES.termA);
    const f = await resourceFrame(page, RES.termA);
    await expect(f.locator('.lem-test-rows')).toContainText('$');
    await expect.poll(() => taken(page)).toBe(INK);
    await agent.session();
    await agent.say(...STORY);
    await layoutButton(f, 'Agent').click();
    await expect.poll(() => taken(page), { message: 'the Agent view' }).toBe(PAGE);
    await layoutButton(f, 'Terminal').click();
    await expect.poll(() => taken(page), { message: 'the terminal again' }).toBe(INK);
    await page.setViewportSize({ width: PHONE.height, height: PHONE.width });
    await page.setViewportSize(PHONE);
    await expect.poll(() => taken(page), { message: 'turned on its side and back' }).toBe(INK);
    await safariKeyboard(page, 500);
    await safariKeyboard(page, null);
    await expect.poll(() => taken(page), { message: 'after the keyboard' }).toBe(INK);
    await setTheme(page, 'Solarized Light');
    await expect.poll(() => taken(page), { message: 'another theme' }).toBe(SOLARIZED);
    await go(page, '/settings/appearance');
    await expect.poll(() => taken(page), { message: 'a page of the dashboard' }).toBe('the page');
  });

  test('is the terminal\'s for a guest too, whose ring reaches the end of the page', async ({ page }) => {
    await signIn(page);
    await setTheme(page, 'Tokyo Night');
    await openAsViewer(page);
    await expect(page.getByTestId('share-ring')).toBeVisible();
    await expect.poll(() => taken(page)).toBe(INK);
  });

  test('takes nothing from the terminal: not a row, a pixel or a press', async ({ page }) => {
    await signIn(page);
    await setTheme(page, 'Tokyo Night');
    await open(page, RES.termA);
    const f = await resourceFrame(page, RES.termA);
    await expect(f.locator('.lem-test-rows')).toContainText('$');
    const { cols, rows } = await shown(f);
    await hostPrint(RES.termA, NO_CURSOR + ALTERNATE + paint(rows, DARK));
    const strip = { x: 0, y: PHONE.height - 20, width: PHONE.width, height: 20 };
    await expect.poll(() => coloursIn(page, strip, { all: { ...strip, y: 0 } })).toEqual({ all: [DARK] });
    expect(await page.evaluate(() => document.elementFromPoint(innerWidth / 2, innerHeight - 4)?.tagName)).toBe('IFRAME');
    await page.getByTestId('toolbar-colour').evaluate((e) => e.remove());
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    expect(await shown(f), 'the same without it').toMatchObject({ cols, rows });
  });
});

test('a colour a program names is drawn as a colour, whatever it sends', { tag: '@security' }, async ({ page }) => {
  test.skip(ROWS_ON, 'the fake host draws the rows, and reads no OSC 11');
  await signIn(page);
  await setTheme(page, 'Solarized Light');
  await open(page, RES.termA);
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  const drawn = () => f.locator('.lem-edges').evaluate((e) => (e as HTMLElement).style.background);
  await hostPrint(RES.termA, '\x1b[2J\x1b[2;2H\x1b]11;rgb:0a/0b/0c\x07$ ');
  await expect.poll(drawn).toContain('rgb(10, 11, 12)');
  const was = await drawn();
  await hostPrint(RES.termA, '\x1b]11;url(https://out.test/x)\x07\x1b]11;red\x07\x1b[3;2Hsent');
  await expect(f.locator('.lem-test-rows')).toContainText('sent');
  expect(await drawn()).toBe(was);
  expect(was.replace(/rgb\(10, 11, 12\)/g, ''), 'the one colour, and lengths').not.toMatch(/rgb|#|url|var/);
});

test('round a guest\'s grid, which is not the pane\'s, no edge is drawn', async ({ page }) => {
  await openAsViewer(page);
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('body')).toHaveClass(/lem-view/);
  await expect(f.locator('.lem-edges')).toBeHidden();
});

test('the page is told nothing of the colours at the edges', { tag: '@security' }, async ({ page }) => {
  await page.addInitScript(() => {
    if (window.top !== window) return;
    const w = window as unknown as { __said: string[] };
    w.__said = [];
    window.addEventListener('message', (e) => w.__said.push(JSON.stringify(e.data)));
  });
  await signIn(page);
  await open(page, RES.termA);
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  const { rows } = await shown(f);
  const drawn = () => f.locator('.lem-edges').evaluate((e) => (e as HTMLElement).style.background);
  await hostPrint(RES.termA, NO_CURSOR + ALTERNATE);
  for (const [hex, rgb] of [['#1b5e3a', 'rgb(27, 94, 58)'], ['#7a2c91', 'rgb(122, 44, 145)']] as const) {
    await hostPrint(RES.termA, paint(rows, hex));
    await expect.poll(drawn).toContain(rgb);
  }
  // The page keeps the last screen, sealed, a while after it changed.
  if (!ROWS_ON) await expect.poll(async () => (await said(page)).some((m) => m.t === 'screen_keep')).toBe(true);
  const all = await said(page);
  // docs/protocol/messages.md, what a terminal's frame may say to the page.
  const known = [
    'ready', 'fp', 'answer', 'ice', 'state', 'pong', 'timings', 'content', 'kept', 'screen_keep', 'view_size', 'stream_end', 'copy_ask', 'copy_supported',
    'open_ask', 'open_gone', 'open_returned', 'link', 'keys', 'focus_out', 'title', 'bell', 'status', 'agent', 'agent_setup', 'agent_started',
  ];
  expect(all.filter((m) => !known.includes(String(m.t)))).toEqual([]);
  expect(all.filter((m) => /1b5e3a|7a2c91|27, ?94, ?58|122, ?44, ?145|27;94;58|122;44;145|1793594|8006801/i.test(JSON.stringify(m)))).toEqual([]);
});

const said = (page: Page) => page.evaluate(() => (window as unknown as { __said: string[] }).__said.map((m) => JSON.parse(m) as Record<string, unknown>));

test.describe('on a phone, below the page', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: async ({ browserName }, use) => use(browserName !== 'firefox') });
  const THEME = '#1a1b26';
  test.afterEach(() => agent.off());

  /** What the frame shows below its pane, the whole page moved up to bring it into sight. */
  async function below(page: Page): Promise<string[]> {
    const strip = { x: 0, y: 844 - 100, width: 390, height: 100 };
    await page.evaluate(() => { document.querySelector<HTMLElement>('#root > div')!.style.transform = 'translateY(-120px)'; });
    const { all } = await coloursIn(page, strip, { all: { ...strip, y: 0 } });
    await page.evaluate(() => { document.querySelector<HTMLElement>('#root > div')!.style.transform = ''; });
    return all as string[];
  }
  const themed = async (page: Page): Promise<Frame> => {
    await signIn(page);
    await setTheme(page, 'Tokyo Night');
    await open(page, RES.termA);
    const f = await resourceFrame(page, RES.termA);
    await expect(f.locator('.lem-test-rows')).toContainText('$');
    return f;
  };

  test('the Agent view goes on in its own colour', async ({ page }) => {
    await agent.on();
    const f = await themed(page);
    await agent.session();
    await agent.say(...STORY);
    await layoutButton(f, 'Agent').click();
    await expect(view(f)).toBeVisible();
    await expect.poll(() => below(page)).toEqual(['#fcfbf7']);
    // The question is the terminal's to show, and the bar that says so ends the pane.
    await agent.say(state('waiting', { waiting_for: 'permission' }));
    await expect(f.locator('.lem-agent-under')).toBeVisible();
    await expect.poll(() => below(page), { message: 'and the bar of a question in its' }).toEqual(['#f6f4ee']);
    await agent.say(state('busy'));
    await expect(f.locator('.lem-agent-ask')).toBeHidden();
    await layoutButton(f, 'Terminal').click();
    await expect.poll(() => below(page), { message: 'and the terminal in its' }).toEqual([ROWS_ON ? '#000000' : THEME]);
  });

  test('the Files panel and a file go on in theirs', async ({ page }) => {
    const f = await themed(page);
    await activateFrame(page, f, { tap: true });
    // A program's colour, which is neither the panel's nor the file's.
    await hostPrint(RES.termA, ALTERNATE + paint((await shown(f)).rows, BAR));
    await paneItem(page, RES.termA, 'Files');
    await expect(f.locator('.lem-files')).toBeVisible();
    await expect.poll(() => below(page)).toEqual([THEME]);
    await f.locator('.lem-files-open', { hasText: 'README.md' }).tap();
    await expect(f.locator('.lem-viewer')).toBeVisible();
    await expect.poll(() => below(page)).toEqual(['#111111']);
    // On a wider screen the file lies on the terminal, which is dimmed to the end.
    await page.setViewportSize({ width: 700, height: 844 });
    await expect.poll(async () => (await below(page)).every((c) => c < BAR), { message: 'dimmed' }).toBe(true);
  });

  test('a bar at the end of the pane goes on in its own', async ({ page }) => {
    const f = await themed(page);
    for (const [bar, colour] of [['lem-start', '#2a2a2a'], ['lem-keybar', '#111111']] as const) {
      await f.evaluate((name) => {
        const el = document.createElement('div');
        el.className = name;
        el.id = 'rt-bar';
        document.body.append(el);
      }, bar);
      await expect.poll(() => below(page), { message: bar }).toEqual([colour]);
      await f.evaluate(() => document.getElementById('rt-bar')?.remove());
    }
  });

  test('round a guest\'s grid the pattern goes to the edges and on', async ({ page }) => {
    await signIn(page);
    await setTheme(page, 'Tokyo Night');
    await openAsViewer(page);
    const f = await resourceFrame(page, RES.termA);
    await expect(f.locator('body')).toHaveClass(/lem-view/);
    // At the very edge is the page's line for what is shared.
    await expect.poll(async () => {
      const pane = await visible(f);
      const { all } = await coloursIn(page, pane, { all: { x: 2, y: 2, width: 2, height: pane.height - 4 } });
      return [...(await below(page)), ...(all as string[])].filter((c) => !/^#(..)\1\1$/.test(c) || c > '#171717');
    }, { message: 'greys of the pattern alone' }).toEqual([]);
  });
});
