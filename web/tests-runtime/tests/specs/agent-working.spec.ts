// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The mark at the foot of the Agent view while the agent works, writes no words and does nothing
// that has a name, which is told there instead (agent-quiet.spec.ts): from
// the message taken to the first words, again in a pause of the same turn, never while it asks
// the person something, and gone with the turn, the session or the stream. Driven by the
// session's own state, never by a timer. A guest who sees the view sees it too.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, activateFrame, resourceFrame } from '../lib/rt.ts';
import { openAsViewer } from '../lib/viewer.ts';
import { agent, delta, layoutButton, live, result, says, sent, state, terminal, tool, units, user, type Event } from '../lib/agent.ts';

test.beforeEach(async () => {
  await agent.on();
  await agent.can('send', 'queue', 'interrupt', 'decide');
  await agent.outcome({ ok: true });
});
test.afterEach(() => agent.off());

const mark = (f: Frame) => f.locator('.lem-agent-working');
const said = (f: Frame) => f.locator('.lem-agent-unseen[role="status"]');
const field = (f: Frame) => f.locator('.lem-box-field');
const animation = (f: Frame) => mark(f).locator('span').first().evaluate((e) => getComputedStyle(e).animationName);
const approval: Event = { kind: 'approval', id: 'p1', at: 1, tool: 't2', name: 'Bash', input: { command: 'rm -rf build' }, reason: '', state: 'open', choices: ['allow', 'deny'] };

async function inView(page: Page, f: Frame): Promise<Frame> {
  await activateFrame(page, f);
  await layoutButton(f, 'Agent').click();
  await expect(units(f).last()).toContainText('Ready when you are.');
  return f;
}

test('the owner: shown from the message taken to the first words and in each pause, gone while written, asked, idle or ended', async ({ page }) => {
  await agent.session();
  await agent.say(user('u0', 'Hello'), says('a0', 'Ready when you are.'), state('idle'));
  const f = await inView(page, await terminal(page));
  await expect(mark(f)).toBeHidden();
  await expect(said(f)).toHaveText('');
  const last = units(f).filter({ hasText: 'Ready when you are.' });
  const before = (await last.boundingBox())!.y;

  // Taken while the session is idle: the turn is on its way before the session says busy.
  await field(f).click();
  await page.keyboard.type('Run the tests');
  await page.keyboard.press('Enter');
  await expect(mark(f)).toBeVisible();
  await expect(said(f)).toHaveText('Working');
  // Nothing moved for it: it lies in the room kept at the foot.
  const box = await mark(f).boundingBox();
  expect(box!.height).toBeLessThan(12);
  expect(box!.width).toBeLessThan(40);
  expect((await last.boundingBox())!.y, 'the conversation moved as the mark came').toBe(before);
  await expect(mark(f)).toHaveCSS('pointer-events', 'none');
  await expect(mark(f)).toHaveAttribute('aria-hidden', 'true');
  expect(await animation(f)).toBe('lem-agent-working');

  await agent.say(sent('u1', 'Run the tests'), state('busy'));
  await expect(mark(f)).toBeVisible();
  // Words being written are the sign: no mark beside them.
  await agent.say(says('a1', 'Running', false));
  await expect(mark(f)).toBeHidden();
  await agent.say(delta('a1', ' them now.'));
  await expect(units(f).last()).toContainText('Running them now.');
  await expect(mark(f)).toBeHidden();
  await agent.say(says('a1', 'Running them now.'));
  await expect(mark(f)).toBeVisible();
  // A call whose input is still written, then runs: the step itself is told, in the same place.
  await agent.say(tool('t1', 'Bash', undefined, { state: 'writing' }));
  await expect(live(f)).toHaveText('Running a command');
  await expect(mark(f)).toBeHidden();
  const y = (await units(f).filter({ hasText: 'Running them now.' }).boundingBox())!.y;
  await agent.say(tool('t1', 'Bash', { command: 'npm test' }));
  await expect(live(f)).toContainText('Running npm test');
  await expect(mark(f)).toBeHidden();
  await expect(said(f)).toHaveText('Working');
  expect((await units(f).filter({ hasText: 'Running them now.' }).boundingBox())!.y).toBe(y);
  await agent.say(result('t1', '12 passed'));
  await expect(live(f)).toBeHidden();
  await expect(mark(f)).toBeVisible();
  // Said once a turn, not at each pause.
  await expect(said(f)).toHaveText('Working');

  // Asked: what it asks has its own place.
  await agent.say(approval, state('waiting', { waiting_for: 'permission' }));
  await expect(f.locator('.lem-agent-decide')).toBeVisible();
  await expect(mark(f)).toBeHidden();
  await expect(said(f)).toHaveText('');
  await agent.say({ ...approval, state: 'allowed' }, state('busy'));
  await expect(mark(f)).toBeVisible();
  await expect(said(f)).toHaveText('Working');

  // Still, where motion is not wanted.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  expect(await animation(f)).toBe('none');
  await expect(mark(f)).toBeVisible();
  await page.emulateMedia({ reducedMotion: 'no-preference' });

  // The turn ends.
  await agent.say(says('a2', 'All 12 pass.'), state('idle'));
  await expect(mark(f)).toBeHidden();
  await expect(said(f)).toHaveText('');

  // Busy again, and the stream lost and opened again: the state told anew drives it.
  await agent.say(state('busy'));
  await expect(mark(f)).toBeVisible();
  await agent.break('unavailable');
  await agent.say(says('a3', 'Back.'));
  await expect(units(f).last()).toContainText('Back.');
  await expect(mark(f)).toBeVisible();

  // The session ends with its terminal.
  await agent.end();
  await expect(f.locator('.lem-agent-status')).toHaveText('Ended');
  await expect(mark(f)).toBeHidden();
});

test('a message the session refused starts nothing', async ({ page }) => {
  await agent.session();
  await agent.say(user('u0', 'Hello'), says('a0', 'Ready when you are.'), state('idle'));
  const f = await inView(page, await terminal(page));
  await agent.outcome({ ok: false, code: 'failed' });
  await field(f).click();
  await page.keyboard.type('Run the tests');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await agent.actions(0)).some((a) => a['text'] === 'Run the tests')).toBe(true);
  await expect(mark(f)).toBeHidden();
});

test('a guest who sees the view sees the same mark', async ({ page }) => {
  await agent.session();
  await agent.say(user('u0', 'Hello'), says('a0', 'Ready when you are.'), state('busy'));
  // A guest who may type: a view-only guest is offered no conversation.
  await openAsViewer(page, { typist: true });
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  await inView(page, f);
  await expect(mark(f)).toBeVisible();
  await expect(said(f)).toHaveText('Working');
  await agent.say(says('a1', 'Looking', false));
  await expect(mark(f)).toBeHidden();
  await agent.say(says('a1', 'Looking.'), state('idle'));
  await expect(mark(f)).toBeHidden();
});
