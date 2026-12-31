// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// An app's pane is on the page it was last on after a refresh of the dashboard. That page is kept in
// that browser tab's sessionStorage alone: the control plane is never told it.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { SHARED_APP, asAppGuest, openSharedApp } from '../lib/guest-app.ts';
import { D, RES, contentFrame, cpSaw, needle, open, originOf, paneItem, signIn, signOut, splitPane, tab, workspace } from '../lib/rt.ts';

test.beforeEach(({ browserName }) => {
  test.fixme(browserName === 'firefox', 'Firefox: a second connection in one origin gathers no candidates in this harness (web/tests-runtime/README.md, Skips)');
});

const KEPT = 'lem.app-page.v1.';

// The content frame goes to a page; the navigation may end the evaluation that starts it.
const goTo = (f: Frame, to: string) => f.evaluate((u) => location.assign(u), to).catch(() => undefined);
const where = (f: Frame | undefined) => f?.evaluate(() => location.pathname + location.search + location.hash).catch(() => null);
const kept = (page: Page) =>
  page.evaluate((k) => Object.keys(sessionStorage).filter((x) => x.startsWith(k)).map((x) => sessionStorage.getItem(x)), KEPT);
const inPane = async (page: Page) => where(await contentFrame(page, RES.a1));
const reopened = (page: Page) => expect(tab(page, RES.a1)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });

test('a refresh brings the pane back on its page, a new tab and the next sign-in open the start page, and the control plane is never told', async ({ page, context }) => {
  const needles = [needle(), needle(), needle()];
  const at = `/setup-${needles[0]}?token=${needles[1]}#step-${needles[2]}`;
  const t0 = Date.now();
  await signIn(page);
  await open(page, RES.a1);
  await goTo(await contentFrame(page, RES.a1), '/first');
  await expect.poll(() => kept(page)).toEqual(['/first']);
  // The app's own move within its page counts too.
  await (await contentFrame(page, RES.a1)).evaluate((u) => history.pushState(null, '', u), at);
  await expect.poll(() => kept(page)).toEqual([at]);

  await page.reload();
  await reopened(page);
  await expect.poll(() => inPane(page), { timeout: 20_000 }).toBe(at);

  const other = await context.newPage();
  await other.goto(`${D}/workspaces`);
  await reopened(other);
  await expect.poll(() => inPane(other), { timeout: 20_000 }).toBe('/');
  await other.close();

  expect(await cpSaw(t0, needles), 'the page reached the control plane').toEqual([]);
  await signOut(page);
  await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible({ timeout: 10_000 });
  expect(await kept(page)).toEqual([]);
  await signIn(page, 'u1', '/workspaces');
  await reopened(page);
  await expect.poll(() => inPane(page), { timeout: 20_000 }).toBe('/');
});

test('two panes of one app each come back on their own page', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);
  await open(page, RES.a1);
  await splitPane(page, RES.a1);
  await paneItem(page, RES.a1, 'Duplicate');
  await expect(tab(page, RES.a1)).toHaveCount(2);
  const slots = workspace(page).getByTestId(`slot-${RES.a1.id}`);
  const pages = async () => {
    const out: Record<string, unknown> = {};
    for (const s of await slots.all()) {
      const conn = await (await s.locator('iframe').elementHandle())?.contentFrame();
      out[(await s.getAttribute('data-tab')) ?? ''] = await where(conn?.childFrames()[0]);
    }
    return out;
  };
  await expect.poll(async () => Object.values(await pages()), { timeout: 30_000 }).toEqual(['/', '/']);
  const ids = Object.keys(await pages());
  const want = Object.fromEntries(ids.map((id, i) => [id, `/pane-${i}`]));
  for (const id of ids) {
    const conn = await (await workspace(page).locator(`[data-tab="${id}"] iframe`).elementHandle())?.contentFrame();
    const app = conn?.childFrames()[0];
    if (app === undefined) throw new Error('no content frame');
    await goTo(app, want[id] ?? '');
  }
  await expect.poll(async () => (await kept(page)).sort()).toEqual(Object.values(want).sort());
  await page.reload();
  await expect.poll(pages, { timeout: 40_000 }).toEqual(want);
});

test('an app someone shares comes back on its page for the guest', async ({ page }) => {
  await asAppGuest(page);
  await signIn(page);
  await openSharedApp(page);
  await goTo(await contentFrame(page, SHARED_APP), '/theirs?q=1');
  await expect.poll(() => kept(page)).toEqual(['/theirs?q=1']);
  await page.reload();
  await expect(tab(page, SHARED_APP)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  await expect.poll(async () => where(await contentFrame(page, SHARED_APP)), { timeout: 20_000 }).toBe('/theirs?q=1');
});

for (const bad of ['https://evil.test/landing', '//evil.test/landing', '/\\evil.test/landing', 'javascript:alert(1)', '/__bb/start', '/%zz']) {
  test(`what is kept is no page of the app (${bad}): the start page, and nothing goes elsewhere`, async ({ page, context }) => {
    const elsewhere: string[] = [];
    await signIn(page);
    await open(page, RES.a1);
    await goTo(await contentFrame(page, RES.a1), '/first');
    await expect.poll(() => kept(page)).toEqual(['/first']);
    // As the next load finds it: the pane says its page again until this one has gone.
    await context.addInitScript(
      ([d, k, v]) => {
        if (window.top !== window || location.origin !== d) return;
        for (const x of Object.keys(sessionStorage)) if (x.startsWith(k)) sessionStorage.setItem(x, v);
      },
      [D, KEPT, bad] as const,
    );
    context.on('request', (r) => {
      if (r.url().includes('evil.test')) elsewhere.push(r.url());
    });
    await page.reload();
    await reopened(page);
    await expect.poll(() => inPane(page), { timeout: 20_000 }).toBe('/');
    expect(page.frames().map((f) => new URL(f.url()).origin)).toEqual([D, await originOf(RES.a1), await originOf(RES.a1)]);
    expect(elsewhere).toEqual([]);
  });
}
