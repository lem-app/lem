// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A Markdown file opens in the viewer as a document, and its source is a press away; JSON opens as
// it is stored and can be shown indented. The document is hostile: nothing in it runs, loads or
// navigates, and a link asks first. What the renderer makes of each piece of Markdown is tested in
// internal/control/web/test/markdown.test.mjs.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, activateFrame, contentFrame, hostLog, resourceFrame, tab, watchCsp } from '../lib/rt.ts';
import { ask, pressArmed, shell } from '../lib/local-link.ts';
import { barOneRow, print, viewer } from '../lib/file-viewer.ts';
import { clickText } from '../lib/term-hook.ts';

const doc = (f: Frame) => f.locator('.lem-viewer .lem-md');
const offer = (f: Frame) => f.locator('.lem-link-offer');

async function openDoc(page: Page, f: Frame, path: string) {
  await print(f, `\r\n${path}\r\n`, path);
  await clickText(f, path, { mod: 'Control' });
  await expect(viewer(f)).toHaveAttribute('data-kind', 'text');
}

test('a Markdown file opens rendered, its source is a press away, and a line asked for opens the source', async ({ page }) => {
  const f = await shell(page);
  await openDoc(page, f, './README.md');
  await expect(viewer(f)).toHaveAttribute('data-view', 'rendered');
  await expect(doc(f).locator('h1')).toHaveText('Checkout API');
  await expect(doc(f).locator('pre')).toContainText('npm run dev -- --port 5173');
  await expect(doc(f).locator('tbody tr')).toHaveCount(2);
  await expect(doc(f).locator('.lem-md-task')).toHaveCount(2);
  await barOneRow(f);
  await f.getByRole('button', { name: 'Source', exact: true }).click();
  await expect(f.locator('.lem-viewer-text')).toContainText('# Checkout API');
  await expect(doc(f)).toHaveCount(0);
  await f.getByRole('button', { name: 'Rendered', exact: true }).click();
  await expect(doc(f).locator('h1')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(viewer(f)).toBeHidden();

  await openDoc(page, f, './README.md:7');
  await expect(viewer(f)).toHaveAttribute('data-view', 'source');
  await expect(f.locator('.lem-viewer-mark')).toBeVisible();
  await page.keyboard.press('Escape');
  // A file with one view has no such button.
  await openDoc(page, f, 'src/app.ts:1');
  await expect(f.getByRole('button', { name: /^(Source|Rendered)$/ })).toHaveCount(0);
});

test('nothing in a hostile document runs, loads or navigates', async ({ page, context }) => {
  const csp = await watchCsp(context);
  const asked: string[] = [];
  context.on('request', (r) => asked.push(r.url()));
  const f = await shell(page);
  const url = f.url();
  await openDoc(page, f, './hostile.md');
  await expect(doc(f)).toContainText('<script>window.__planted = 1</script>');
  await expect(doc(f)).toContainText('pixel (https://evil.example/pixel.png)');
  await expect(doc(f)).toContainText('run (javascript:window.__planted=3)');
  await expect(doc(f)).toContainText('The end');
  const made = await doc(f).evaluate((el) => {
    const nodes = [...el.querySelectorAll('*')];
    let deep = 0;
    for (const n of nodes) {
      let d = 0;
      for (let p: Element | null = n; p !== null && p !== el; p = p.parentElement) d++;
      deep = Math.max(deep, d);
    }
    return {
      loads: nodes.filter((n) => n.matches('img, script, iframe, object, embed, svg, style, link, video, audio, source, base, form, input')).length,
      handlers: nodes.filter((n) => n.getAttributeNames().some((a) => a.startsWith('on') || ['href', 'src', 'style', 'srcset'].includes(a))).length,
      links: nodes.filter((n) => n.matches('a')).map((n) => (n as HTMLElement).title),
      planted: (window as unknown as { __planted?: number }).__planted,
      hidden: /[\u202a-\u202e\u2066-\u2069\x1b]/.test(el.textContent ?? ''),
      deep,
    };
  });
  expect(made).toMatchObject({ loads: 0, handlers: 0, hidden: false });
  expect(made.planted).toBeUndefined();
  expect(made.deep).toBeLessThan(40);
  expect(made.links).toEqual(['https://evil.example/login', expect.stringMatching(/^https:\/\/evil\.example\/%EF%BF%BDgnp\.exe$/)]);
  // The text says the bank; the question says where it goes, and nothing opens before the answer.
  const pages = context.pages().length;
  const link = doc(f).locator('a').first();
  await expect(link).toHaveText('https://bank.example');
  // A press no one made does not even ask.
  await link.evaluate((a) => (a as HTMLElement).click());
  await expect(offer(f)).toBeHidden();
  for (const mod of [[], ['ControlOrMeta'], ['Shift']] as ('ControlOrMeta' | 'Shift')[][]) {
    await link.click({ modifiers: mod });
    await expect(offer(f)).toContainText('https://evil.example/login');
    await offer(f).getByRole('button', { name: 'Cancel' }).click();
    await expect(offer(f)).toBeHidden();
  }
  await link.click({ button: 'middle' });
  // By the keyboard the question has the keys; Esc takes it away and leaves the document.
  await link.press('Enter');
  await expect(offer(f).getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(offer(f)).toBeHidden();
  await expect(viewer(f)).toBeVisible();
  expect(context.pages().length).toBe(pages);
  expect(f.url()).toBe(url);
  expect(asked.filter((u) => u.includes('evil.example'))).toEqual([]);
  expect(csp).toEqual([]);
  await page.keyboard.press('Escape');
  await expect(viewer(f)).toBeHidden();
});

test('a question is always whole: a long address keeps its host and both buttons in view, and a double click answers nothing', async ({
  page,
  context,
}) => {
  const f = await shell(page);
  await openDoc(page, f, './long-link.md');
  await doc(f).getByRole('link', { name: 'x', exact: true }).click();
  await expect(offer(f)).toBeVisible();
  const seen = await offer(f).evaluate((o) => {
    const inView = (r: DOMRect) => r.top >= 0 && r.bottom <= window.innerHeight;
    const target = o.querySelector('.lem-link-target') as HTMLElement;
    const start = document.createRange();
    start.setStart(target.firstChild as Text, 0);
    start.setEnd(target.firstChild as Text, 'https://evil.example/'.length);
    const box = (target.parentElement as HTMLElement).getBoundingClientRect();
    const host = start.getBoundingClientRect();
    return {
      whole: inView(o.getBoundingClientRect()),
      host: inView(host) && host.top >= box.top && host.bottom <= box.bottom,
      buttons: [...o.querySelectorAll('button')].map((b) => inView(b.getBoundingClientRect())),
    };
  });
  expect(seen).toEqual({ whole: true, host: true, buttons: [true, true] });
  await offer(f).getByRole('button', { name: 'Cancel' }).click();

  // The link lies where Open comes up, as a document can arrange it.
  const link = doc(f).getByRole('link', { name: 'short' });
  await link.click();
  const open = await offer(f).getByRole('button', { name: 'Open' }).boundingBox();
  const at = { x: (open?.x ?? 0) + (open?.width ?? 0) / 2, y: (open?.y ?? 0) + (open?.height ?? 0) / 2 };
  await offer(f).getByRole('button', { name: 'Cancel' }).click();
  const frame = await (await f.frameElement()).boundingBox();
  await link.evaluate((a, p) => {
    a.style.cssText = `position: fixed; left: ${p.x - 20}px; top: ${p.y - 10}px; width: 40px; height: 20px;`;
  }, { x: at.x - (frame?.x ?? 0), y: at.y - (frame?.y ?? 0) });
  const pages = context.pages().length;
  await page.mouse.dblclick(at.x, at.y);
  await expect(offer(f)).toBeVisible();
  await page.waitForTimeout(700);
  expect(context.pages().length).toBe(pages);
  // An answer given after it has been there for a moment is taken.
  const opened = context.waitForEvent('page');
  await page.mouse.click(at.x, at.y);
  await (await opened).close();
  await expect(offer(f)).toBeHidden();
});

test('the viewer keeps the keys when the view they were in goes', async ({ page }) => {
  const f = await shell(page);
  await openDoc(page, f, './README.md');
  await doc(f).getByRole('link', { name: 'guide' }).focus();
  await f.getByRole('button', { name: 'Source', exact: true }).click();
  await expect(f.locator('.lem-viewer-body')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(viewer(f)).toBeHidden();
});

test('a link to the machine asks as the terminal’s own do, and the keys stay out of the terminal', async ({ page }) => {
  const f = await shell(page);
  const t0 = Date.now();
  await openDoc(page, f, './README.md');
  await doc(f).getByRole('link', { name: 'the app' }).click();
  await expect(ask(page)).toBeVisible();
  await expect(offer(f)).toBeHidden();
  expect((await hostLog('stdin')).filter((l) => l.at >= t0)).toEqual([]);
});

// Longer than a pointer press vouches for a link, so only the key itself can.
const pressOver = (page: Page) => page.waitForTimeout(1100);

test('Enter on a link to the machine asks as a click does; a scripted, modified or held one does not', async ({ page }) => {
  const f = await shell(page);
  const t0 = Date.now();
  await openDoc(page, f, './README.md');
  const link = doc(f).getByRole('link', { name: 'the app' });
  const cancel = ask(page).getByRole('button', { name: /^(Cancel|Dismiss)$/ });
  const asksNot = async (why: string) => {
    await page.waitForTimeout(300);
    await expect(ask(page), why).toHaveCount(0);
    await expect(offer(f), why).toBeHidden();
  };
  await pressOver(page);
  // The link does not have the focus.
  await page.keyboard.press('Enter');
  await asksNot('Enter in the document');
  const scripted = (type: 'keydown' | 'keyup') =>
    link.evaluate((a, t) => {
      a.dispatchEvent(new KeyboardEvent(t, { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true } as KeyboardEventInit));
    }, type);
  await link.focus();
  await scripted('keydown');
  await scripted('keyup');
  await asksNot('a scripted Enter');
  for (const key of ['Space', 'Shift+Enter', 'Control+Enter', 'Alt+Enter', 'Meta+Enter']) {
    await link.press(key);
    await asksNot(key);
  }
  // Held since before the link had the focus, as the Enter that opened the viewer may be.
  await f.locator('.lem-viewer-body').focus();
  await page.keyboard.down('Enter');
  await link.focus();
  await page.keyboard.down('Enter');
  await asksNot('an Enter held since before');
  await page.keyboard.up('Enter');
  await asksNot('and let go on the link');
  // Nor does a scripted press make such a key one of the link's.
  await f.locator('.lem-viewer-body').focus();
  await page.keyboard.down('Enter');
  await link.focus();
  await scripted('keydown');
  await page.keyboard.up('Enter');
  await asksNot('a scripted press under a held key');
  // The link lost the focus while the key was down, and has it again.
  await page.keyboard.down('Enter');
  await f.locator('.lem-viewer-body').focus();
  await link.focus();
  await page.keyboard.up('Enter');
  await asksNot('an Enter the focus left');
  // Another key came in between.
  await page.keyboard.down('Enter');
  await page.keyboard.down('Shift');
  await page.keyboard.up('Enter');
  await page.keyboard.up('Shift');
  await asksNot('an Enter with another key');

  await page.keyboard.down('Enter');
  await scripted('keyup');
  await page.keyboard.down('Enter');
  await asksNot('an Enter still down');
  await page.keyboard.up('Enter');
  await expect(ask(page)).toContainText(/port 5173/i);
  await expect(offer(f)).toBeHidden();
  await cancel.click();
  await expect(ask(page)).toHaveCount(0);
  expect((await hostLog('stdin')).filter((l) => l.at >= t0)).toEqual([]);
});

test('an Enter held on a link to an app never reaches the app', async ({ page, context }) => {
  // Every key and press each frame takes; the app's page has a button with the focus.
  await context.addInitScript(() => {
    const w = window as unknown as { __keys: number };
    w.__keys = 0;
    for (const type of ['keydown', 'keyup', 'click']) addEventListener(type, () => w.__keys++, true);
    addEventListener('DOMContentLoaded', () => {
      if (document.getElementById('app') === null) return;
      const b = document.createElement('button');
      b.textContent = 'Delete';
      document.body.append(b);
      b.focus();
    });
  });
  const f = await shell(page);
  const t0 = Date.now();
  await openDoc(page, f, './apps.md');
  await pressOver(page);
  const link = doc(f).getByRole('link', { name: 'the admin' });
  // In the app's page, and in its own frame around it, where WebKit leaves them.
  const keys = async () => {
    const frames = [await contentFrame(page, RES.a1), await resourceFrame(page, RES.a1)];
    return Promise.all(frames.map((x) => x.evaluate(() => (window as unknown as { __keys: number }).__keys)));
  };
  const hold = async () => {
    await link.focus();
    for (let i = 0; i < 40; i++) {
      await page.keyboard.down('Enter');
      await page.waitForTimeout(100);
    }
    await page.keyboard.up('Enter');
  };
  await hold();
  // A page of the app asks first; the held Enter does not answer it, a click of its own does.
  await expect(page.getByTestId('link-address')).toBeVisible();
  await expect(tab(page, RES.a1)).toHaveCount(0);
  await pressArmed(page);
  await expect(tab(page, RES.a1)).toHaveCount(1, { timeout: 15_000 });
  expect(await keys()).toEqual([0, 0]);
  // And with the app open already.
  await pressOver(page);
  await activateFrame(page, f);
  await hold();
  await page.waitForTimeout(500);
  expect(await keys()).toEqual([0, 0]);
  expect((await hostLog('stdin')).filter((l) => l.at >= t0)).toEqual([]);
});

test('an Enter held on a link does not answer the question it asks, and one that answered asks nothing', async ({ page, context }) => {
  const f = await shell(page);
  const t0 = Date.now();
  await openDoc(page, f, './README.md');
  const pages = context.pages().length;
  await pressOver(page);
  await doc(f).getByRole('link', { name: 'guide' }).focus();
  await page.keyboard.down('Enter');
  const cancel = offer(f).getByRole('button', { name: 'Cancel' });
  await expect(cancel).toBeFocused();
  for (let i = 0; i < 3; i++) await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  await expect(offer(f)).toBeVisible();
  await expect(offer(f)).toContainText('https://docs.example/guide');
  // A press of its own answers; held on, it opens no link the keys come to.
  await page.keyboard.down('Enter');
  await expect(offer(f)).toBeHidden();
  await doc(f).getByRole('link', { name: 'the app' }).focus();
  await page.keyboard.down('Enter');
  await page.waitForTimeout(300);
  await expect(ask(page)).toHaveCount(0);
  await page.keyboard.up('Enter');
  expect(context.pages().length).toBe(pages);
  expect((await hostLog('stdin')).filter((l) => l.at >= t0)).toEqual([]);
});

test('JSON opens as stored and can be shown indented, with every value as the file has it', async ({ page }) => {
  const f = await shell(page);
  await openDoc(page, f, './data.json');
  await expect(viewer(f)).toHaveAttribute('data-view', 'source');
  await expect(f.locator('.lem-viewer-nums')).toHaveText('1');
  await f.getByRole('button', { name: 'Rendered', exact: true }).click();
  await expect(f.locator('.lem-viewer-text')).toContainText('"id": 12345678901234567890,\n  "id": 2,');
});
