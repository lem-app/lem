// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A terminal opened in its own tab draws the appearance chosen in the dashboard, handed over in
// the address it is opened at, and its own Appearance changes it there.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { ROWS_ON } from '../lib/screen.ts';
import { RES, open, resourceFrame, setGlobalHooks, signIn, workspace } from '../lib/rt.ts';
import { live, tabOf, tabRt } from '../lib/tab-shell.ts';

test.skip(ROWS_ON, "the colours read here are xterm.js's");

const LOOK_KEY = 'lem.terminal.look.v1';
const SOLARIZED_LIGHT = '#fdf6e3';
const LEM_LIGHT = '#fbfbfa';

test.beforeEach(async () => {
  await setGlobalHooks(['own-tab', 'lem-shell']);
  await tabRt('reset');
});

test.afterEach(async () => {
  await setGlobalHooks([]);
});

const bgOf = (f: Frame): Promise<string> =>
  f.evaluate(() => {
    const t = (window as unknown as { __lemT: { term: { options: { theme?: { background?: string } } } } }).__lemT;
    return String(t.term.options.theme?.background);
  });

async function termIn(p: Page): Promise<Frame> {
  let term: Frame | undefined;
  await expect.poll(() => (term = p.frames().find((x) => x.url().includes('/__bb/term'))) !== undefined, { timeout: 30_000 }).toBe(true);
  const f = term as Frame;
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  return f;
}

test('a terminal opened in its own tab draws the theme chosen in the dashboard, and its Appearance changes it', async ({ page, context }) => {
  test.fixme(true, 'a resource\'s own tab is refused until it can prove itself with a browser key');
  await signIn(page);
  await open(page, RES.termA);
  await expect((await resourceFrame(page, RES.termA)).locator('.lem-test-rows')).toContainText('$');
  const more = workspace(page).getByRole('button', { name: `More: ${RES.termA.label}`, exact: true });
  await more.click();
  await page.getByRole('menuitem', { name: 'Appearance' }).click();
  const panel = page.getByRole('dialog', { name: 'Appearance' });
  await panel.getByLabel('Theme', { exact: true }).selectOption({ label: 'Solarized Light' });
  await panel.getByRole('button', { name: 'Save' }).click();
  await expect(panel).toBeHidden();

  await more.click();
  const popup = context.waitForEvent('page');
  await page.getByRole('menuitem', { name: 'Open in its own tab' }).click();
  const p = await popup;
  await live(p);
  // The fragment is gone from the address before anything else of the shell ran.
  expect(new URL(p.url()).hash).toBe('');
  expect(p.url()).toBe(`${await tabOf(RES.termA)}/`);
  const f = await termIn(p);
  await expect.poll(() => bgOf(f), { message: 'the own tab did not draw the theme handed over' }).toBe(SOLARIZED_LIGHT);
  expect(JSON.parse((await p.evaluate((k) => localStorage.getItem(k), LOOK_KEY)) ?? 'null')).toMatchObject({ theme: 'solarized-light' });

  await p.getByTestId('tab-more').click();
  await p.getByRole('button', { name: 'Appearance' }).click();
  const own = p.getByRole('dialog', { name: 'Appearance' });
  await own.getByLabel('Theme', { exact: true }).selectOption({ label: 'Lem Light' });
  await expect.poll(() => bgOf(f), { message: 'the own tab did not draw the theme as it was chosen' }).toBe(LEM_LIGHT);
  await own.getByRole('button', { name: 'Save' }).click();
  await expect(own).toBeHidden();
  await expect.poll(() => bgOf(f)).toBe(LEM_LIGHT);
  expect(JSON.parse((await p.evaluate((k) => localStorage.getItem(k), LOOK_KEY)) ?? 'null')).toMatchObject({ theme: 'lem-light' });
  // Kept in the tab's own storage only: the dashboard's is as it was.
  expect(JSON.parse((await page.evaluate((k) => localStorage.getItem(k), LOOK_KEY)) ?? 'null')).toMatchObject({ theme: 'solarized-light' });
});
