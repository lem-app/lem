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
    await expect(f.getByText(`${who} is asking something in the terminal`, { exact: true })).toBeVisible();
    await expect(f.locator('body')).not.toContainText('Your bank');
    await agent.say(state('idle'));
    await expect(field).toBeVisible();
  }
  await expect(view(f)).toBeVisible();
});
