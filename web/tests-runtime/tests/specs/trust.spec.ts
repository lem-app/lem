// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The browser trusts a machine only by the key it pinned when the two were linked: without a pin
// it asks for nothing, and an offer the pinned key did not sign gets no answer.

import { expect, test } from '../lib/fixtures.ts';
import { allPins, seedPins } from '../lib/pins.ts';
import { RES, U1, cpState, openFromMachine, signIn, since, tab, workspace } from '../lib/rt.ts';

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
