// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import type { BrowserContext, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, contentFrame, hostLog, open, resourceFrame, setGlobalHooks, signIn, workspace } from '../lib/rt.ts';

const JAR = 'bitbang-cookies';
const COOKIES = '/__bitbang__/cookie-jar';
const ALIVE = '/__bitbang__/alive';
const HOUR = 60 * 60 * 1000;

const hint = (page: Page) => workspace(page).getByTestId('still-loading');
const sentSince = async (t: number) => (await hostLog('upstream')).filter((l) => l.at >= t && l.app === RES.a1.id).map((l) => String(l.cookie));

// The app left with a cookie of the browser's session and one that is to stay, last seen an hour ago.
async function left(page: Page): Promise<void> {
  await setGlobalHooks(['sw-sweep-fails']);
  await signIn(page);
  await open(page, RES.a1);
  const app = await contentFrame(page, RES.a1);
  await app.evaluate(() => {
    document.cookie = 'oldsess=1; path=/';
    document.cookie = 'keepc=1; path=/; max-age=100000';
  });
  const kept = (key: string) => app.evaluate(async ([c, k]) => (await (await caches.match(k, { cacheName: c }))?.text()) ?? '', [JAR, key] as const);
  await expect.poll(() => kept(COOKIES)).toContain('keepc');
  await expect.poll(() => kept(COOKIES)).toContain('oldsess');
  await expect.poll(() => kept(ALIVE)).not.toBe('');
  await app.evaluate(
    async ([c, key, ago]) => {
      const cache = await caches.open(c);
      const headers = (await cache.match(key))?.headers;
      await cache.put(key, new Response(String(Date.now() - ago), { headers }));
    },
    [JAR, ALIVE, HOUR] as const,
  );
}

const failSweeps = async (page: Page, fails: boolean) =>
  (await resourceFrame(page, RES.a1)).evaluate(
    async ([c, on]) => {
      const cache = await caches.open(c);
      if (on) await cache.put('/__rt/sweep-fails', new Response('1'));
      else await cache.delete('/__rt/sweep-fails');
    },
    [JAR, fails] as const,
  );

const appText = async (page: Page) => (await resourceFrame(page, RES.a1)).childFrames()[0]?.evaluate(() => document.body.innerText).catch(() => '') ?? '';

async function stopWorkers(context: BrowserContext, page: Page): Promise<void> {
  const cdp = await context.newCDPSession(page);
  const stopped = new Promise<void>((resolve) => {
    cdp.on('ServiceWorker.workerVersionUpdated', ({ versions }) => {
      if (versions.some((v) => v.status === 'activated' && v.runningStatus === 'stopped')) resolve();
    });
  });
  await cdp.send('ServiceWorker.enable');
  await cdp.send('ServiceWorker.stopAllWorkers');
  await stopped;
  await cdp.detach();
}

test.afterEach(() => setGlobalHooks([]));

test('when the last session’s cookies cannot be cleared the app is sent nothing, and the Reload that the pane shows tries again', { tag: '@security' }, async ({ page }) => {
  await left(page);
  await failSweeps(page, true);
  const t0 = Date.now();
  await page.reload();
  await expect(hint(page)).toBeVisible({ timeout: 7_000 });
  expect(await appText(page)).toContain('nothing was sent to the app');
  expect(await sentSince(t0)).toEqual([]);
  if (process.env.RT_SCREENS === '1')
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 800 });
      await page.screenshot({ path: `./results/screens/preview/cookies-not-cleared-${width}.png` });
    }
  await failSweeps(page, false);
  // Reload takes no press in its first half second.
  await expect(async () => {
    await hint(page).getByRole('button', { name: 'Reload' }).click({ timeout: 1_000 });
    await expect(hint(page)).toBeHidden({ timeout: 300 });
  }).toPass({ timeout: 10_000 });
  await expect.poll(() => appText(page), { timeout: 20_000 }).toContain(RES.a1.id);
  await expect(hint(page)).toBeHidden();
  const sent = await sentSince(t0);
  expect(sent[0]).toContain('keepc=1');
  expect(sent.join(' ')).not.toContain('oldsess');
});

test.describe('a worker the browser stopped', { tag: '@security' }, () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'only Chromium lets a test stop a worker');

  test('after a sweep that failed, it sends none of the old cookies when it starts again', async ({ page, context }) => {
    await left(page);
    await failSweeps(page, true);
    const t0 = Date.now();
    await page.reload();
    await expect(hint(page)).toBeVisible({ timeout: 7_000 });
    await failSweeps(page, false);
    await stopWorkers(context, page);
    const conn = await resourceFrame(page, RES.a1);
    await conn.evaluate(async () => (await navigator.serviceWorker.ready).active?.postMessage({ type: 'alive' }));
    await conn.evaluate(() => document.querySelector('iframe')?.contentWindow?.location.reload());
    await expect.poll(() => appText(page), { timeout: 20_000 }).toContain(RES.a1.id);
    const second = await context.newPage();
    await second.goto(page.url());
    await open(second, RES.a1);
    await expect.poll(() => appText(second), { timeout: 20_000 }).toContain(RES.a1.id);
    const sent = await sentSince(t0);
    expect(sent.length).toBeGreaterThan(1);
    expect(sent.join(' ')).not.toContain('oldsess');
  });

  test('with its page open all along, it keeps the session cookies, however long ago it was last seen', async ({ page, context }) => {
    await left(page);
    await stopWorkers(context, page);
    const t0 = Date.now();
    await (await resourceFrame(page, RES.a1)).evaluate(() => document.querySelector('iframe')?.contentWindow?.location.reload());
    await expect.poll(async () => (await sentSince(t0)).join(' '), { timeout: 20_000 }).toContain('oldsess=1');
  });
});
