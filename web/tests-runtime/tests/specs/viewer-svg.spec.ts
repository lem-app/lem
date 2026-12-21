// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// An SVG file opens in the viewer as a picture, and its source is a press away. The file is
// hostile: drawn as anything but an <img>, its style and its forms would be the page's own.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { watchCsp } from '../lib/rt.ts';
import { shell } from '../lib/local-link.ts';
import { barOneRow, print, viewer } from '../lib/file-viewer.ts';
import { clickText } from '../lib/term-hook.ts';

const picture = (f: Frame) => f.locator('.lem-viewer-picture');

async function openSvg(f: Frame, path: string) {
  await print(f, `\r\n${path}\r\n`, path);
  await clickText(f, path, { mod: 'Control' });
  await expect(viewer(f)).toHaveAttribute('data-kind', 'text');
}

const drawn = (f: Frame) => expect.poll(() => picture(f).evaluate((i) => (i as HTMLImageElement).complete && (i as HTMLImageElement).naturalWidth > 0)).toBe(true);

test('an SVG file opens as a picture that fits, its source is a press away, and a line asked for opens the source', async ({ page }) => {
  const f = await shell(page);
  await openSvg(f, './icon.svg');
  await expect(viewer(f)).toHaveAttribute('data-view', 'rendered');
  await drawn(f);
  await barOneRow(f);
  // Nothing to scroll: the picture is as large as the viewer, however little it says of its size.
  expect(await f.locator('.lem-viewer-body').evaluate((b) => [b.scrollHeight - b.clientHeight, b.scrollWidth - b.clientWidth])).toEqual([0, 0]);
  await f.getByRole('button', { name: 'Source', exact: true }).click();
  await expect(f.locator('.lem-viewer-text')).toContainText('viewBox="0 0 24 24"');
  await expect(picture(f)).toHaveCount(0);
  await f.getByRole('button', { name: 'Rendered', exact: true }).click();
  await drawn(f);
  await page.keyboard.press('Escape');
  await expect(viewer(f)).toBeHidden();
  await openSvg(f, './icon.svg:1');
  await expect(viewer(f)).toHaveAttribute('data-view', 'source');
  await page.keyboard.press('Escape');
  // One that is not well formed says so, and its source is there.
  await openSvg(f, './broken.svg');
  await expect(f.locator('.lem-viewer-plain')).toHaveText('This picture cannot be drawn');
  await f.getByRole('button', { name: 'Source', exact: true }).click();
  await expect(f.locator('.lem-viewer-text')).toContainText('<g>');
});

test('nothing in a hostile SVG runs, loads, navigates or reaches the page around it', async ({ page, context }) => {
  const csp = await watchCsp(context);
  const asked: string[] = [];
  context.on('request', (r) => asked.push(r.url()));
  const f = await shell(page);
  const url = f.url();
  await openSvg(f, './hostile.svg');
  await expect(viewer(f)).toHaveAttribute('data-view', 'rendered');
  // Its own style would take the bar away, and its own elements would be the page's.
  await expect(f.locator('.lem-viewer-bar')).toBeVisible();
  expect(await f.locator('.lem-viewer-body').evaluate((b) => [...b.querySelectorAll('*')].map((n) => n.localName))).toEqual(['img']);
  await drawn(f);
  expect(await picture(f).evaluate((i) => (i as HTMLImageElement).naturalWidth)).toBe(200);
  // A press on its link, and on its form, is a press on a picture.
  const pages = context.pages().length;
  await picture(f).click();
  await picture(f).click({ button: 'middle' });
  // wait-ok: that nothing runs or is asked for has no moment to wait for
  await page.waitForTimeout(500);
  for (const frame of page.frames()) {
    expect(await frame.evaluate(() => (window as unknown as { __planted?: number }).__planted), frame.url()).toBeUndefined();
  }
  expect(context.pages().length).toBe(pages);
  expect(f.url()).toBe(url);
  expect(asked.filter((u) => u.includes('evil.example'))).toEqual([]);
  expect(csp).toEqual([]);
});

// Opened by itself, by its address, an SVG is a page of the origin the address was made in, and
// runs as one: the terminal's. The address ends before the picture is on the page.
test('a hostile SVG cannot be opened by itself: its address is gone before the picture is shown', async ({ page, context }) => {
  const asked: string[] = [];
  context.on('request', (r) => asked.push(r.url()));
  const f = await shell(page);
  await f.evaluate(() => {
    const w = window as unknown as { __made: string[]; __ended: [string, boolean][] };
    w.__made = [];
    w.__ended = [];
    const make = URL.createObjectURL.bind(URL);
    const end = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = (b: Blob) => {
      w.__made.push(make(b));
      return w.__made.at(-1) as string;
    };
    URL.revokeObjectURL = (u) => {
      w.__ended.push([u, document.querySelector('.lem-viewer-picture') !== null]);
      end(u);
    };
  });
  await openSvg(f, './hostile.svg');
  await drawn(f);
  const [made, ended] = await f.evaluate(() => {
    const w = window as unknown as { __made: string[]; __ended: [string, boolean][] };
    return [w.__made, w.__ended];
  });
  expect(made).toHaveLength(1);
  const url = made[0] as string;
  expect(await picture(f).getAttribute('src')).toBe(url);
  expect(ended).toEqual([[url, false]]);

  const inert = async (p: Page, how: string) => {
    // wait-ok: that nothing runs or is asked for has no moment to wait for
    await p.waitForTimeout(500);
    const seen = await p.evaluate(() => [(window as unknown as { __planted?: number }).__planted ?? 0, document.documentElement.localName]).catch(() => [0, 'none']);
    expect(seen[0], how).toBe(0);
    expect(seen[1], how).not.toBe('svg');
    expect(asked.filter((u) => u.includes('evil.example')), how).toEqual([]);
  };
  const top = await context.newPage();
  await top.goto(url).catch(() => undefined);
  await inert(top, 'typed in the address bar');
  for (const features of ['', 'noopener']) {
    const opened = context.waitForEvent('page', { timeout: 5000 }).catch(() => null);
    await f.evaluate(([u, how]) => { window.open(u, '_blank', how); }, [url, features]);
    const tab = await opened;
    if (tab !== null) await inert(tab, `a new tab, ${features || 'with its opener'}`);
  }
});

test('an SVG that stands for millions of elements, and one too large, are not drawn, and the pane goes on', async ({ page }) => {
  const f = await shell(page);
  for (const path of ['./bomb.svg', './bomb-inside.svg', './large.svg']) {
    await openSvg(f, path);
    await expect(f.locator('.lem-viewer-plain')).toHaveText('This picture is too large to draw');
    await expect(picture(f)).toHaveCount(0);
    await f.getByRole('button', { name: 'Source', exact: true }).click();
    await expect(f.locator('.lem-viewer-text')).toContainText('<svg xmlns=');
    await page.keyboard.press('Escape');
    await expect(viewer(f)).toBeHidden();
  }
});

test('the terminal page loads no picture by an address, its own or a data: one', async ({ page, context }) => {
  const csp = await watchCsp(context);
  const f = await shell(page);
  const got = await f.evaluate(() => Promise.all(['data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>', '/x.png', 'https://evil.example/x.png'].map((src) => new Promise((done) => {
    const img = new Image();
    img.onload = () => done('loaded');
    img.onerror = () => done('refused');
    img.src = src;
  }))));
  expect(got).toEqual(['refused', 'refused', 'refused']);
  await expect.poll(() => csp.filter((v) => v.directive === 'img-src').length).toBe(3);
});
