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

// Activity's notifications while the dashboard is hidden (the dashboard's
// lib/hidden-poll.ts): a sign-in made elsewhere while the page is hidden is
// notified within a slow read, not only once the page is shown (when, the
// user being back, no notification is raised). The browser's Notification
// and the page's visibility are stand-ins in the dashboard's window, as in
// status.spec.ts; the page's clock is Playwright's, so the minute is a jump.
// The browser's own throttling of a hidden page's timers is not exercised:
// a headless page is never really hidden.

import type { Page, Route } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, SECURE, U1, signIn } from '../lib/rt.ts';

interface Spy {
  notes: string[];
  hidden: boolean;
}

const OWN = 'sd_AAAAAAAAAAAAAAAAAAAA';
const OTHER = 'sd_BBBBBBBBBBBBBBBBBBBB';

const sessionsOf = (ids: string[]) => ({
  provider: 'Google',
  sessions: ids.map((id, i) => ({
    session_id: id,
    signed_in_at: Date.now() - (i + 1) * 60_000,
    network: '203.0.113.0/24',
    current: id === OWN,
  })),
  machine_changes: [],
});

/** Notifications on for U1, granted, recorded; this browser's sign-in
 * record holds its own session only; visibility is spy.hidden. */
async function hiddenPage(page: Page): Promise<void> {
  await page.context().addInitScript(
    ({ d, u, own }) => {
      if (location.origin !== d) return;
      const w = window as unknown as { __spy: Spy };
      w.__spy = { notes: [], hidden: false };
      class N {
        onclick: unknown = null;
        constructor(title: string, opts?: NotificationOptions) {
          w.__spy.notes.push(`${title}|${opts?.body ?? ''}`);
        }
        close(): void {}
        static get permission(): NotificationPermission {
          return 'granted';
        }
        static requestPermission(): Promise<NotificationPermission> {
          return Promise.resolve('granted');
        }
      }
      Object.defineProperty(window, 'Notification', { value: N, configurable: true });
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (w.__spy.hidden ? 'hidden' : 'visible') });
      Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => !w.__spy.hidden });
      localStorage.setItem(`lem.workspace.notify.v1.${u}`, 'on');
      localStorage.setItem(`lem.workspace.signins.v1.${u}`, JSON.stringify([own]));
    },
    { d: D, u: U1, own: OWN },
  );
}

const notes = (page: Page) => page.evaluate(() => (window as unknown as { __spy: Spy }).__spy.notes);
const setHidden = (page: Page, hidden: boolean) =>
  page.evaluate((h) => {
    (window as unknown as { __spy: Spy }).__spy.hidden = h;
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);

test('a sign-in made while the dashboard is hidden is notified without the page shown', async ({ page }) => {
  await hiddenPage(page);
  let ids = [OWN];
  let reads = 0;
  await page.route(`${D}/v1/sessions`, (r: Route) => {
    reads++;
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(sessionsOf(ids)) });
  });
  await page.clock.install();
  await signIn(page);
  await expect.poll(() => reads).toBeGreaterThan(0);
  await setHidden(page, true);
  ids = [OWN, OTHER];
  const before = reads;
  // Past the hidden read's minute and its jitter.
  await page.clock.fastForward(70_000);
  await expect.poll(() => reads).toBeGreaterThan(before);
  await expect.poll(() => notes(page)).toEqual(['Lem|New sign-in to your account']);
});

test('[secure] signed out while hidden: the first 401 stops the slow reads', async ({ page }) => {
  await hiddenPage(page);
  let out = false;
  let reads = 0;
  await page.route(`${D}/v1/sessions`, (r: Route) => {
    reads++;
    return out
      ? r.fulfill({
          status: 401,
          contentType: 'application/problem+json',
          body: JSON.stringify({ type: 'about:blank', title: 'Unauthenticated', status: 401, code: 'unauthenticated' }),
        })
      : r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(sessionsOf([OWN])) });
  });
  await page.clock.install();
  await signIn(page);
  await expect.poll(() => reads).toBeGreaterThan(0);
  await setHidden(page, true);
  out = true;
  const before = reads;
  await page.clock.fastForward(70_000);
  await expect.poll(() => reads).toBe(before + 1);
  for (let i = 0; i < 5; i++) await page.clock.fastForward(70_000);
  await page.waitForTimeout(500);
  expect(reads, `${SECURE} reads after a 401 while hidden`).toBe(before + 1);
});
