// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The agent's work, told quietly: the calls between two of its messages in one line, what failed
// apart, what it does now with its time at the foot, and how much a turn changed at its end.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { activateFrame } from '../lib/rt.ts';
import { SESSION, agent, edited, layoutButton, live, result, says, sent, state, terminal, tool, units, user, type Event } from '../lib/agent.ts';

test.beforeEach(async () => {
  await agent.on();
  await agent.can('send', 'queue', 'interrupt', 'decide');
});
test.afterEach(() => agent.off());

const file = (name: string) => `${SESSION.cwd}/${name}`;
const read = (id: string, name: string): Event[] => [tool(id, 'Read', { file_path: file(name) }), result(id, 'export …')];
const ran = (id: string, command: string, text = '', state = 'done'): Event[] => [tool(id, 'Bash', { command }), result(id, text, { state })];
const thought = (id: string, text: string, done = true): Event => ({ kind: 'message', id, at: 1, role: 'thinking', text, done });

const lines = (f: Frame) => f.locator('.lem-agent-units .lem-agent-line:visible');
const ends = (f: Frame) => f.locator('.lem-agent-end');

async function opened(page: Page, ...events: Event[]): Promise<Frame> {
  await agent.session();
  await agent.say(...events);
  const f = await terminal(page);
  await activateFrame(page, f);
  await layoutButton(f, 'Agent').click();
  return f;
}

test('the calls between two messages are one line, a failure stays in sight under it, and each is there for a press', async ({ page }) => {
  const f = await opened(page,
    user('u', 'Fix it'),
    ...read('r1', 'a.ts'), thought('t0', ''), ...read('r2', 'b.ts'), tool('g', 'Grep', { pattern: 'wait' }), result('g', 'a.ts:1'),
    says('a1', 'Found it.'),
    ...edited('e1', 'a.ts', ['-a', '+b', '+c']), ...ran('b1', 'npm test', '1 of 48 failed', 'failed'), ...ran('b2', 'rm -rf x', 'No.', 'refused'),
    ...edited('e2', 'b.ts', ['+d']), ...ran('b3', 'npm test -- b', '48 passed'),
    says('a2', 'All pass.'), state('idle'));
  await expect(lines(f)).toHaveText(['Read 2 files, searched once', 'Edited 2 files, ran 1 command', 'npm testFailed', 'rm -rf xRefused']);
  await expect(f.locator('.lem-agent-diff')).toHaveCount(0);

  await lines(f).nth(1).click();
  await expect(lines(f)).toHaveText(['Read 2 files, searched once', 'Edited 2 files, ran 1 command', 'Edited a.ts+2−1', 'Edited b.ts+1', 'Ran npm test -- b', 'npm testFailed', 'rm -rf xRefused']);
  await expect(f.locator('.lem-agent-path')).toHaveText(['a.ts', 'b.ts']);
  await lines(f).nth(2).click();
  await expect(f.locator('.lem-agent-add')).toHaveText(['+b', '+c']);
  await f.getByRole('button', { name: 'npm test Failed' }).click();
  await expect(units(f).filter({ hasText: 'Edited 2 files' })).toContainText('1 of 48 failed');
  // More work in another run leaves it as it is; closed, it is one line again.
  await agent.say(...ran('b4', 'ls'));
  await expect(lines(f).last()).toHaveText('Ran ls');
  await expect(f.locator('.lem-agent-add')).toHaveText(['+b', '+c']);
  await lines(f).nth(1).click();
  await expect(lines(f)).toHaveText(['Read 2 files, searched once', 'Edited 2 files, ran 1 command', 'npm testFailed', 'rm -rf xRefused', 'Ran ls']);
});

test('a run that grows keeps what was opened, and the keys', async ({ page }) => {
  const f = await opened(page, ...ran('b1', 'ls', 'one.txt'), state('busy'));
  await lines(f).first().click();
  await expect(units(f).first()).toContainText('one.txt');
  await agent.say(...ran('b2', 'pwd', '/home'));
  await expect(lines(f)).toHaveText(['Ran 2 commands', 'Ran ls', 'Ran pwd']);
  await expect(units(f).first()).toContainText('one.txt');
  await expect(f.locator('.lem-agent-scroll')).toBeFocused();
  await lines(f).nth(1).focus();
  await agent.say(...ran('b3', 'id', 'rt'));
  await expect(lines(f)).toHaveText(['Ran 3 commands', 'Ran ls', 'Ran pwd', 'Ran id']);
  await expect(lines(f).nth(1)).toBeFocused();
});

test('what it does now is told at the foot with its time, and in the run only once it is done', async ({ page }) => {
  const began = Date.now() - 42_000;
  const f = await opened(page, user('u', 'Run it 50 times'), tool('b', 'Bash', { command: 'npm test -- --repeat 50' }, { at: began }), state('busy'));
  await expect(live(f)).toHaveText(/^Running npm test -- --repeat 50\s*\d:\d\d$/);
  const ago = () => Math.floor((Date.now() - began) / 1000);
  const least = ago() - 1;
  const [m, s] = (await live(f).locator('.lem-agent-clock').textContent())!.split(':').map(Number) as [number, number];
  expect(m * 60 + s).toBeGreaterThanOrEqual(least);
  expect(m * 60 + s).toBeLessThanOrEqual(ago());
  await expect(lines(f)).toHaveCount(0);
  // It goes on by itself.
  const first = await live(f).textContent();
  await expect(live(f)).not.toHaveText(first!);
  // The one begun last, and the other again after it.
  await agent.say(tool('r', 'Read', { file_path: file('a.ts') }));
  await expect(live(f)).toHaveText(/^Reading a\.ts/);
  await agent.say(result('r', 'x'));
  await expect(live(f)).toHaveText(/^Running npm test/);
  await agent.say(result('b', '2,400 passed'));
  await expect(live(f)).toBeHidden();
  await expect(lines(f)).toHaveText(['Ran 1 command, read 1 file']);
  await agent.say(thought('t', 'Is that', false));
  await expect(live(f)).toHaveText(/^Thinking/);
  await expect(lines(f)).toHaveText(['Ran 1 command, read 1 file']);

  // A subagent that writes does not take its own line away; its words are in its fold.
  await agent.say(thought('t', 'Is that all?'), tool('s', 'Agent', { description: 'look around' }), { ...says('s1', 'Looking', false), agent: 's' });
  await expect(live(f)).toHaveText(/^Subagent: look around/);
  await agent.say({ ...says('s1', 'Looking.'), agent: 's' }, result('s', 'Nothing.'));
  // Left without a result, it is not said to go on.
  await agent.say(...ran('b2', 'ls'), tool('b3', 'Bash', { command: 'sleep 9' }), state('idle'));
  await expect(live(f)).toBeHidden();
  await agent.say(result('b3', '', { state: 'stopped' }));
  await expect(lines(f).last()).toHaveText('sleep 9Stopped');
});

test('the wait for a yes is not the time a command took', async ({ page }) => {
  const f = await opened(page, tool('b', 'Bash', { command: 'npm publish' }, { at: Date.now() - 600_000 }),
    { kind: 'approval', id: 'p', at: 1, tool: 'b', name: 'Bash', input: { command: 'npm publish' }, reason: '', state: 'open', choices: ['allow', 'deny'] }, state('waiting', { waiting_for: 'permission' }));
  await expect(f.locator('.lem-agent-decide')).toBeVisible();
  await expect(live(f)).toBeHidden();
  await agent.say({ kind: 'approval', id: 'p', at: 1, tool: 'b', name: 'Bash', input: { command: 'npm publish' }, reason: '', state: 'allowed', choices: [] }, state('busy'));
  await expect(live(f)).toHaveText(/^Running npm publish\s*0:\d\d$/);
});

test('a turn that changed files ends with how much, once, after its last words', async ({ page }) => {
  const f = await opened(page,
    user('u1', 'Fix it'), ...edited('e1', 'a.ts', ['-a', '+b', '+c']), ...edited('e2', 'a.ts', ['+d']), ...edited('e3', 'b.ts', ['-x']),
    tool('e4', 'Edit', { file_path: file('c.ts'), old_string: 'a', new_string: 'b' }), result('e4', 'no', { state: 'failed' }), says('a1', 'Done.'),
    user('u2', 'Thanks'), says('a2', 'Any time.'),
    user('u3', 'One more'), ...edited('e5', 'c.ts', ['+z']), state('busy'));
  const all = () => f.locator('.lem-agent-list > .lem-agent-units > .lem-agent-unit').allTextContents();
  await expect(ends(f)).toHaveText(['2 files changed+3−2']);
  expect((await all()).indexOf('2 files changed+3−2')).toBe((await all()).indexOf('Thanks') - 1);
  await agent.say(state('idle'));
  await expect(ends(f)).toHaveText(['2 files changed+3−2', '1 file changed+1']);
  // Words that come after the session is idle, and work that goes on by itself: still at the end.
  await agent.say(says('a3', 'Done too.'));
  await expect.poll(all).toEqual(expect.arrayContaining(['Done too.']));
  expect((await all()).at(-1)).toBe('1 file changed+1');
  await agent.say(state('busy'), ...edited('e6', 'd.ts', ['+y']));
  await expect(ends(f)).toHaveCount(1);
  await agent.say(state('idle'));
  await expect(ends(f)).toHaveText(['2 files changed+3−2', '2 files changed+2']);
  await agent.say(sent('u4', 'Good'));
  await expect(units(f).last()).toHaveText('Good');
  await expect(ends(f)).toHaveText(['2 files changed+3−2', '2 files changed+2']);
});

test('scrolled up, a turn that ends and goes on moves nothing', async ({ page }) => {
  const f = await opened(page, user('u', 'Fix it'), ...edited('e', 'a.ts', ['+b']), ...Array.from({ length: 60 }, (_, i) => says(`m${i}`, `message ${i}`)), state('idle'));
  await expect(ends(f)).toBeVisible();
  await f.locator('.lem-agent-scroll').evaluate((e) => { e.scrollTop = -300; });
  await expect(f.locator('.lem-agent-down')).toHaveText('Latest');
  const top = () => units(f).filter({ hasText: 'message 40' }).evaluate((u) => u.getBoundingClientRect().top);
  const before = await top();
  await agent.say(state('busy'), says('n', 'more'));
  await expect(ends(f)).toHaveCount(0);
  await expect(f.locator('.lem-agent-down')).toHaveText('1 new');
  expect(Math.abs((await top()) - before), 'what was being read moved').toBeLessThanOrEqual(1);
  await agent.say(state('idle'));
  await expect(ends(f)).toHaveCount(1);
  await expect(f.locator('.lem-agent-down')).toHaveText('1 new');
  expect(Math.abs((await top()) - before), 'what was being read moved').toBeLessThanOrEqual(1);
});

test('the end of a turn dropped as too old goes with it', async ({ page }) => {
  const f = await opened(page, user('u', 'Fix it'), ...edited('e', 'a.ts', ['+b']), user('v', 'Go on'));
  await expect(ends(f)).toHaveCount(1);
  for (let n = 0; n < 4600; n += 460) {
    await agent.say(...Array.from({ length: 460 }, (_, i) => says(`m${n + i}`, `m ${n + i}`)));
    await expect(units(f).last()).toHaveText(`m ${n + 459}`);
  }
  await f.locator('.lem-agent-scroll').focus();
  await page.keyboard.press('Home');
  await expect(units(f).first()).toHaveText(/^m \d+$/);
  await expect(units(f).first()).toBeInViewport();
  await expect(ends(f)).toHaveCount(0);
});
