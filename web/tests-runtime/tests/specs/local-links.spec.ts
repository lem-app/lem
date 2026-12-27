// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A link to the machine itself in a terminal (localhost:PORT, bare or with http://), pressed with
// Ctrl (Cmd on a Mac) or tapped: the machine's app for that port opens beside the terminal, and
// with none the dashboard asks, once, before it makes one. A link that names a page of the app
// always asks first, with the whole address. A plain click opens nothing.

import { expect, test } from '../lib/fixtures.ts';
import { addressWhole, ask, oneRow, pressArmed, shell } from '../lib/local-link.ts';
import { RES, activateFrame, contentFrame, cpSaw, hostLog, hostPrint, needle, open, resourceFrame, signIn, tab } from '../lib/rt.ts';
import { clickText } from '../lib/term-hook.ts';
import { Finger, cellOf } from '../lib/touch.ts';

test('a pressed localhost link to a bare port opens the machine’s app for that port beside the terminal', async ({ page }) => {
  const f = await shell(page);
  await hostPrint(RES.termA, '\r\n  Local:   localhost:8080\r\n');
  await expect(f.locator('.lem-test-rows')).toContainText('localhost:8080');
  // A plain click is the terminal's: nothing opens.
  await clickText(f, 'localhost:8080');
  await page.waitForTimeout(500); // wait-ok: proves a plain click opens nothing, which no event marks
  await expect(tab(page, RES.a1)).toHaveCount(0);
  await clickText(f, 'localhost:8080', { mod: 'Control' });
  await expect(tab(page, RES.a1)).toHaveCount(1, { timeout: 15_000 });
  await contentFrame(page, RES.a1);
  await expect(ask(page)).toHaveCount(0);
});

// Tokens no other request carries, new for each test, so what the control plane was told can be
// searched for them.
let PAGE = { path: '', query: '', hash: '' };
let NEEDLES: string[] = [];
let WHOLE = '';
test.beforeEach(() => {
  NEEDLES = [needle(), needle(), needle()];
  PAGE = { path: `/setup-${NEEDLES[0]}`, query: `?token=${NEEDLES[1]}`, hash: `#step-${NEEDLES[2]}` };
  WHOLE = `localhost:8080${PAGE.path}${PAGE.query}${PAGE.hash}`;
});

async function upstreamPaths(since: number): Promise<unknown[]> {
  return (await hostLog('upstream')).filter((l) => l.at >= since && l.app === RES.a1.id).map((l) => l.path);
}

test('a link to a page of an app asks with the whole address; the app opens there on the armed click, and the control plane never learns it', async ({ page }) => {
  const t0 = Date.now();
  const f = await shell(page);
  await hostPrint(RES.termA, `\r\n  Setup: http://${WHOLE}\r\n`);
  await expect(f.locator('.lem-test-rows')).toContainText(WHOLE);
  await clickText(f, 'localhost:8080/setup', { mod: 'Control' });
  await expect(ask(page)).toBeVisible();
  await expect(page.getByTestId('link-address')).toHaveText(WHOLE);
  await addressWhole(page);
  // Nothing opens before the click.
  await expect(tab(page, RES.a1)).toHaveCount(0);
  await pressArmed(page);
  await expect(tab(page, RES.a1)).toHaveCount(1, { timeout: 15_000 });
  const c = await contentFrame(page, RES.a1);
  await expect.poll(() => upstreamPaths(t0), { timeout: 20_000 }).toContain(`${PAGE.path}${PAGE.query}`);
  await expect.poll(() => c.evaluate(() => location.pathname + location.search + location.hash).catch(() => null)).toBe(`${PAGE.path}${PAGE.query}${PAGE.hash}`);
  // Not in a permit request, the stored layout, a log line or an error report.
  expect(await cpSaw(t0, NEEDLES), 'the page reached the control plane').toEqual([]);
});

for (const told of [true, false]) {
  test(`a link to a page of an app that is open${told ? '' : ', in a frame the browser never tells of its worker,'} asks too; the pane goes there only on the armed click`, async ({ page }) => {
    if (!told) {
      await page.addInitScript(() => {
        if (location.pathname === '/__bb/start') Object.defineProperty(ServiceWorkerContainer.prototype, 'controller', { get: () => null });
      });
    }
    await signIn(page);
    await open(page, RES.a1);
    const c = await contentFrame(page, RES.a1);
    await open(page, RES.termA);
    const f = await resourceFrame(page, RES.termA);
    await expect(f.locator('.lem-test-rows')).toContainText('$');
    await activateFrame(page, f);
    await f.locator('.xterm').click();
    const t0 = Date.now();
    await hostPrint(RES.termA, `\r\n  Setup: http://${WHOLE}\r\n`);
    await expect(f.locator('.lem-test-rows')).toContainText(WHOLE);
    await clickText(f, 'localhost:8080/setup', { mod: 'Control' });
    await expect(page.getByTestId('link-address')).toHaveText(WHOLE);
    // An early press, before the question is armed, sends nothing on.
    await page.locator('[data-arm="link-open"]').click({ force: true });
    await expect(ask(page)).toBeVisible();
    expect(await upstreamPaths(t0), 'the app went to the page before the armed click').toEqual([]);
    expect(await c.evaluate(() => location.pathname)).toBe('/');
    await pressArmed(page);
    await expect(ask(page)).toHaveCount(0);
    await expect.poll(() => upstreamPaths(t0), { timeout: 20_000 }).toContain(`${PAGE.path}${PAGE.query}`);
    await expect.poll(() => c.evaluate(() => location.pathname + location.search + location.hash).catch(() => null)).toBe(`${PAGE.path}${PAGE.query}${PAGE.hash}`);
    expect(await cpSaw(t0, NEEDLES), 'the page reached the control plane').toEqual([]);
  });
}

test('on a narrow screen the whole address of a page is in view, wrapped, with no sideways scroll', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const long = `localhost:8080/setup/${'w'.repeat(120)}?token=${'k9'.repeat(60)}#end-${'z'.repeat(40)}`;
  const f = await shell(page);
  await hostPrint(RES.termA, `\r\n  http://${long}\r\n`);
  await expect(f.locator('.lem-test-rows')).toContainText('localhost:8080/setup');
  await clickText(f, 'localhost:8080/setup', { mod: 'Control' });
  await expect(page.getByTestId('link-address')).toHaveText(long);
  await addressWhole(page);
});

test('an address too long for its box arms Open only once its end has been scrolled into view', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  // The tail is what a click must not take unseen.
  const tail = '?delete=1';
  const path = `/${'a'.repeat(700)}`;
  const long = `localhost:8080${path}${tail}`;
  const t0 = Date.now();
  const f = await shell(page);
  await hostPrint(RES.termA, `\r\n  http://${long}\r\n`);
  await expect(f.locator('.lem-test-rows')).toContainText('localhost:8080/aaa');
  await clickText(f, 'localhost:8080/aaa', { mod: 'Control' });
  const box = page.getByTestId('link-address');
  await expect(box).toHaveText(long);
  await expect(box).toHaveAttribute('data-seen', 'start');
  const open = page.locator('[data-arm="link-open"]');
  await page.waitForTimeout(2500); // wait-ok: longer than the arming wait, to show it never came
  await expect(open).toHaveAttribute('aria-disabled', 'true');
  // force: Playwright waits out aria-disabled; the click must land while it is.
  await open.click({ force: true });
  await expect(ask(page)).toBeVisible();
  await expect(tab(page, RES.a1)).toHaveCount(0);
  await box.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await expect(box).toHaveAttribute('data-seen', 'end');
  await pressArmed(page);
  await expect(tab(page, RES.a1)).toHaveCount(1, { timeout: 15_000 });
  await expect.poll(() => upstreamPaths(t0), { timeout: 20_000 }).toContain(`${path}${tail}`);
});

test('with no app on the port, the dashboard asks first and makes nothing on Cancel', async ({ page }) => {
  const f = await shell(page);
  await hostPrint(RES.termA, '\r\n  dev server on http://127.0.0.1:5173/\r\n');
  await expect(f.locator('.lem-test-rows')).toContainText('127.0.0.1:5173');
  await clickText(f, '127.0.0.1:5173', { mod: 'Control' });
  await expect(ask(page)).toContainText(/Add port 5173 on alpha as an app\?|Nothing is running on port 5173 on alpha\./);
  await oneRow(page);
  await ask(page).getByRole('button', { name: /^(Cancel|Dismiss)$/ }).click();
  await expect(ask(page)).toHaveCount(0);
});

test.describe('on a phone', () => {
  // Only CDP's touches are trusted, and the frame sends a link only for a trusted press.
  test.skip(({ browserName }) => browserName !== 'chromium', 'Chromium only: trusted touches come from CDP');
  test.use({ viewport: { width: 320, height: 640 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });

  test('a tapped localhost link asks once, in the dashboard, on one row', async ({ page, browserName }) => {
    const f = await shell(page, { tap: true });
    await hostPrint(RES.termA, '\r\n  localhost:5173\r\n');
    await expect(f.locator('.lem-test-rows')).toContainText('localhost:5173');
    const finger = await Finger.on(page, f, browserName);
    const at = await cellOf(f, 'localhost:5173', 3);
    await finger.fire('start', [at]);
    await finger.fire('end', [at]);
    await expect(ask(page)).toBeVisible({ timeout: 10_000 });
    // The frame's own question stays down: the dashboard's is the one.
    await expect(f.locator('.lem-link-offer')).toBeHidden();
    await oneRow(page);
  });
});
