// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

// ADR-0003 O-14: the alpha flow makes no CSP violation and no request off the
// topology; an injected inline script does not run in the dashboard.

import type { Locator, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, SECURE, accountItem, contentFrame, go, open, openConnection, resourceFrame, signIn, watchCsp, workspace } from '../lib/rt.ts';

test('O-14: no CSP violation, no external request; injected inline script does not run', async ({ page, context }) => {
  const violations = await watchCsp(context);
  // The engines' own console reports too: WebKit logs some refusals there.
  const refused: string[] = [];
  context.on('console', (m) => {
    // WebKit's line for Playwright's style probe names no element; the
    // event collector above still sees any real refused stylesheet.
    if (/Content Security Policy|Refused to/i.test(m.text()) && !/^Refused to apply a stylesheet\b/.test(m.text()))
      refused.push(`${m.location().url}: ${m.text()}`);
  });
  const off: string[] = [];
  page.on('request', (r) => {
    const h = new URL(r.url()).hostname;
    if (!(h === 'app.lem.test' || h.endsWith('.u.lem.test')) && !r.url().startsWith('data:')) off.push(r.url());
  });
  await signIn(page);
  await open(page, RES.termA);
  const term = await resourceFrame(page, RES.termA);
  await expect(term.locator('.lem-test-rows')).toContainText('lem-rt shell');
  await open(page, RES.a1);
  await contentFrame(page, RES.a1);
  await page.waitForTimeout(1500);
  expect(violations, `${SECURE} CSP violations`).toEqual([]);
  expect(refused, `${SECURE} CSP refusals in the console`).toEqual([]);
  expect(off, `${SECURE} requests off the topology`).toEqual([]);
  // A hook injects markup with an inline handler into the dashboard.
  await page.evaluate(() => {
    document.body.insertAdjacentHTML('beforeend', '<img src="/nope.png" onerror="window.__inlineRan = 1">');
  });
  await page.waitForTimeout(1000);
  expect(await page.evaluate(() => (window as unknown as { __inlineRan?: number }).__inlineRan), `${SECURE} inline script ran`).toBeUndefined();
  // The collector sees what the policy refused: it would have seen a violation above.
  expect(violations.some((v) => v.directive === 'script-src-attr' || v.directive === 'script-src')).toBe(true);
});

/** The dashboard document's <style> elements, but Playwright's own probe
 * (rt.ts, watchCsp: WebKit's injected script adds one, which D refuses). */
async function styleElements(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll('style')].map((e) => e.outerHTML.slice(0, 120)).filter((h) => h !== '<style>body {}</style>'),
  );
}

// The dashboard's dialogs are native <dialog> elements: nothing they mount
// may inject a <style> element or a style attribute through markup, which
// D's style-src 'self' refuses (docs/design/dashboard-workspace.md §1).
test('O-14: every dialog opens with no CSP violation and no style element in the dashboard', async ({ page, context }) => {
  const violations = await watchCsp(context);
  await signIn(page);
  await open(page, RES.termA);
  // The top bar (Create, Search) is on every page but the Workspaces view:
  // its dialogs open on the machines page, the terminal's frame still in the
  // document (in-app navigation keeps it).
  const header = page.getByRole('banner');
  await go(page, '/machines');
  const seen: string[] = [];
  /** Opens a dialog, checks the document, and closes it with Escape. */
  async function check(name: string, opener: () => Promise<void>, role: 'dialog' | 'alertdialog' = 'dialog'): Promise<Locator> {
    await opener();
    const d = page.getByRole(role, { name, exact: true });
    await expect(d).toBeVisible();
    await page.waitForTimeout(300);
    expect(await styleElements(page), `${SECURE} a style element in the dashboard with ${role} "${name}" open`).toEqual([]);
    expect(violations, `${SECURE} CSP violations with ${role} "${name}" open`).toEqual([]);
    seen.push(name);
    return d;
  }
  const escape = async (d: Locator) => {
    await page.keyboard.press('Escape');
    await expect(d).toBeHidden();
  };

  await escape(await check('Create', () => header.getByRole('button', { name: 'Create', exact: true }).click()));
  await escape(
    await check('New terminal', async () => {
      await header.getByRole('button', { name: 'Create', exact: true }).click();
      await page.getByRole('dialog', { name: 'Create' }).getByRole('button', { name: /^New terminal/ }).click();
    }),
  );
  await escape(
    await check('Connect an app', async () => {
      await header.getByRole('button', { name: 'Create', exact: true }).click();
      await page.getByRole('dialog', { name: 'Create' }).getByRole('button', { name: /^Connect an app/ }).click();
    }),
  );
  await go(page, '/workspaces');
  await escape(await check('Connection', async () => void (await openConnection(page, RES.termA))));
  // The pane's More is a menu: open, it adds no style element either.
  const more = workspace(page).getByRole('button', { name: `More: ${RES.termA.label}`, exact: true });
  await more.click();
  await expect(page.getByRole('menu', { name: `More: ${RES.termA.label}` })).toBeVisible();
  expect(await styleElements(page), `${SECURE} a style element with the pane's menu open`).toEqual([]);
  await escape(await check('Rename terminal', () => page.getByRole('menuitem', { name: 'Rename…' }).click()));
  await more.click();
  const resource = await check(RES.termA.label, () => page.getByRole('menuitem', { name: 'Details' }).click());
  // Its confirm step, cancelled: nothing is stopped.
  await resource.getByRole('button', { name: 'Stop terminal' }).click();
  await expect(resource.getByRole('alertdialog', { name: `Stop ${RES.termA.label}` })).toBeVisible();
  expect(await styleElements(page), `${SECURE} a style element with the stop question open`).toEqual([]);
  await resource.getByRole('button', { name: 'Cancel' }).click();
  await escape(resource);
  await go(page, '/machines');
  const search = await check('Search', () => header.getByRole('button', { name: 'Search' }).click());
  await search.getByRole('combobox', { name: 'Search' }).fill('app');
  await expect(search.getByRole('option').first()).toBeVisible();
  expect(await styleElements(page), `${SECURE} a style element with search results shown`).toEqual([]);
  await escape(search);
  await escape(await check('Activity', async () => (await accountItem(page, 'Activity')).click()));
  await go(page, `/machines/${RES.termA.machine}`);
  await escape(await check('Remove alpha', () => page.getByRole('button', { name: 'Remove machine' }).click(), 'alertdialog'));
  await escape(await check('Rename machine', () => page.getByRole('button', { name: 'Rename', exact: true }).click()));
  expect(seen).toHaveLength(10);
  await page.waitForTimeout(500);
  expect(violations, `${SECURE} CSP violations`).toEqual([]);
});
