// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The terminal's appearance: chosen over a live terminal, which changes as it is chosen; its
// colours told to the machine and answered to a program that asks; a terminal opened in it from
// the first frame; the program told one size for a slider dragged; and from the dashboard's
// message nothing but checked values reach the frame.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { ROWS_ON } from '../lib/screen.ts';
import { HOST_API, RES, activateFrame, hostLog, open, originOf, resourceFrame, signIn, workspace } from '../lib/rt.ts';

test.skip(ROWS_ON, "the colours and fonts read here are xterm.js's");

const LOOK_KEY = 'lem.terminal.look.v1';
const SOLARIZED_LIGHT = { bg: '#fdf6e3', rgb: 'rgb(253, 246, 227)', osc: 'rgb:fdfd/f6f6/e3e3' };
const PAGE_FONTS = 'Menlo, Monaco, "DejaVu Sans Mono", monospace';

const snapshots = async (on: boolean) => {
  expect((await fetch(`${HOST_API}/snapshot?do=${on ? 'on' : 'off'}`)).status).toBe(200);
};

interface Seen {
  bg: string;
  font: string;
  weight: unknown;
  cursor: string;
}
const seen = (f: Frame): Promise<Seen> =>
  f.evaluate(() => {
    const t = (window as unknown as { __lemT: { term: { options: Record<string, unknown> } } }).__lemT.term.options;
    return {
      bg: String((t.theme as { background?: string } | undefined)?.background),
      font: String(t.fontFamily),
      weight: t.fontWeight,
      cursor: String(t.cursorStyle),
    };
  });

async function terminal(page: Page): Promise<Frame> {
  await signIn(page);
  await open(page, RES.termA);
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  return f;
}

async function appearance(page: Page) {
  await workspace(page).getByRole('button', { name: `More: ${RES.termA.label}`, exact: true }).click();
  await page.getByRole('menuitem', { name: 'Appearance' }).click();
  const panel = page.getByRole('dialog', { name: 'Appearance' });
  await expect(panel).toBeVisible();
  return panel;
}

/** Posts msgs to the frame from the dashboard's own window, as D does. */
async function post(f: Frame, msgs: unknown[]): Promise<void> {
  const origin = await originOf(RES.termA);
  const el = await f.frameElement();
  await el.evaluate(
    (iframe, { origin, msgs }) => {
      for (const m of msgs) (iframe as HTMLIFrameElement).contentWindow?.postMessage(m, origin);
    },
    { origin, msgs },
  );
}

test('a live terminal changes as a theme is chosen, Cancel puts it back, and the machine is told each', async ({ page }) => {
  await snapshots(true);
  try {
    const t0 = Date.now();
    const f = await terminal(page);
    const told = async () => (await hostLog('colours')).filter((l) => l.at >= t0 && l.terminal === RES.termA.id).map((l) => l.bg);
    await expect.poll(told, { message: 'the page did not tell its colours as the stream opened' }).toEqual(['000000']);
    expect((await seen(f)).bg).toBe('#000000');
    const panel = await appearance(page);
    await panel.getByLabel('Theme', { exact: true }).selectOption({ label: 'Solarized Light' });
    await expect.poll(async () => (await seen(f)).bg, { message: 'the terminal did not change as it was chosen' }).toBe(SOLARIZED_LIGHT.bg);
    expect(await f.evaluate(() => getComputedStyle(document.body).backgroundColor), 'the space round the grid is not the theme\'s').toBe(SOLARIZED_LIGHT.rgb);
    expect(await (await f.frameElement()).evaluate((e) => getComputedStyle(e as Element).backgroundColor)).toBe(SOLARIZED_LIGHT.rgb);
    await expect.poll(async () => (await told()).at(-1), { message: 'the machine was not told the new colours' }).toBe('fdf6e3');
    await panel.getByRole('button', { name: 'Cancel' }).click();
    await expect(panel).toBeHidden();
    await expect.poll(async () => (await seen(f)).bg, { message: 'Cancel did not put the look back' }).toBe('#000000');
    await expect.poll(async () => (await told()).at(-1)).toBe('000000');
    expect(await page.evaluate((k) => localStorage.getItem(k), LOOK_KEY), 'a cancelled preview was kept').toBeNull();
  } finally {
    await snapshots(false);
  }
});

test("a program's colour query is answered in the theme kept", async ({ page }) => {
  const f = await terminal(page);
  const panel = await appearance(page);
  await panel.getByLabel('Theme', { exact: true }).selectOption({ label: 'Solarized Light' });
  await panel.getByRole('button', { name: 'Save' }).click();
  await expect(panel).toBeHidden();
  await expect.poll(async () => (await seen(f)).bg).toBe(SOLARIZED_LIGHT.bg);
  await activateFrame(page, f);
  await f.locator('.xterm').click();
  const t0 = Date.now();
  await page.keyboard.type('reports\r');
  await expect(f.locator('.lem-test-rows')).toContainText('reports done');
  await expect
    .poll(async () => (await hostLog('stdin')).filter((l) => l.at >= t0 && l.terminal === RES.termA.id).map((l) => String(l.data)).join(''), {
      message: 'OSC 11 was not answered with the theme\'s background',
    })
    .toContain(`\x1b]11;${SOLARIZED_LIGHT.osc}`);
});

test('a terminal opens in the look kept, from its first frame', async ({ page, context }) => {
  // Every animation frame of the terminal's page, from its start: what shows is the grid where it
  // is not hidden, and otherwise the page's background, or through it the frame element's.
  await context.addInitScript(() => {
    if (location.pathname !== '/__bb/term') return;
    const samples: { shown: boolean; grid: string; body: string }[] = [];
    Object.defineProperty(window, '__lemLookSamples', { value: samples });
    const tick = () => {
      const t = document.getElementById('terminal');
      const v = document.querySelector('.xterm .xterm-scrollable-element');
      if (t !== null && document.body !== null) {
        samples.push({
          // With no grid yet, nothing is drawn: Firefox runs a frame before the stylesheet is there.
          shown: v !== null && getComputedStyle(t).opacity !== '0',
          grid: v === null ? '' : getComputedStyle(v).backgroundColor,
          body: getComputedStyle(document.body).backgroundColor,
        });
      }
      if (samples.length < 2000) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await signIn(page);
  await page.evaluate(({ k, v }) => localStorage.setItem(k, v), { k: LOOK_KEY, v: JSON.stringify({ theme: 'solarized-light' }) });
  await page.reload();
  await open(page, RES.termA);
  const f = await resourceFrame(page, RES.termA);
  expect(await (await f.frameElement()).evaluate((e) => getComputedStyle(e as Element).backgroundColor), "the frame's element is not the look's").toBe(SOLARIZED_LIGHT.rgb);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  const samples = await f.evaluate(() => (window as unknown as { __lemLookSamples: { shown: boolean; grid: string; body: string }[] }).__lemLookSamples);
  expect(samples.length).toBeGreaterThan(0);
  const transparent = 'rgba(0, 0, 0, 0)';
  const wrong = samples.filter((s) => (s.shown && s.grid !== SOLARIZED_LIGHT.rgb) || ![transparent, SOLARIZED_LIGHT.rgb].includes(s.body));
  expect(wrong, 'a frame showed other colours than the look kept').toEqual([]);
  expect(samples.some((s) => s.shown)).toBe(true);
});

test('a size dragged through many steps tells the program its size once', async ({ page }) => {
  const f = await terminal(page);
  const panel = await appearance(page);
  const size = panel.getByLabel('Size', { exact: true });
  await size.focus();
  const t0 = Date.now();
  for (let i = 0; i < 6; i++) await page.keyboard.press('ArrowRight');
  const resizes = async () => (await hostLog('resize')).filter((l) => l.at >= t0 && l.terminal === RES.termA.id);
  await expect.poll(async () => (await resizes()).length, { message: 'the new size was not told' }).toBeGreaterThan(0);
  await page.waitForTimeout(1500);
  expect((await resizes()).length, 'the program was told a size at each step').toBe(1);
  const cols = await f.evaluate(() => (window as unknown as { __lemT: { term: { cols: number } } }).__lemT.term.cols);
  expect((await resizes())[0]?.cols, 'the size told is not the grid measured again').toBe(cols);
  await panel.getByRole('button', { name: 'Cancel' }).click();
});

test('from the dashboard, a bad value changes nothing and a font name gets into no style', async ({ page }) => {
  const f = await terminal(page);
  const base = {
    bg: '#000000',
    fg: '#ffffff',
    cursor: '#ffffff',
    sel: '#ffffff4d',
    ansi: Array.from({ length: 16 }, () => '#808080'),
    lh: 100,
    weight: 400,
    pad: 4,
    shape: 'block',
  };
  const before = await seen(f);
  expect(before.font).toBe(PAGE_FONTS);
  const hostile = 'x", monospace; } .xterm { display: none } body { background: url(https://evil.test/x) } x { font-family: "';
  await post(f, [
    { v: 1, t: 'look', look: { ...base, bg: '#00ff00', font: hostile } },
    { v: 1, t: 'look', look: { ...base, bg: '#00ff00', font: 'Menlo;color:red' } },
    { v: 1, t: 'look', look: { ...base, bg: 'red' } },
    { v: 1, t: 'look', look: { ...base, bg: '#00ff00', fg: '#fff;}' } },
    { v: 1, t: 'look', look: { ...base, bg: '#00ff00', ansi: base.ansi.slice(1) } },
    { v: 1, t: 'look', look: { ...base, bg: '#00ff00', pad: 9999 } },
    { v: 1, t: 'look', look: { ...base, bg: '#00ff00', shape: 'blink' } },
    { v: 1, t: 'look', look: { ...base, bg: '#00ff00', css: 'x' } },
  ]);
  await page.waitForTimeout(800);
  expect(await seen(f), 'a bad look changed the terminal').toEqual(before);
  const styles = await f.evaluate(() =>
    [...document.querySelectorAll('style')].map((s) => s.textContent ?? '').concat([...document.querySelectorAll('[style]')].map((e) => e.getAttribute('style') ?? '')),
  );
  expect(styles.filter((s) => s.includes('evil') || s.includes('color:red')), 'the font name reached a style').toEqual([]);
  // The same channel takes a good one.
  await post(f, [{ v: 1, t: 'look', look: { ...base, bg: '#102030', font: 'Fira Code', shape: 'bar' } }]);
  await expect.poll(async () => (await seen(f)).bg).toBe('#102030');
  expect(await seen(f)).toMatchObject({ font: `"Fira Code", ${PAGE_FONTS}`, cursor: 'bar' });
});

test('a size set in the look goes before one pinched earlier; any other change keeps the pinched one', async ({ page, context }) => {
  // A size pinched before, as term.js keeps it in the terminal's own origin.
  await context.addInitScript(() => {
    if (location.pathname !== '/__bb/term' || sessionStorage.getItem('pinched') !== null) return;
    sessionStorage.setItem('pinched', '1');
    localStorage.setItem('lem.term.font.v1', '20');
  });
  const f = await terminal(page);
  const size = () => f.evaluate(() => (window as unknown as { __lemT: { term: { options: { fontSize: number } } } }).__lemT.term.options.fontSize);
  const kept = () => f.evaluate(() => localStorage.getItem('lem.term.font.v1'));
  expect(await size()).toBe(20);
  const look = {
    bg: '#102030',
    fg: '#ffffff',
    cursor: '#ffffff',
    sel: '#ffffff4d',
    ansi: Array.from({ length: 16 }, () => '#808080'),
    lh: 100,
    weight: 400,
    pad: 4,
    shape: 'block',
  };
  await post(f, [{ v: 1, t: 'look', look }]);
  await expect.poll(async () => (await seen(f)).bg).toBe('#102030');
  await page.waitForTimeout(600);
  expect(await size(), 'a change of colours dropped the pinched size').toBe(20);
  expect(await kept()).toBe('20');
  await post(f, [{ v: 1, t: 'look', look: { ...look, size: 12 } }]);
  await expect.poll(size, { message: 'the size set did not go before the pinched one' }).toBe(12);
  expect(await kept(), 'the pinched size was kept for the next opening').toBeNull();
});
