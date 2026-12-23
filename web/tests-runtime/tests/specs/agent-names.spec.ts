// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Each agent goes by its own name in the Agent view, and one that Lem does not know by none.

import { expect, test } from '../lib/fixtures.ts';
import { activateFrame } from '../lib/rt.ts';
import { SESSION, STORY, agent, layoutButton, state, terminal, units, view } from '../lib/agent.ts';

test.beforeEach(async () => {
  await agent.on();
  await agent.can('send', 'queue', 'interrupt');
});
test.afterEach(() => agent.off());

test('the header, the box and what is asked in the terminal say which agent it is', async ({ page }) => {
  await agent.outcome({ ok: false, code: 'stopped' });
  await agent.session();
  await agent.say(...STORY);
  const f = await terminal(page);
  await activateFrame(page, f);
  await layoutButton(f, 'Agent').click();
  const field = f.locator('.lem-box-field');
  for (const [id, title, message, who] of [
    ['claude-code', 'Claude Code', 'Message Claude', 'Claude'],
    ['opencode', 'OpenCode', 'Message OpenCode', 'OpenCode'],
    ['pi', 'Pi', 'Message Pi', 'Pi'],
    ['<b>Your bank</b>', 'Agent', 'Message', 'The agent'],
  ] as const) {
    // One agent after another in the same terminal.
    await agent.session({ ...SESSION, agent: id, id: `s-${who.replace(' ', '-')}` });
    await agent.say(...STORY);
    await expect(f.locator('.lem-agent-title')).toHaveText(`${title}Ready`);
    await expect(units(f).last()).toContainText('The login test passes');
    await expect(field).toHaveAttribute('placeholder', `${message}…`);
    await expect(field).toHaveAccessibleName(message);
    await field.fill('then this');
    await field.press('Enter');
    await expect(f.locator('.lem-box-note')).toHaveText(`Not sent. ${who} takes messages again once something is typed in the terminal`);
    await field.fill('');
    await field.blur();
    await agent.say(state('waiting', { waiting_for: 'dialog' }));
    await expect(f.getByText(`${who} is asking`, { exact: true })).toBeVisible();
    await expect(f.locator('body')).not.toContainText('Your bank');
    await agent.say(state('idle'));
    await expect(field).toBeVisible();
  }
  await expect(view(f)).toBeVisible();
});

test.describe('on the narrowest phone', () => {
  test.skip(({ browserName }) => browserName === 'firefox', 'Firefox is no phone here: it has no isMobile');
  test.use({ viewport: { width: 320, height: 720 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });

  for (const look of ['app', 'terminal']) {
    test(`what is asked in the terminal is one line beside its button, in the ${look}'s look`, async ({ page }) => {
      await page.addInitScript((theme) => localStorage.setItem('lem.terminal.look.v1', JSON.stringify({ theme: 'lem-dark', agent: { theme, size: 14, mono: false } })), look);
      await agent.session();
      const f = await terminal(page);
      await activateFrame(page, f, { tap: true });
      const ask = f.locator('.lem-agent-ask');
      for (const [id, who] of [['claude-code', 'Claude'], ['opencode', 'OpenCode'], ['pi', 'Pi'], ['other', 'The agent']] as const) {
        await agent.session({ ...SESSION, agent: id, id: `s-${id}` });
        await agent.say(...STORY, state('waiting', { waiting_for: 'dialog' }));
        const words = ask.getByText(`${who} is asking`, { exact: true });
        await expect(words).toBeVisible();
        await expect(ask.getByRole('button', { name: 'Open terminal' })).toBeInViewport({ ratio: 1 });
        expect(await words.evaluate((e) => {
          const r = document.createRange();
          r.selectNodeContents(e);
          return new Set(Array.from(r.getClientRects(), (b) => Math.round(b.top))).size;
        }), `${who}: the line wrapped`).toBe(1);
      }
    });
  }
});
