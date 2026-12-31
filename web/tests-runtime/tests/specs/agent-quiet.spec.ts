// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The agent's work, told quietly: the calls between two of its messages in one line, what failed
// apart, what it does now with its time at the foot, and how much a turn changed at its end.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, activateFrame, resourceFrame } from '../lib/rt.ts';
import { SESSION, agent, edited, frameHeld, layoutButton, live, result, says, sent, state, terminal, tool, units, user, type Event } from '../lib/agent.ts';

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
const ends = (f: Frame) => f.locator('.lem-agent-end-said');

async function opened(page: Page, ...events: Event[]): Promise<Frame> {
  await agent.session();
  await agent.say(...events);
  const f = await terminal(page);
  await activateFrame(page, f);
  await layoutButton(f, 'Agent').click();
  return f;
}

/** The page loaded again: what it draws of the same events is what it drew live. */
async function reloaded(page: Page, last: string): Promise<Frame> {
  await page.reload();
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-agent-units').first()).toContainText(last);
  return f;
}
/** What is in sight of the conversation, a unit each, and what stands at its foot. To be polled: a
 *  unit just drawn rests before it is drawn again. */
const drawn = (f: Frame) => f.evaluate(() => {
  const seen = (e: Element) => (e as HTMLElement).innerText.replace(/\s+/g, ' ').replace(/ \d+:\d\d$/, '');
  return [...document.querySelectorAll('.lem-agent-list > .lem-agent-units > .lem-agent-unit:not(.lem-agent-empty)')].map(seen)
    .concat([...document.querySelectorAll('.lem-agent-live:not([hidden]), .lem-agent-working:not([hidden])')].map((e) => `foot: ${seen(e)}`));
});
const card = (st: string, on = 'b'): Event => ({ kind: 'approval', id: `p-${on}`, at: 1, tool: on, name: 'Bash', input: { command: 'npm publish' }, reason: '', state: st, choices: st === 'open' ? ['allow', 'deny'] : [] });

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

for (const [how, word] of [['failed', 'Failed'], ['refused', 'Refused']] as const) {
  test(`a patch that was ${how} opens to what it asked for`, async ({ page }) => {
    const f = await opened(page, tool('p', 'Edit', { patchText: '*** Begin Patch\n*** Update File: a.ts\n@@\n-a\n+b\n*** End Patch' }), state('busy'));
    await expect(live(f)).toContainText('Editing a file');
    await agent.say(result('p', 'No such line.', { state: how }));
    await expect(lines(f)).toHaveText([`Edit a file${word}`]);
    await f.getByRole('button', { name: 'Edit a file' }).press('Enter');
    await expect(f.locator('.lem-agent-pre')).toHaveText(['patchText: *** Begin Patch\n*** Update File: a.ts\n@@\n-a\n+b\n*** End Patch', 'No such line.'], { useInnerText: true });
  });
}

test('a change that worked and has no lines says nothing under it', async ({ page }) => {
  const f = await opened(page, tool('p', 'Edit', { file_path: file('moved.ts') }), result('p'));
  await f.getByRole('button', { name: 'Edited moved.ts' }).press('Enter');
  await expect(f.locator('.lem-agent-call')).toBeVisible();
  await expect(f.locator('.lem-agent-call')).toHaveText('');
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
  expect((await all()).indexOf('2 files changed+3−2Review')).toBe((await all()).indexOf('Thanks') - 1);
  await agent.say(state('idle'));
  await expect(ends(f)).toHaveText(['2 files changed+3−2', '1 file changed+1']);
  // Words that come after the session is idle, and work that goes on by itself: still at the end.
  await agent.say(says('a3', 'Done too.'));
  await expect.poll(all).toEqual(expect.arrayContaining(['Done too.']));
  expect((await all()).at(-1)).toBe('1 file changed+1Review');
  await agent.say(state('busy'), ...edited('e6', 'd.ts', ['+y']));
  await expect(ends(f)).toHaveCount(1);
  await agent.say(state('idle'));
  await expect(ends(f)).toHaveText(['2 files changed+3−2', '2 files changed+2']);
  await agent.say(sent('u4', 'Good'));
  await expect(units(f).last()).toHaveText('Good');
  await expect(ends(f)).toHaveText(['2 files changed+3−2', '2 files changed+2']);
});

test('scrolled up, a turn that ends and goes on moves nothing', async ({ page }) => {
  const frames = await frameHeld(page);
  const f = await opened(page, user('u', 'Fix it'), ...edited('e', 'a.ts', ['+b']), ...Array.from({ length: 60 }, (_, i) => says(`m${i}`, `message ${i}`)), state('idle'));
  await expect(ends(f)).toBeVisible();
  const top = () => units(f).filter({ hasText: 'message 40' }).evaluate((u) => u.getBoundingClientRect().top);
  await frames.scroll(f, -300);
  const before = await top();
  await agent.say(state('busy'), says('n', 'more'));
  await expect(ends(f)).toHaveCount(0);
  await frames.let(f);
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

for (const how of ['done', 'failed'] as const) {
  test(`what is read in the output of a call that is ${how} stays where it is when more is done`, async ({ page }) => {
    const long = Array.from({ length: 39 }, (_, i) => `out ${i}`).join('\n');
    const f = await opened(page, user('u', 'Go on'), says('m', 'So.'), state('busy'), ...ran('b1', 'one', long, how));
    await lines(f).last().click();
    const text = f.locator('.lem-agent-pre').filter({ hasText: 'out 20' });
    await expect(text).toBeVisible();
    await f.locator('.lem-agent-scroll').evaluate(async (e) => {
      e.scrollTop = -150;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    });
    const top = () => text.evaluate((e) => e.getBoundingClientRect().top);
    const before = await top();
    await agent.say(...ran('b2', 'two'));
    await expect(lines(f)).toHaveText(how === 'done' ? ['Ran 2 commands', 'Ran one', 'Ran two'] : ['Ran two', 'oneFailed']);
    expect(Math.abs((await top()) - before), 'what was being read moved').toBeLessThanOrEqual(1);
  });
}

test('a call that waited for a yes has a clock from the yes, and none where nothing says when that was', async ({ page }) => {
  const long = { at: Date.now() - 600_000 };
  const f = await opened(page, user('u', 'Go on'), state('busy'));
  await agent.say(tool('b', 'Bash', { command: 'npm publish' }, long), card('open'), state('waiting', { waiting_for: 'permission' }));
  await expect(live(f)).toBeHidden();
  await agent.say(card('allowed'), state('busy'));
  await expect(live(f)).toHaveText(/^Running npm publish\s*0:0\d$/);
  const g = await reloaded(page, 'npm publish');
  await expect(live(g)).toHaveText('Running npm publish');
  await agent.say(result('b', 'ok'), tool('c', 'Bash', { command: 'sleep 9' }, long));
  await expect(live(g)).toHaveText(/^Running sleep 9/);
  await expect(live(await reloaded(page, 'Ran'))).toHaveText(/^Running sleep 9\s*10:\d\d$/);
});

test('a yes asked for in the terminal alone is no part of the time either', async ({ page }) => {
  const f = await opened(page, user('u', 'Go on'), tool('b', 'Bash', { command: 'npm publish' }, { at: Date.now() - 600_000 }), state('busy'));
  await expect(live(f)).toHaveText(/10:\d\d$/);
  await agent.say(state('waiting', { waiting_for: 'permission' }));
  await expect(live(f)).toBeHidden();
  await agent.say(state('busy'));
  await expect(live(f)).toHaveText(/^Running npm publish\s*0:0\d$/);
  // Of two under way nothing says which was asked about: neither has a clock, however long it goes on.
  await agent.say(tool('c', 'Bash', { command: 'sleep 9' }), state('waiting', { waiting_for: 'permission' }), state('busy'));
  await expect(live(f)).toHaveText(/^Running sleep 9/);
  await f.evaluate(() => {
    const now = Date.now.bind(Date);
    Date.now = () => now() + 60_000;
  });
  await agent.say(says('a', 'So.'));
  await expect(units(f).last()).toHaveText('So.');
  await expect(live(f)).toHaveText('Running sleep 9');
  await agent.say(result('c', ''));
  await expect(live(f)).toHaveText('Running npm publish');
});

test('the clock goes only while something is told at the foot', async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as Window & { rtClocks?: Set<number> };
    const on = (w.rtClocks = new Set<number>());
    const [set, clear] = [w.setInterval.bind(w), w.clearInterval.bind(w)];
    w.setInterval = ((fn: () => void, ms: number) => {
      const id = set(fn, ms) as unknown as number;
      if (ms === 1000 && new Error().stack?.includes('agent-view.js')) on.add(id);
      return id;
    }) as unknown as typeof w.setInterval;
    w.clearInterval = ((id: number) => { on.delete(id); clear(id); }) as typeof w.clearInterval;
  });
  const f = await opened(page, user('u', 'Go on'), tool('b', 'Bash', { command: 'npm publish' }), state('busy'));
  const clocks = () => f.evaluate(() => (window as Window & { rtClocks?: Set<number> }).rtClocks!.size);
  const is = async (n: number) => expect.poll(clocks).toBe(n);
  await is(1);
  await agent.say(card('open'), state('waiting', { waiting_for: 'permission' }));
  await is(0);
  await agent.say(card('allowed'), state('busy'));
  await is(1);
  await agent.say(state('idle'));
  await is(0);
  await agent.say(state('busy'), tool('c', 'Bash', { command: 'sleep 9' }));
  await is(1);
  await agent.end();
  await is(0);
});

test('a call left with no result is not said to run, live or loaded again', async ({ page }) => {
  const f = await opened(page, user('u', 'Go on'), tool('s', 'Agent', { description: 'look' }), { ...tool('s1', 'Bash', { command: 'ls' }), agent: 's' }, tool('b', 'Bash', { command: 'sleep 9' }), state('busy'));
  await units(f).filter({ hasText: 'Subagent' }).locator('.lem-agent-line').first().click();
  await expect(lines(f)).toHaveText(['Subagent: look1 step', 'Running ls']);
  await agent.say(state('idle'));
  await expect(lines(f)).toHaveText(['Subagent: look1 step', 'lsNo result', 'sleep 9No result']);
  await expect(live(f)).toBeHidden();
  await units(f).filter({ hasText: 'Subagent' }).locator('.lem-agent-line').first().click();
  await agent.say(user('u2', 'Next'), state('busy'), says('a', 'Well.'));
  await expect(units(f).last()).toHaveText('Well.');
  await expect(f.locator('.lem-agent-working')).toBeVisible();
  const work = ['Go on', expect.stringContaining('Subagent: look'), 'sleep 9 No result', 'Next', 'Well.', 'foot: '];
  await expect.poll(() => drawn(f)).toEqual(work);
  const g = await reloaded(page, 'Well.');
  await expect(g.locator('.lem-agent-working')).toBeVisible();
  await expect.poll(() => drawn(g)).toEqual(work);
});

test('a change is counted in the turn that made it, live or loaded again', async ({ page }) => {
  const [begins, done] = edited('e1', 'a.ts', ['+1', '+2']) as [Event, Event];
  const f = await opened(page, user('u0', 'First'), begins, state('busy'));
  await expect(live(f)).toHaveText(/^Editing a\.ts/);
  await agent.say(user('u1', 'Second'));
  await expect(units(f).last()).toHaveText('Second');
  await expect(f.locator('.lem-agent-end:visible')).toHaveCount(0);
  await agent.say(done, says('a', 'Done.'), state('idle'));
  await expect(ends(f)).toHaveText(['1 file changed+2']);
  const turns = ['First', 'Edited a.ts +2', '1 file changed +2 Review', 'Second', 'Done.'];
  await expect.poll(() => drawn(f)).toEqual(turns);
  const g = await reloaded(page, 'Done.');
  await expect.poll(() => drawn(g)).toEqual(turns);
});

test('a message being written parts two calls before it has a word', async ({ page }) => {
  const f = await opened(page, user('u', 'Go on'), ...ran('b1', 'ls'), says('a', '', false), ...ran('b2', 'pwd'), state('busy'));
  await expect(lines(f)).toHaveText(['Ran ls', 'Ran pwd']);
  await agent.say(says('a', 'Between.'));
  await expect(units(f)).toHaveText(['Go on', 'Ran ls', 'Between.', 'Ran pwd']);
});

test('what was cut off on its way is not counted as if it were known', async ({ page }) => {
  const f = await opened(page, user('u', 'Go on'),
    tool('w', 'Write', undefined, { cut: true }), result('w', 'ok'), tool('w2', 'Write', undefined, { cut: true }), result('w2', 'ok'),
    tool('r', 'Edit', { file_path: file('a.ts'), old_string: 'x', new_string: 'y', replace_all: true }), result('r', 'ok', { cut: true }), state('idle'));
  await expect(ends(f)).toHaveText(['At least 1 file changed']);
  await expect(lines(f)).toHaveText(['Edited at least 1 file']);
  await agent.say(user('u2', 'More'), ...edited('e', 'a.ts', ['+b']), ...edited('e2', 'b.ts', ['+b']), tool('w3', 'Write', undefined, { cut: true }), result('w3', 'ok'), state('idle'));
  await expect(ends(f)).toHaveText(['At least 1 file changed', 'At least 2 files changed+2']);
});

test('a path is told from the words around it', { tag: '@security' }, async ({ page }) => {
  const f = await opened(page, ...edited('e', '3 files, ran 2 commands', ['+b']), state('idle'));
  const font = (l: string) => f.locator(l).first().evaluate((e) => getComputedStyle(e).fontFamily);
  await expect(f.locator('.lem-agent-path')).toHaveText('3 files, ran 2 commands');
  expect(await font('.lem-agent-path')).not.toBe(await font('.lem-agent-label'));
});

test('of a turn too long to hold, no more is counted than is held, and its end says so', async ({ page }) => {
  test.setTimeout(120_000);
  const f = await opened(page, user('u', 'Go on'), ...edited('e', 'first.ts', ['+a']), ...ran('b', 'ls'), state('busy'));
  await lines(f).first().click();
  await f.evaluate(() => {
    const w = window as Window & { rtMoved?: number };
    w.rtMoved = 0;
    new MutationObserver((all) => {
      const gone = new Set(all.flatMap((m) => [...m.removedNodes]));
      w.rtMoved! += all.flatMap((m) => [...m.addedNodes]).filter((n) => gone.has(n)).length;
    }).observe(document.querySelector('.lem-agent-step')!.parentElement!, { childList: true });
  });
  for (let n = 0; n < 4600; n += 460) {
    await agent.say(...Array.from({ length: 460 }, (_, i) => edited(`e${n + i}`, `f${n + i}.ts`, ['+a'])).flat());
    await expect(f.locator('.lem-agent-run > .lem-agent-line')).toHaveText(new RegExp(`^Edited ${n < 4140 ? n + 461 : '\\d+'} files`), { timeout: 30_000 });
  }
  // As the oldest went, those that stay were not lifted out and put back, which holds WebKit for long.
  expect(await f.evaluate(() => (window as Window & { rtMoved?: number }).rtMoved)).toBe(0);
  await lines(f).first().click();
  await agent.say(state('idle'));
  await expect(ends(f)).toHaveText(/^At least 4\d\d\d files changed\+4\d\d\d$/);
  const said = Number(/(\d+) files/.exec((await ends(f).textContent())!)![1]);
  expect(said).toBeLessThanOrEqual(4500);
  await expect(lines(f)).toHaveText([`Edited ${said} files`]);
});

test('calls that come at once write the foot once a frame', async ({ page }) => {
  const f = await opened(page, user('u', 'Go on'), ...edited('e', 'a.ts', ['+a']), state('busy'), tool('b', 'Bash', { command: 'sleep 9' }));
  await expect(live(f)).toHaveText(/^Running sleep 9/);
  await f.evaluate(() => {
    const w = window as Window & { rtFrames?: number; rtFoot?: number };
    w.rtFrames = w.rtFoot = 0;
    const count = () => { w.rtFrames!++; requestAnimationFrame(count); };
    count();
    new MutationObserver((all) => { w.rtFoot! += all.filter((m) => m.type === 'childList' && m.addedNodes.length === 2).length; })
      .observe(document.querySelector('.lem-agent-live')!, { subtree: true, childList: true });
  });
  await agent.say(...Array.from({ length: 2000 }, (_, i) => ran(`x${i}`, `ls ${i}`)).flat(), tool('z', 'Bash', { command: 'sleep 8' }));
  await expect(live(f)).toHaveText(/^Running sleep 8/);
  const [foot, frames] = await f.evaluate(() => {
    const w = window as Window & { rtFrames?: number; rtFoot?: number };
    return [w.rtFoot!, w.rtFrames!];
  });
  expect(foot, 'the foot was written').toBeGreaterThan(0);
  expect(foot, `${frames} frames`).toBeLessThanOrEqual(frames);
  expect(foot, 'fewer than the calls').toBeLessThan(1000);
});

test('a subagent\'s call that runs is not said to be left with no result by the user\'s next message', async ({ page }) => {
  const f = await opened(page, user('u', 'Go on'), tool('s', 'Agent', { description: 'look' }), { ...tool('s1', 'Bash', { command: 'ls' }), agent: 's' }, result('s', 'Started.'), tool('b', 'Bash', { command: 'sleep 9' }), state('busy'));
  await units(f).filter({ hasText: 'Subagent' }).locator('.lem-agent-line').first().click();
  await agent.say(user('u2', 'Next'));
  await expect(lines(f)).toHaveText(['Subagent: look1 step', 'Running ls', 'sleep 9No result']);
  await agent.say(state('idle'), says('a', 'Well.'));
  await expect(units(f).last()).toHaveText('Well.');
  await expect(lines(f)).toHaveText(['Subagent: look1 step', 'Running ls', 'sleep 9No result']);
  await agent.say({ ...result('s1', 'one.txt'), agent: 's' });
  await expect(lines(f)).toHaveText(['Subagent: look1 step', 'Ran ls', 'sleep 9No result']);
});

test('a long run that is open takes one more call without redrawing the others', async ({ page }) => {
  const f = await opened(page, ...Array.from({ length: 300 }, (_, i) => edited(`e${i}`, `f${i}.ts`, ['+a', '-b'])).flat(), state('busy'));
  await lines(f).first().click();
  await expect(f.locator('.lem-agent-step')).toHaveCount(300);
  await f.evaluate(() => {
    const w = window as Window & { rtTouched?: number };
    w.rtTouched = 0;
    const old = new Set(document.querySelectorAll('.lem-agent-step'));
    new MutationObserver((all) => { w.rtTouched! += all.filter((m) => [...old].some((e) => e.contains(m.target))).length; })
      .observe(document.querySelector('.lem-agent-units')!, { subtree: true, childList: true, characterData: true });
  });
  await agent.say(...ran('b', 'ls'));
  await expect(f.locator('.lem-agent-step')).toHaveCount(301);
  expect(await f.evaluate(() => (window as Window & { rtTouched?: number }).rtTouched)).toBe(0);
});
