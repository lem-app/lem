// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The browser trusts a machine only by the key it pinned when the two were linked: without a pin
// it asks for nothing, and an offer the pinned key did not sign gets no answer.

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { allPins, seedPins } from '../lib/pins.ts';
import { D, RES, SUFFIX, U1, cpState, open, openFromMachine, signIn, since, tab, workspace } from '../lib/rt.ts';

const UNLINKED_TEXT = 'Link this machine to this browser to connect to it.';
const IDENTITY_TEXT = "This machine's key does not match the one this browser linked. Link it again.";

// Each test stores the pins it means.
test.use({ pinned: false });

const isA = (p: { user: string; machine: string }) => p.user === U1 && p.machine === RES.termA.machine;

async function answersSince(t0: number) {
  return since((await cpState()).signaling_in, t0).filter((m) => m.type === 'connection.answer');
}

test('a machine this browser has no pin for: the pane asks to link it, and no permit or answer is asked for', async ({ page, context }) => {
  await seedPins(context, (await allPins()).filter((p) => !isA(p)));
  await signIn(page);
  const t0 = Date.now();
  await openFromMachine(page, RES.termA);
  await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'unlinked');
  await expect(workspace(page).getByText(UNLINKED_TEXT, { exact: true })).toBeVisible();
  await expect(workspace(page).getByRole('button', { name: 'Link this machine', exact: true })).toBeVisible();
  const s = await cpState();
  expect(since(s.connections, t0).filter((c) => c.resource === RES.termA.id), 'a permit was asked for').toEqual([]);
  expect(await answersSince(t0)).toEqual([]);
});

test('a machine whose offer its pinned key did not sign: the pane says so, and no answer is sent', async ({ page, context }) => {
  const pins = await allPins();
  const real = pins.find(isA);
  if (real === undefined) throw new Error('no pin for the machine');
  // 32 other bytes: every bit of the real key flipped.
  const other = Buffer.from(Buffer.from(real.pub, 'base64url').map((b) => b ^ 0xff)).toString('base64url');
  await seedPins(context, pins.map((p) => (isA(p) ? { ...p, pub: other } : p)));
  await signIn(page);
  const t0 = Date.now();
  await openFromMachine(page, RES.termA);
  await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'identity_failed');
  await expect(workspace(page).getByText(IDENTITY_TEXT, { exact: true })).toBeVisible();
  await expect(workspace(page).getByRole('button', { name: 'Link this machine', exact: true })).toBeVisible();
  const s = await cpState();
  // The offer did arrive: the page refused it.
  expect(since(s.connections, t0).filter((c) => c.resource === RES.termA.id).length).toBeGreaterThan(0);
  expect(await answersSince(t0)).toEqual([]);
});

// The host splices the origin suffix into the dashboard's page as data. Served with one of its own
// choosing to a browser whose key was made under the real one, the page frames nothing, asks for
// no connection and signs nothing for a tab: the suffix the key was made with is the one believed.
const OTHER = 'apps.other.test';

async function serveSuffix(page: Page, suffix: string): Promise<void> {
  await page.route(`${D}/**`, async (r) => {
    if (r.request().resourceType() !== 'document') return r.fallback();
    const res = await r.fetch();
    const body = (await res.text()).replace(
      `<meta name="lem-origin-suffix" content="${SUFFIX}"`,
      `<meta name="lem-origin-suffix" content="${suffix}"`,
    );
    await r.fulfill({ response: res, body });
  });
}

test.describe('the origin suffix this browser was set up for', () => {
  test.use({ pinned: true });

  test('the page says another after the key was made: a full-page refusal, no frame, no connection asked, no tab minted', async ({ page }) => {
    await signIn(page);
    // The ordinary path: a pane open in the workspace, which a reload restores.
    await open(page, RES.termA);
    const asked: string[] = [];
    page.on('request', (r) => {
      const u = new URL(r.url());
      if (u.hostname.endsWith(OTHER) || (u.origin === D && /^\/v1\/(connections|tabs)/.test(u.pathname))) asked.push(r.url());
    });
    await serveSuffix(page, OTHER);
    const t0 = Date.now();
    await page.reload();
    await expect(page.getByText('This page does not match this browser.', { exact: true })).toBeVisible();
    await expect(page.getByRole('alert')).toContainText(`This browser was set up for ${SUFFIX}. This page says ${OTHER}.`);
    // A resource's own tab, opened at the dashboard's /tab/ path, meets the same page.
    await page.goto(`${D}/tab/tabcdefghijklmnopqrst#i=AAAAAAAAAAAAAAAAAAAAAA&b=${'A'.repeat(43)}`);
    await expect(page.getByText('This page does not match this browser.', { exact: true })).toBeVisible();
    await expect(page.getByRole('button')).toHaveCount(0);
    expect(page.frames().map((f) => f.url()).filter((u) => u.includes(OTHER)), 'a frame at the served suffix').toEqual([]);
    expect(asked, 'a request for a connection, a tab or to the served suffix').toEqual([]);
    const s = await cpState();
    expect(since(s.connections, t0).filter((c) => c.resource === RES.termA.id), 'a permit was asked for').toEqual([]);
  });

  test('the same suffix as at the key\'s making: the workspace connects as before', async ({ page }) => {
    await signIn(page);
    await open(page, RES.termA);
    await page.reload();
    await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  });
});
