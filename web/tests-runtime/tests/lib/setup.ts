// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The question about the Claude Code plugin: what the fake host answers (fakehost/setup.go), and
// the way to it.

import type { Frame, Page } from '@playwright/test';
import { expect } from './fixtures.ts';
import { HOST_API, RES, drawn, hostLog, menusSettled, paneHead, paneMenu } from './rt.ts';

export const FOLDER = '/home/rt/.local/lib/lem/agent/claude';
export const SETTINGS = '/home/rt/.claude/settings.json';
const MARKET = { source: { source: 'directory', path: FOLDER } };
export const digest = (c: string) => c.repeat(64);

export const installPlan = (more: object = {}) => ({
  action: 'install',
  settings: SETTINGS,
  changes: [
    { path: ['extraKnownMarketplaces', 'lem'], new: MARKET },
    { path: ['enabledPlugins', 'lem-agent@lem'], new: true },
  ],
  folder: FOLDER,
  files: [{ name: 'lem-agent/hooks/register.js', size: 10, sha256: digest('0') }],
  digest: digest('a'),
  ...more,
});
export const removePlan = (more: object = {}) => ({
  ...installPlan(),
  action: 'remove',
  changes: [
    { path: ['enabledPlugins', 'lem-agent@lem'], old: true },
    { path: ['extraKnownMarketplaces', 'lem'], old: MARKET },
  ],
  digest: digest('b'),
  ...more,
});

/** What each ask is answered with, in turn; the last answer stays. */
export async function setup(answers: Record<string, object | object[]> | null): Promise<void> {
  const body = Object.fromEntries(Object.entries(answers ?? {}).map(([k, v]) => [k, Array.isArray(v) ? v : [v]]));
  const r = await fetch(`${HOST_API}/setup?on=${answers === null ? 0 : 1}`, { method: 'POST', body: JSON.stringify(body) });
  expect(r.status).toBe(204);
}

export const FRESH = {
  state: { state: 'not_installed', claude: '2.1.353' },
  'plan-install': { state: 'not_installed', claude: '2.1.353', plan: installPlan() },
  install: { state: 'installed', claude: '2.1.353' },
};

export const asked = async (t0: number) =>
  (await hostLog('setup')).filter((l) => l.at >= t0).map((l) => (l['digest'] === '' ? String(l['do']) : `${String(l['do'])} ${String(l['digest']).slice(0, 1)}`));

export const box = (f: Frame) => f.locator('.lem-ask');
export const press = (f: Frame, name: string) => box(f).getByRole('button', { name, exact: true });

export async function menu(page: Page) {
  await paneMenu(page, RES.termA);
  return page.getByRole('menuitem', { name: 'Agent view' });
}

/** Returns once a press can reach the question: until the menu's shield is off the frames and
 * Chromium has drawn them so, a press there goes to the Workspace behind them. */
export async function openAsk(page: Page, f: Frame): Promise<void> {
  // With a session the menu has the views in its place, and Details has it.
  const session = (await paneHead(page, RES.termA).getByTestId('agent-state').count()) > 0;
  const item = await menu(page);
  if (session) {
    await expect(item).toHaveCount(0);
    await page.getByRole('menuitem', { name: 'Details', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Agent view', exact: true }).click();
  } else await item.click();
  await expect(box(f)).toBeVisible();
  await menusSettled(page);
  await drawn(page);
}

/** The question has been on the screen for its half second, which runs from when it is drawn. */
export async function settled(page: Page, f: Frame, name: string): Promise<void> {
  await expect(press(f, name)).toBeEnabled();
  await f.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(done)))));
  await page.waitForTimeout(600);
}

/** Presses as a person who has read what is there. */
export async function yes(page: Page, f: Frame, name: string): Promise<void> {
  await settled(page, f, name);
  await press(f, name).click();
}
