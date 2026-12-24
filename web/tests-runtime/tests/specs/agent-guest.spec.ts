// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The Agent view with two people on one terminal: the owner and a guest who may type. Every user
// message is shown alike, wherever it was written. A link to the owner's machine is the owner's.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, activateFrame, resourceFrame, tab } from '../lib/rt.ts';
import { openAsViewer } from '../lib/viewer.ts';
import { pressArmed } from '../lib/local-link.ts';
import { agent, layoutButton, says, sent, terminal, units, user } from '../lib/agent.ts';

test.beforeEach(async () => {
  await agent.on();
  await agent.can('send', 'queue', 'interrupt');
});
test.afterEach(() => agent.off());

const field = (f: Frame) => f.locator('.lem-box-field');

async function inView(page: Page, f: Frame): Promise<Frame> {
  await activateFrame(page, f);
  await layoutButton(f, 'Agent').click();
  await expect(field(f)).toBeVisible();
  return f;
}

const owner = async (page: Page) => inView(page, await terminal(page));
async function guest(page: Page): Promise<Frame> {
  await openAsViewer(page, { typist: true });
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  return inView(page, f);
}

test('a guest who may type: a user message is its words alone, wherever it was written, before and after a reload', async ({ page }) => {
  await agent.session();
  await agent.say(user('u1', 'typed in the terminal'), sent('u2', 'sent from another page'));
  const f = await guest(page);
  await expect(units(f)).toHaveText(['typed in the terminal', 'sent from another page']);
  await field(f).click();
  await page.keyboard.type('Run it again');
  await page.keyboard.press('Enter');
  await expect(field(f)).toHaveValue('');
  await agent.say(sent('u3', 'Run it again'), says('a1', 'Done.'));
  const said = ['typed in the terminal', 'sent from another page', 'Run it again', 'Done.'];
  await expect(units(f)).toHaveText(said);
  // The user's own words stand at the right.
  const [list, own] = await Promise.all([f.locator('.lem-agent-list').boundingBox(), units(f).nth(2).boundingBox()]);
  expect(own!.x).toBeGreaterThan(list!.x + list!.width / 2);
  await page.reload();
  await expect(units(await resourceFrame(page, RES.termA))).toHaveText(said);
});

test('a localhost link in the conversation opens the owner’s app on its port', async ({ page }) => {
  await agent.session();
  await agent.say(says('a1', 'The server is up at http://localhost:8080/admin'));
  const f = await owner(page);
  await f.locator('.lem-agent a', { hasText: 'localhost:8080' }).click();
  // A page of the app: the dashboard asks with the whole address, and nothing opens before the click.
  await expect(page.getByTestId('link-address')).toHaveText('localhost:8080/admin');
  await expect(tab(page, RES.a1)).toHaveCount(0);
  await pressArmed(page);
  // termA's machine serves an app on 8080 (RES.a1): it opens beside the terminal.
  await expect(tab(page, RES.a1)).toHaveCount(1, { timeout: 15_000 });
  await expect(page.getByTestId('link-away')).toHaveCount(0);
});

test('a guest’s localhost link says it opens on the owner’s machine only, and gives the guest nothing', async ({ page }) => {
  await agent.session();
  await agent.say(says('a1', 'The server is up at http://localhost:8080/admin'));
  const g = await guest(page);
  await g.locator('.lem-agent a', { hasText: 'localhost:8080' }).click();
  const note = page.getByTestId('link-away');
  await expect(note).toHaveText(/This link opens on the owner's machine only\./);
  await expect(page.getByTestId('link-ask')).toHaveCount(0);
  await page.waitForTimeout(500);
  await expect(tab(page, RES.a1)).toHaveCount(0);
  await note.getByRole('button', { name: 'Dismiss' }).click();
  await expect(note).toHaveCount(0);
});
