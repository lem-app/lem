// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The bar that says what became of the lock: one row on a phone whatever it says, in its place with the
// machines' own, and the way from it to the passkey.

import type { Locator, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { DAY, keep, made, now, passkey, type Made, type Note, type Passkey, type Step } from '../lib/lock-history.ts';
import { D, RES, drawn, open, signIn } from '../lib/rt.ts';

const APPLE = 'fbfc3007-154e-4ecc-8c0b-6e020557d7bd';
const BRAVE = 'b5397666-4885-aa6b-cebf-e52262a439a2';
const LONGEST = 'd3452668-01fd-4c12-926c-83a4204853aa';
const NOBODY = '00000000-0000-0000-0000-000000000000';
const date = new Date().toLocaleDateString('en-US', { day: 'numeric', month: 'short', year: 'numeric' });

interface Case {
  words: string;
  short: string;
  start?: Passkey[];
  steps: (start: Passkey[]) => Step[];
  note?: (m: Made) => Partial<Note> | null;
}

const plus = (...ids: string[]) => (start: Passkey[]) => [[...start, ...ids.map((x) => passkey(x))]];
const old = () => [passkey(APPLE, now() - 9 * DAY), passkey(BRAVE, now() - 8 * DAY)];

const CASES: Record<string, Case> = {
  added: { words: `Passkey added: Apple Passwords, ${date}.`, short: 'Passkey added.', steps: plus(APPLE) },
  'added-longest': {
    words: `Passkey added: Microsoft Password Manager, ${date}.`,
    short: 'Passkey added.',
    steps: plus(LONGEST),
  },
  'added-unknown': { words: `Passkey added, ${date}.`, short: 'Passkey added.', steps: plus(NOBODY) },
  several: { words: '2 passkeys added.', short: '2 passkeys added.', steps: plus(APPLE, BRAVE) },
  removed: {
    words: 'Passkey removed: Browser on a Mac.',
    short: 'Passkey removed.',
    start: old(),
    steps: (s) => [s.slice(0, 1)],
  },
  changed: {
    words: 'Passkeys changed.',
    short: 'Passkeys changed.',
    start: old(),
    steps: (s) => [[...s.slice(0, 1), passkey(APPLE)]],
  },
  off: { words: 'Lock turned off.', short: 'Lock turned off.', steps: () => ['off'] },
  again: {
    words: 'Lock is on again.',
    short: 'Lock is on again.',
    steps: () => [],
    note: () => ({ say: 'again' }),
  },
  'again-several': {
    words: 'Lock is on again, with 2 passkeys.',
    short: 'Lock has 2 passkeys.',
    start: old(),
    steps: () => [],
    note: () => ({ say: 'again' }),
  },
  count: { words: 'Lock has 2 passkeys.', short: 'Lock has 2 passkeys.', start: old(), steps: () => [], note: () => null },
};

const bar = (page: Page): Locator => page.getByTestId('lock-notice');

/** Signed in, in a browser that last saw the lock as it was before the steps. */
async function told(page: Page, c: Case, life?: number): Promise<void> {
  const start = c.start ?? [passkey(BRAVE, now() - 9 * DAY)];
  const m = made(start, c.steps(start), life);
  const last = { lock: m.lock, head: m.heads[0] ?? '', at: now() - DAY, own: [], say: null, freed: false };
  const over = c.note === undefined ? {} : c.note(m);
  await signIn(page);
  await keep(page, m, over === null ? null : { ...last, ...over });
  await page.reload();
  await expect(bar(page)).toBeVisible({ timeout: 30_000 });
}

/** The account has news of a machine too. */
async function withMachineNews(page: Page): Promise<void> {
  await page.route(`${D}/v1/me`, async (r) => {
    const res = await r.fetch();
    const notices = [{ seq: 1, kind: 'added', machine_id: 'm_c', alias: 'machine-c', at: Date.now() }];
    await r.fulfill({ response: res, json: { ...((await res.json()) as object), notices } });
  });
}

/** Whether all that shows of the bar is on one line, whole. */
async function oneRow(page: Page) {
  await drawn(page);
  return bar(page).evaluate((el) => {
    const box = el.getBoundingClientRect();
    const p = el.querySelector('p') as HTMLElement;
    const line = p.getBoundingClientRect();
    const text = (p.firstElementChild as HTMLElement).getBoundingClientRect();
    const buttons = [...el.querySelectorAll('button')].map((b) => b.getBoundingClientRect());
    return {
      height: box.height <= 48,
      whole: text.right <= line.right + 0.5 && text.height <= line.height + 0.5 && text.top >= line.top - 0.5,
      buttons: buttons.length === 2 && buttons.every((b) => b.top < line.bottom && b.bottom > line.top && b.left >= line.right),
      inside: buttons.every((b) => b.right <= box.right) && box.right <= innerWidth && box.left >= 0,
    };
  });
}

const PHONES = [320, 390];
const fits = { height: true, whole: true, buttons: true, inside: true };

for (const [name, c] of Object.entries(CASES))
  test(`${name}: says so, in one row on a phone, on a page and over the panes`, async ({ page }) => {
    await told(page, c);
    const asks = bar(page).getByText('Not you?');
    await expect(asks).toHaveCount(name === 'count' ? 0 : 1);
    for (const path of ['/', '/workspaces']) {
      await page.goto(`${D}${path}`);
      for (const width of PHONES) {
        await page.setViewportSize({ width, height: 800 });
        await expect(bar(page)).toBeVisible();
        expect(await bar(page).locator('p > span').first().innerText()).toBe(c.short);
        expect(await oneRow(page), `${path} at ${width} px`).toEqual(fits);
      }
    }
    await page.setViewportSize({ width: 768, height: 800 });
    await drawn(page);
    expect((await bar(page).boundingBox())?.height, 'no more than two lines on a tablet').toBeLessThanOrEqual(66);
    await page.setViewportSize({ width: 1280, height: 800 });
    expect(await bar(page).locator('p > span').first().innerText()).toBe(c.words);
    expect(await oneRow(page), 'on a desktop').toMatchObject({ height: true, inside: true });
  });

test('on a phone one bar at a time, the lock first; on a desktop the machines have theirs below it', async ({ page }) => {
  await withMachineNews(page);
  await told(page, CASES.added as Case);
  const machines = page.getByTestId('machine-notices');
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(machines).toBeVisible();
  const [ours, theirs] = [await bar(page).boundingBox(), await machines.boundingBox()];
  expect(theirs?.y).toBeGreaterThan((ours?.y ?? 0) + (ours?.height ?? 0));
  await page.setViewportSize({ width: 390, height: 800 });
  await expect(machines).toBeHidden();
  await bar(page).getByRole('button', { name: 'Dismiss' }).click();
  await expect(bar(page)).toHaveCount(0);
  await expect(machines).toBeVisible();
});

test('on a phone a pass about to end is told below the one bar', async ({ page }) => {
  await withMachineNews(page);
  await page.setViewportSize({ width: 390, height: 800 });
  await told(page, CASES.added as Case, DAY / 2);
  const ending = page.getByTestId('pass-ending');
  for (const path of ['/', '/workspaces']) {
    await page.goto(`${D}${path}`);
    await expect(bar(page)).toBeVisible();
    await expect(ending).toBeVisible();
    await expect(page.getByTestId('machine-notices')).toBeHidden();
    await drawn(page);
    const [news, end] = [await bar(page).boundingBox(), await ending.boundingBox()];
    expect(end?.y, path).toBeGreaterThanOrEqual((news?.y ?? 0) + (news?.height ?? 0));
    if (process.env.RT_SCREENS === '1')
      await page.screenshot({
        path: `./results/screens/preview/lock-notice-and-pass-ending-${path === '/' ? 'home' : 'workspaces'}-390.png`,
        animations: 'disabled',
      });
  }
});

test('on a phone the machines come before the mere number of passkeys', async ({ page }) => {
  await withMachineNews(page);
  await signIn(page);
  await page.setViewportSize({ width: 390, height: 800 });
  const { start = [], steps } = CASES.count as Case;
  await keep(page, made(start, steps(start)), null);
  await page.reload();
  const machines = page.getByTestId('machine-notices');
  await expect(bar(page)).toHaveCount(1, { timeout: 30_000 });
  await expect(machines).toBeVisible();
  await expect(bar(page)).toBeHidden();
});

test('Review leads to the new passkey, and a press in one tab closes the bar in the other', async ({ page, context }) => {
  await told(page, CASES.added as Case);
  const other = await context.newPage();
  await other.goto(`${D}/`);
  await expect(bar(other)).toBeVisible({ timeout: 30_000 });
  await bar(page).getByRole('button', { name: 'Review' }).click();
  await expect(page).toHaveURL(`${D}/settings/lock`);
  await expect(bar(page)).toHaveCount(0);
  await expect(bar(other)).toHaveCount(0);
  await expect(page.getByText('Not you? Remove it, then check every passkey here.')).toBeVisible();
  const row = page.getByRole('list', { name: 'Passkeys', exact: true }).getByRole('listitem').filter({ hasText: 'New' });
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('Apple Passwords');
  await expect(row.getByRole('button', { name: /^Remove / })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('list', { name: 'Passkeys', exact: true })).toBeVisible();
  await expect(bar(page)).toHaveCount(0);
});

// Screenshots for design review: RT_SCREENS=1 (scripts/preview.sh lock-notice -g picture).
for (const scheme of ['light', 'dark'] as const)
  for (const [name, c] of Object.entries(CASES))
    test(`picture ${name} ${scheme}`, async ({ page }) => {
      test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');
      test.setTimeout(120_000);
      await page.emulateMedia({ colorScheme: scheme });
      await told(page, c);
      const shoot = async (at: string) => {
        for (const width of [320, 390, 768, 1280]) {
          await page.setViewportSize({ width, height: width < 768 ? 700 : 800 });
          await drawn(page);
          await page.screenshot({
            path: `./results/screens/preview/lock-notice-${name}-${at}-${width}-${scheme}.png`,
            animations: 'disabled',
          });
        }
      };
      await shoot('home');
      if (name === 'again-several') {
        await bar(page).getByRole('button', { name: 'Review' }).click();
        await expect(page.getByText(/^Not you\? Remove/)).toBeVisible();
        await shoot('settings');
      }
      if (name !== 'added') return;
      await open(page, RES.termA, { expectOpen: false });
      await shoot('workspace');
      await page.setViewportSize({ width: 1280, height: 800 });
      await bar(page).getByRole('button', { name: 'Review' }).click();
      await expect(page.getByText(/^Not you\? Remove it/)).toBeVisible();
      await shoot('settings');
    });
