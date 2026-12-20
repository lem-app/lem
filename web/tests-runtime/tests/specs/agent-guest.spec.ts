// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The Agent view with two people on one terminal: the owner and a guest who may type. A message
// says where it was written, never by whom, and a link to the owner's machine is the owner's.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, activateFrame, resourceFrame, tab } from '../lib/rt.ts';
import { openAsViewer } from '../lib/viewer.ts';
import { agent, layoutButton, says, sent, terminal, units, user } from '../lib/agent.ts';

test.beforeEach(async () => {
  await agent.on();
  await agent.can('send', 'queue', 'interrupt');
});
test.afterEach(() => agent.off());

const field = (f: Frame) => f.locator('.lem-box-field');
const who = (f: Frame) => units(f).locator('.lem-agent-who');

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

for (const [name, open] of [['the owner', owner], ['a guest who may type', guest]] as const) {
  test(`${name}: "You" only for what this page sent, and after a reload where it came from`, async ({ page }) => {
    await agent.session();
    await agent.say(user('u1', 'typed in the terminal'), sent('u2', 'sent from another page'), { ...user('u3', 'from a script'), source: 'other' });
    const f = await open(page);
    await expect(who(f)).toHaveText(['From the terminal', 'From Lem', 'From elsewhere']);
    // The other person sends the same words as this page has on its way: the first copy back is
    // taken as this page's, as the box takes it.
    await field(f).click();
    await page.keyboard.type('Run it again');
    await page.keyboard.press('Enter');
    await expect(field(f)).toHaveValue('');
    await agent.say(sent('u4', 'Run it again'), says('a1', 'Done.'), sent('u5', 'Run it again'));
    await expect(units(f)).toHaveCount(6);
    await expect(who(f)).toHaveText(['From the terminal', 'From Lem', 'From elsewhere', 'You', 'From Lem']);
    // A reload forgets what this page sent: none of it is "You" any more.
    await page.reload();
    const g = await resourceFrame(page, RES.termA);
    await expect(units(g)).toHaveCount(6);
    await expect(who(g)).toHaveText(['From the terminal', 'From Lem', 'From elsewhere', 'From Lem', 'From Lem']);
  });
}

test('a localhost link in the conversation opens the owner’s app on its port', async ({ page }) => {
  await agent.session();
  await agent.say(says('a1', 'The server is up at http://localhost:8080/admin'));
  const f = await owner(page);
  await f.locator('.lem-agent a', { hasText: 'localhost:8080' }).click();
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
