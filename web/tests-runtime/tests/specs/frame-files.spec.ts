// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What a terminal's frame asks the control plane for on a first visit. Every pane is a frame with
// files of its own, and nginx counts them all against one address: a file more in each is one
// terminal fewer that a workspace opens at once without a refusal.

import type { Page } from '@playwright/test';
import { STORY, agent, layoutButton, terminal, units } from '../lib/agent.ts';
import { expect, test } from '../lib/fixtures.ts';
import { offerOpens } from '../lib/opens.ts';
import { RES, activateFrame, originOf } from '../lib/rt.ts';
import { FRESH, setup } from '../lib/setup.ts';

// The page, xterm.js and its addons, and Lem's own files, with everything a current engine offers its owner.
const TERMINAL = 17;
// And the typeface of the conversation, in two weights.
const AGENT_VIEW = 19;

test.beforeEach(async () => {
  await agent.on();
  await setup(FRESH);
  await offerOpens();
});
test.afterEach(async () => {
  await agent.off();
  await setup(null);
  await offerOpens(false);
});

async function watched(page: Page): Promise<string[]> {
  const origin = await originOf(RES.termA);
  const files: string[] = [];
  page.on('request', (r) => {
    const u = new URL(r.url());
    if (u.origin === origin) files.push(u.pathname);
  });
  return files;
}

// Asked for once the stream has opened.
const LAST = ['agent.css', 'agent-view.js', 'agent-ask.css', 'open-stream.js'];
const named = (files: string[], name: string) => files.filter((f) => f.endsWith(`/${name}`)).length;

async function within(files: string[], most: number): Promise<void> {
  await expect.poll(() => LAST.map((n) => named(files, n))).toEqual(LAST.map(() => 1));
  expect(files.length, `${files.length} files, ${most} allowed:\n${files.join('\n')}`).toBeLessThanOrEqual(most);
  expect(new Set(files).size, `a file asked for twice:\n${files.join('\n')}`).toBe(files.length);
}

test('a terminal loads few files, no agent in it', async ({ page }) => {
  const files = await watched(page);
  await terminal(page);
  await within(files, TERMINAL);
});

test('a terminal shown as its conversation loads few files', async ({ page }) => {
  await agent.session();
  await agent.say(...STORY);
  const files = await watched(page);
  const f = await terminal(page);
  await activateFrame(page, f);
  await layoutButton(f, 'Agent').click();
  await expect(units(f).last()).toBeVisible();
  await f.evaluate(() => document.fonts.ready.then(() => undefined));
  await within(files, AGENT_VIEW);
});
