// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A program on the machine asks to open a web page. The dashboard asks the user in its own
// element, and only a press there opens it, at the address it shows. What a program prints asks
// nothing, and nobody but the terminal's owner, in the dashboard, is asked.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { shell } from '../lib/local-link.ts';
import { answers, askOpen, noTabs, offerOpens, openButton, question, questionWhole, returning, said, sayOpen } from '../lib/opens.ts';
import { RES, cpSaw, cpWire, hostLog, hostPrint, needle, open, paneHead, resourceFrame, setGlobalHooks, signIn, tab } from '../lib/rt.ts';
import { live, tabRt } from '../lib/tab-shell.ts';
import { openAsViewer } from '../lib/viewer.ts';

const ADDRESS = 'https://github.com/login/device';
const T = RES.termA;

test.beforeEach(() => offerOpens());
test.afterEach(() => offerOpens(false));

const ready = (page: Page) => expect(openButton(page)).toHaveAttribute('aria-disabled', 'false', { timeout: 10_000 });
const asked = async (t0: number) => (await hostLog('syn')).filter((l) => l.at >= t0 && l.type === 'open').length;

/** All a page keeps, names and values. */
const kept = (f: Page | Frame) =>
  f.evaluate(async () => {
    const out: unknown[] = [{ ...localStorage }, { ...sessionStorage }, document.cookie, document.title, location.href, history.state, window.name];
    for (const name of await caches.keys()) out.push([name, (await (await caches.open(name)).keys()).map((r) => r.url)]);
    for (const { name } of await indexedDB.databases()) {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const r = indexedDB.open(name ?? '');
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      });
      for (const s of db.objectStoreNames)
        out.push(
          await new Promise((resolve, reject) => {
            const r = db.transaction(s).objectStore(s).getAll();
            r.onsuccess = () => resolve([s, r.result]);
            r.onerror = () => reject(r.error);
          }),
        );
      db.close();
    }
    return JSON.stringify(out);
  });

test('the question shows the whole address, a press before it is ready opens nothing, and then exactly that is opened; the address stays in the page', async ({ page }) => {
  const token = needle();
  const address = `${ADDRESS}?user_code=${token}#${token}`;
  const logged: string[] = [];
  page.on('console', (m) => logged.push(m.text()));
  const t0 = Date.now();
  const f = await shell(page);
  const opened = await noTabs(page);
  const id = await askOpen(T, address);
  await expect(page.getByTestId('open-host')).toHaveText('Open github.com?');
  await expect(question(page)).toContainText('From');
  await expect(page.getByTestId('open-address')).toHaveText(address);
  await expect.poll(() => answers(id)).toEqual(['shown']);
  await openButton(page).click({ force: true });
  expect(await opened(), 'opened before it was ready').toEqual([]);
  // Another program's ask changes nothing under the finger.
  const other = await askOpen(T, 'https://evil.test/');
  await expect.poll(() => answers(other)).toEqual(['refused']);
  await ready(page);
  await openButton(page).click();
  expect(await opened()).toEqual([[address, '_blank', 'noopener,noreferrer']]);
  await expect(question(page)).toHaveCount(0);
  await expect.poll(() => answers(id)).toEqual(['shown', 'closed']);

  expect(await cpSaw(t0, [token]), 'the address reached the control plane').toEqual([]);
  expect(await kept(page), 'the dashboard kept the address').not.toContain(token);
  expect(await kept(f), 'the terminal page kept the address').not.toContain(token);
  expect(logged.join('\n'), 'the address was logged').not.toContain(token);
});

test('a sign-in that returns to the machine: the address it ended on goes to the engine alone, and the question once the program has it', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const code = needle();
  const back = 'http://localhost:54545/callback';
  const logged: string[] = [];
  page.on('console', (m) => logged.push(m.text()));
  const t0 = Date.now();
  const f = await shell(page);
  const opened = await noTabs(page);
  const address = `https://id.test/authorize?redirect_uri=${encodeURIComponent(back)}`;
  const id = await askOpen(T, address);
  await ready(page);
  await openButton(page).click();
  expect(await opened()).toEqual([[address, '_blank', 'noopener,noreferrer']]);
  const field = page.getByLabel('Paste the address the sign-in ended on');
  const finish = page.getByRole('button', { name: 'Finish' });
  await field.fill(`http://localhost:9999/callback?code=${code}`);
  await expect(page.getByRole('alert').filter({ hasText: 'This sign-in ends on' })).toHaveText(`This sign-in ends on ${back}`);
  await questionWhole(page, returning(page));
  await finish.click({ force: true });
  await field.fill(`${back}?code=${code}#`);
  await finish.click();
  await expect.poll(() => answers(id)).toEqual(['shown', `return ${back}?code=${code}`]);
  await sayOpen(T, `${JSON.stringify({ id, returned: false })}\n`);
  await expect(returning(page)).toContainText('The program did not take it. Start the sign-in again.');
  await finish.click();
  await expect.poll(async () => (await answers(id)).length).toBe(3);
  await sayOpen(T, `${JSON.stringify({ id, returned: true })}\n`);
  await expect(returning(page)).toHaveCount(0);
  await expect.poll(async () => (await answers(id)).at(-1)).toBe('closed');

  expect(await cpSaw(t0, [code]), 'the code reached the control plane').toEqual([]);
  expect(await kept(page), 'the dashboard kept the code').not.toContain(code);
  expect(await kept(f), 'the terminal page kept the code').not.toContain(code);
  expect(logged.join('\n'), 'the code was logged').not.toContain(code);
});

test('the site of a sign-in is cut in its middle, and never in the part that says whose it is', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await shell(page);
  await noTabs(page);
  const end = `${'e'.repeat(60)}.a.airflow.cn-north-1.on.amazonwebservices.com.cn`;
  await askOpen(T, `https://bank.example.${'login.'.repeat(15)}${end}/?redirect_uri=http://localhost:54545/callback`);
  await ready(page);
  await openButton(page).click();
  const parts = page.getByTestId('open-return-site').locator('span');
  const cut = (n: number) => parts.nth(n).evaluate((e) => e.scrollWidth > e.clientWidth && getComputedStyle(e).textOverflow === 'ellipsis');
  await expect(parts.nth(2)).toHaveText(end);
  expect(await cut(1), 'the start is whole').toBe(true);
  expect((await parts.nth(1).boundingBox())!.width).toBeGreaterThan(10);
  expect(await parts.nth(2).evaluate((e) => [e.scrollWidth > e.clientWidth, e.scrollHeight > e.clientHeight, getComputedStyle(e).textOverflow])).toEqual([false, false, 'clip']);
  await questionWhole(page, returning(page));
});

for (const host of [`${'a'.repeat(33)}notbank.example`, `login.${'a'.repeat(27)}.not-bank.example`])
  test(`no line of the site of a sign-in starts inside a name: ${host}`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await shell(page);
    await noTabs(page);
    await askOpen(T, `https://${host}/?redirect_uri=http://localhost:54545/callback`);
    await ready(page);
    await openButton(page).click();
    const site = page.getByTestId('open-return-site');
    await expect(site).toHaveText(`Sign-in at ${host}`);
    const wide = () => site.evaluate((p) => p.clientWidth);
    const beside = 320 - (await wide());
    // In steps narrower than a letter, so that a line could end at each.
    for (let width = 320; width <= 390; width += 4) {
      await page.setViewportSize({ width, height: 640 });
      // WebKit lays the pane out some time after the page has its new width.
      await expect.poll(wide).toBe(width - beside);
      const lines = await site.evaluate((p) => {
        const out: { top: number; text: string }[] = [];
        const walk = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
        for (let n = walk.nextNode(); n !== null; n = walk.nextNode())
          for (let i = 0; i < (n.nodeValue ?? '').length; i++) {
            const r = document.createRange();
            r.setStart(n, i);
            r.setEnd(n, i + 1);
            const { top } = r.getBoundingClientRect();
            const last = out.at(-1);
            if (last !== undefined && Math.abs(last.top - top) < 4) last.text += n.nodeValue![i];
            else out.push({ top, text: n.nodeValue![i]! });
          }
        return out.map((l) => l.text);
      });
      expect(lines.length, `one line at ${width} px`).toBeGreaterThan(1);
      expect(lines.filter((l) => l.startsWith('bank.example')), `at ${width} px`).toEqual([]);
    }
    await questionWhole(page, returning(page));
  });

test('nothing a program prints asks', async ({ page }) => {
  const f = await shell(page);
  const opened = await noTabs(page);
  const line = JSON.stringify({ id: '0'.repeat(32), url: ADDRESS });
  const b64 = Buffer.from(ADDRESS).toString('base64');
  for (const s of [
    `\x1b]5525;${ADDRESS}\x07`,
    `\x1b]5525;open;${ADDRESS}\x1b\\`,
    `\x1b]1337;OpenURL=:${b64}\x07`,
    `\x1b]1337;OpenURL=${ADDRESS}\x1b\\`,
    `\x1b]7337;open;${ADDRESS}\x07`,
    `\x1b]9;4;${ADDRESS}\x07`,
    `\x1b]777;open-url;${ADDRESS}\x07`,
    `\x1b]8;;${ADDRESS}\x07link\x1b]8;;\x07`,
    `\x1bP${line}\x1b\\`,
    `\x1b_open;${ADDRESS}\x1b\\`,
    `${line}\r\n`,
  ])
    await hostPrint(T, s);
  await hostPrint(T, '\r\nall printed\r\n');
  await expect(f.locator('.lem-test-rows')).toContainText('all printed');
  // The stream works: this one asks.
  const id = await askOpen(T, 'https://real.test/');
  await expect(page.getByTestId('open-address')).toHaveText('https://real.test/');
  await expect.poll(said, { message: 'something printed was asked about too' }).toEqual([{ id, state: 'shown' }]);
  expect(await opened()).toEqual([]);
});

test('on a phone the whole host is in view, in the letters it is opened by', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await shell(page);
  const long = `github.com.${'login-device-session.'.repeat(9)}evil.test`;
  for (const [url, host, href] of [
    ['https://xn--githb-hze.com/login', 'xn--githb-hze.com', 'https://xn--githb-hze.com/login'],
    ['https://a.test/\u202emoc.buhtig//:sptth#\u2067x', 'a.test', 'https://a.test/%E2%80%AEmoc.buhtig//:sptth#%E2%81%A7x'],
    [`https://${long}:8443/`, `${long}:8443`, `https://${long}:8443/`],
  ] as const) {
    await askOpen(T, url);
    await expect(page.getByTestId('open-host')).toHaveText(`Open ${host}?`);
    await expect(page.getByTestId('open-address')).toHaveText(href);
    await questionWhole(page);
    await ready(page);
    await noTabs(page);
    await openButton(page).click();
    await expect(question(page)).toHaveCount(0);
  }
});

test('a host the browser reads as another is refused, and a question goes when its ask is withdrawn', async ({ page }) => {
  await shell(page);
  for (const url of ['http://2130706433:8080/', 'http://%6cocalhost:8080/', 'https://gith\u0443b.com/']) {
    const id = await askOpen(T, url);
    await expect.poll(() => answers(id)).toEqual(['refused']);
  }
  const id = await askOpen(T, ADDRESS);
  await expect(question(page)).toBeVisible();
  await sayOpen(T, `${JSON.stringify({ id, url: '' })}\n`);
  await expect(question(page)).toHaveCount(0);
  expect(await answers(id)).toEqual(['shown']);
});

test('an app of the machine is asked about too, a bare port with its app included', async ({ page }) => {
  await shell(page);
  const opened = await noTabs(page);
  const id = await askOpen(T, 'http://localhost:8080');
  await expect(page.getByTestId('link-address')).toHaveText('localhost:8080/');
  await expect.poll(() => answers(id)).toEqual(['shown']);
  await expect(tab(page, RES.a1)).toHaveCount(0);
  const go = page.locator('[data-arm="link-open"]');
  await expect(go).toHaveAttribute('aria-disabled', 'false', { timeout: 10_000 });
  await expect(tab(page, RES.a1)).toHaveCount(0);
  await go.click();
  await expect(tab(page, RES.a1)).toHaveCount(1, { timeout: 15_000 });
  await expect.poll(() => answers(id)).toEqual(['shown', 'closed']);
  expect(await opened()).toEqual([]);
});

test('a port of the machine with no app: the control plane and the machine hear nothing of it before the press', async ({ page }) => {
  await shell(page);
  const t0 = Date.now();
  const id = await askOpen(T, 'http://localhost:5173/');
  await expect(page.getByTestId('link-address')).toHaveText('localhost:5173/');
  await expect.poll(() => answers(id)).toEqual(['shown']);
  await expect(page.locator('[data-arm="link-open"]')).toHaveAttribute('aria-disabled', 'false', { timeout: 10_000 });
  expect((await cpWire(t0)).filter((w) => /\/v1\/(secrets|operations)|app_discover/.test(w.text)).map((w) => w.text)).toEqual([]);
});

test('in a workspace that is not shown the question waits under its mark, and is ready only once it was seen', async ({ page }) => {
  await signIn(page);
  await open(page, T);
  await open(page, RES.a1);
  const opened = await noTabs(page);
  // Longer than its box, which has no height while hidden: its end has not been seen.
  const id = await askOpen(T, `${ADDRESS}?${'k9'.repeat(2000)}`);
  await expect.poll(() => answers(id)).toEqual(['shown']);
  await expect(question(page)).toBeHidden();
  const away = page.locator('[data-ws-entry]').getByRole('button', { name: /, needs you$/ });
  await expect(away).toHaveCount(1);
  const longer = () => page.waitForTimeout(2500); // wait-ok: longer than the button takes to be ready, which nothing on the page marks
  await longer();
  await away.click();
  await expect(question(page)).toBeVisible();
  await longer();
  await openButton(page).click({ force: true });
  expect(await opened(), 'ready before it was seen').toEqual([]);
  await page.getByTestId('open-address').evaluate((a) => a.scrollTo(0, a.scrollHeight));
  await ready(page);
  await openButton(page).click();
  expect(await opened()).toHaveLength(1);
});

test('a flood of asks puts up one question, and the terminal still answers', async ({ page }) => {
  const f = await shell(page);
  const line = (n: number) => `${JSON.stringify({ id: `f${String(n).padStart(31, '0')}`, url: `https://a.test/${n}` })}\n`;
  await expect.poll(() => sayOpen(T, '')).toBe(1);
  await sayOpen(T, Array.from({ length: 1000 }, (_, n) => line(n)).join(''));
  await expect(page.getByTestId('open-address')).toHaveText('https://a.test/0');
  await expect.poll(async () => (await said()).length, { timeout: 20_000 }).toBe(1000);
  expect((await said()).map((a) => a.state).filter((s) => s !== 'refused')).toEqual(['shown']);
  await f.locator('.xterm').click();
  const t0 = Date.now();
  await page.keyboard.type('still here');
  await expect.poll(async () => (await hostLog('stdin')).filter((l) => l.at >= t0).map((l) => String(l.data)).join('')).toContain('still here');
});

test('a guest who can type is asked nothing, whatever the machine sends', async ({ page }) => {
  await openAsViewer(page, { typist: true });
  // An engine offers a guest no stream; this one does, and asks.
  const id = await askOpen(T, ADDRESS);
  const f = await resourceFrame(page, T);
  await hostPrint(T, '\r\nasked by now\r\n');
  await expect(f.locator('.lem-test-rows')).toContainText('asked by now');
  await expect(question(page)).toHaveCount(0);
  expect(await answers(id)).toEqual([]);
});

test('a guest who watches opens no stream', async ({ page }) => {
  const t0 = Date.now();
  await openAsViewer(page);
  const f = await resourceFrame(page, T);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  expect(await asked(t0)).toBe(0);
});

test('a terminal in a tab of its own opens no stream', async ({ page, context }) => {
  await setGlobalHooks(['own-tab', 'lem-shell']);
  await tabRt('reset');
  try {
    const t0 = Date.now();
    await signIn(page);
    await open(page, T);
    await expect.poll(() => asked(t0), { message: 'the owner, in the dashboard' }).toBe(1);
    const popup = context.waitForEvent('page');
    await paneHead(page, T).getByRole('button', { name: 'Open in its own tab' }).click();
    const p = await popup;
    await live(p);
    await expect.poll(() => p.frames().some((x) => x.url().includes('/__bb/term'))).toBe(true);
    const f = p.frames().find((x) => x.url().includes('/__bb/term')) as Frame;
    await expect(f.locator('.lem-test-rows')).toContainText('$');
    expect(await asked(t0)).toBe(1);
  } finally {
    await setGlobalHooks([]);
  }
});

test('an engine that does not offer the stream is not asked for it', async ({ page }) => {
  await offerOpens(false);
  const t0 = Date.now();
  await shell(page);
  expect(await asked(t0)).toBe(0);
});
