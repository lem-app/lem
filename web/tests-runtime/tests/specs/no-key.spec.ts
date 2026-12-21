// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A guest (anything opened through a share) holds no key of this browser, and a resource's own tab
// holds only what the dashboard handed it: without that, neither can prove itself to a machine.
// They do not connect, say so in fixed words, and nothing reaches the machine.

import { expect, test } from '../lib/fixtures.ts';
import { SHARED_APP, asAppGuest } from '../lib/guest-app.ts';
import { RES, cpState, go, setGlobalHooks, signIn, since, tab, workspace } from '../lib/rt.ts';
import { shellAt, tabRt } from '../lib/tab-shell.ts';

const GUEST_TEXT = "What others share with you can't be opened right now.";
const TAB_TEXT = 'This tab can\'t connect on its own. Open it from your Lem dashboard.';

async function signalingSince(t0: number) {
  return since((await cpState()).signaling_in, t0).map((m) => m.type);
}

test('a shared app: the pane says it cannot be opened, and no answer reaches the machine', async ({ page }) => {
  await asAppGuest(page);
  await signIn(page);
  const t0 = Date.now();
  await go(page, '/shared');
  await page.getByRole('list', { name: 'Shared with you' }).getByRole('button', { name: `Open ${SHARED_APP.label}` }).click();
  await expect(tab(page, SHARED_APP)).toHaveAttribute('data-status', 'failed');
  await expect(workspace(page).getByText(GUEST_TEXT, { exact: true })).toBeVisible();
  const s = await cpState();
  expect(since(s.connections, t0), 'a permit was asked for').toEqual([]);
  expect(await signalingSince(t0)).not.toContain('connection.answer');
});

test.describe('a resource in its own tab', () => {
  test.beforeEach(async () => {
    await setGlobalHooks(['own-tab', 'lem-shell']);
    await tabRt('reset');
  });
  test.afterEach(async () => {
    await setGlobalHooks([]);
  });

  // The dashboard seals the browser's grant to the tab with a secret the control plane never saw;
  // a land address whose grant was changed on the way, or that carries none, gives the tab nothing
  // to prove itself with.
  for (const [how, change] of [
    ['its seal altered', 'alter'],
    ['no grant', 'strip'],
  ] as const) {
    test(`an owner's tab whose land address has ${how} says it cannot connect on its own, and nothing reaches the machine`, async ({ page, context }) => {
      // What the dashboard sent, so the test knows it changed a grant that was there.
      const landed: string[][] = [];
      await context.exposeBinding('__rtLanded', (_src, names: string[]) => {
        landed.push(names);
      });
      await context.addInitScript((change) => {
        if (location.pathname !== '/__lem/tab/land') return;
        const parts = location.hash.slice(1).split('&');
        (window as unknown as { __rtLanded: (v: string[]) => void }).__rtLanded(parts.map((x) => x.slice(0, x.indexOf('='))));
        const kept =
          change === 'strip'
            ? parts.filter((x) => !/^[drm]=/.test(x))
            : parts.map((x) => (x.startsWith('m=') ? `m=${x[2] === 'A' ? 'B' : 'A'}${x.slice(3)}` : x));
        // Before the shell reads it: the shell is the page's first script.
        history.replaceState(null, '', `${location.pathname}#${kept.join('&')}`);
      }, change);
      await signIn(page);
      const t0 = Date.now();
      const p = await shellAt(context, RES.a1);
      await expect(p.getByTestId('tab-status')).toHaveAttribute('data-status', 'failed', { timeout: 30_000 });
      await expect(p.getByText(TAB_TEXT, { exact: true })).toBeVisible();
      expect(landed, 'the dashboard handed the tab no grant to change').toEqual([['i', 'c', 'd', 'r', 'm']]);
      const s = await cpState();
      expect(since(s.connections, t0), 'a permit was asked for').toEqual([]);
      expect(await signalingSince(t0)).not.toContain('connection.answer');
    });
  }
});
