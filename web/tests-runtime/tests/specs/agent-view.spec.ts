// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The agent view: a coding agent's session as a conversation in the terminal's own frame, with
// the terminal behind it or beside it. The fake host speaks the engine's side (lib/agent.ts).

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, activateFrame, closeConnections, hostLog, pressChrome, watchCsp } from '../lib/rt.ts';
import { termStats } from '../lib/term-hook.ts';
import { SESSION, STORY, agent, delta, layoutButton, result, says, state, terminal, tool, units, user, view } from '../lib/agent.ts';

test.beforeEach(() => agent.on());
test.afterEach(() => agent.off());

const layout = (f: Frame) => f.evaluate(() => document.body.dataset['agent'] ?? 'none');
const typed = async (t0: number) => (await hostLog('stdin')).filter((l) => l.at >= t0).map((l) => String(l['data'])).join('');
const resizes = async (t0: number) => (await hostLog('resize')).filter((l) => l.at >= t0 && l['terminal'] === RES.termA.id);
const scroller = (f: Frame) => f.locator('.lem-agent-scroll');

async function opened(page: Page): Promise<Frame> {
  const f = await terminal(page);
  await activateFrame(page, f);
  await layoutButton(f, 'Agent').click();
  await expect(view(f)).toBeVisible();
  return f;
}

test('the switch is there with a session only, one press each way, and the terminal is never touched', async ({ page }) => {
  const f = await terminal(page);
  await activateFrame(page, f);
  await expect.poll(async () => (await agent.opens(0)).length).toBeGreaterThan(0);
  await expect(f.locator('.lem-agent-bar')).toBeHidden();
  await agent.session();
  await agent.say(...STORY);
  await expect(f.locator('.lem-agent-bar')).toBeVisible();
  expect(await layout(f), 'the view was forced on the user').toBe('terminal');
  const syns = async () => (await hostLog('syn')).filter((l) => l['type'] === 'terminal' && l['resource'] === RES.termA.id).length;
  const before = await syns();
  const size = await termStats(f);
  const t0 = Date.now();
  await layoutButton(f, 'Agent').click();
  await expect(units(f).last()).toContainText('The login test passes');
  await expect(f.locator('.lem-agent-title')).toHaveText('Claude CodeReady');
  await expect(f.locator('.xterm')).toBeHidden();
  // Keys meant for what is in sight reach nothing behind it.
  await page.keyboard.type('rm');
  await page.keyboard.press('Enter');
  await layoutButton(f, 'Terminal').click();
  await page.keyboard.type('z');
  await expect.poll(() => typed(t0)).toBe('z');
  expect(await resizes(t0), 'looking at the conversation resized the terminal').toEqual([]);
  expect((await termStats(f)).cols).toBe(size.cols);
  expect(await syns(), 'switching opened the terminal again').toBe(before);

  // Beside each other the terminal has half the width, and the keys are where the press was.
  await page.setViewportSize({ width: 1600, height: 900 });
  await layoutButton(f, 'Both').click();
  await expect(view(f)).toBeVisible();
  await expect(f.locator('.xterm')).toBeVisible();
  await expect.poll(async () => (await termStats(f)).cols).toBeGreaterThan(40);
  await scroller(f).click();
  const t1 = Date.now();
  await page.keyboard.type('no');
  await f.locator('.xterm').click();
  await page.keyboard.type('y');
  await expect.poll(() => typed(t1)).toBe('y');
  // Kept for this terminal: the next page opens in it.
  await page.reload();
  await expect.poll(async () => page.frames().some((x) => x.url().endsWith('/__bb/term'))).toBe(true);
  await expect.poll(async () => layout(page.frames().find((x) => x.url().endsWith('/__bb/term')) as Frame)).toBe('both');
});

test('reads fold together, a change is open with its counts, a subagent is under its tool', async ({ page }) => {
  await agent.session();
  await agent.say(...STORY);
  const f = await opened(page);
  const labels = () => units(f).locator('> .lem-agent-line .lem-agent-label').allTextContents();
  expect(await labels()).toEqual(['Read 2 files, searched once', 'Edited auth/session.ts', 'Ran the login tests', 'Subagent: look for other races']);
  const edit = units(f).filter({ hasText: 'Edited auth/session.ts' });
  await expect(edit.locator('.lem-agent-meta')).toHaveText('+2−1');
  await expect(edit.locator('.lem-agent-add').first()).toHaveText('+await writeSession(s);');
  const sub = units(f).filter({ hasText: 'Subagent' });
  await expect(sub.locator('.lem-agent-meta')).toHaveText('2 steps');
  await sub.locator('.lem-agent-line').first().click();
  await expect(sub).toContainText('Nothing else writes it.');
  await units(f).filter({ hasText: 'Read 2 files' }).locator('.lem-agent-line').click();
  await expect(units(f).filter({ hasText: 'Read 2 files' })).toContainText('auth/login.test.ts');
});

test('words are drawn as they come, cut inside a character, and a tool as it changes', async ({ page }) => {
  await agent.chunk(1);
  await agent.session();
  await agent.say(says('a', '', false));
  const f = await opened(page);
  await agent.say(delta('a', 'né 日'));
  await expect(units(f).last()).toHaveText('né 日');
  await agent.say(delta('a', '本 🙂'), tool('t', 'Bash', null, { state: 'writing' }));
  await expect(units(f).first()).toHaveText('né 日本 🙂');
  await expect(units(f).last()).toContainText('writing');
  await agent.say(tool('t', 'Bash', { command: 'false' }), result('t', 'no', { state: 'failed' }));
  await expect(units(f).last()).toContainText('failed');
  await agent.say({ ...says('c', 'long'), cut: true });
  await expect(units(f).last()).toContainText('Shortened here. The terminal has all of it.');
  // From an engine of another version.
  await agent.say({ kind: 'hologram', id: 'h' }, { ...says('d', 'still here'), shade: 1 });
  await expect(units(f).last()).toHaveText('still here');
});

test('planted HTML, links and hidden characters are text, and nothing of it leaves the frame', async ({ page, context }) => {
  const csp = await watchCsp(context);
  const asked: string[] = [];
  page.on('request', (r) => asked.push(r.url()));
  await page.addInitScript(() => {
    if (window !== window.top) return;
    const got: string[] = [];
    (window as unknown as { __got: string[] }).__got = got;
    addEventListener('message', (e) => got.push(JSON.stringify(e.data)));
  });
  const bad = 'PLANTED<img src="https://evil.test/x.png" onerror="window.pwned=1"><script>window.pwned=1</script><style>*{display:none}</style> [press](javascript:alert(1)) https://evil.test/a \u202ecod.exe';
  await agent.session({ ...SESSION, agent: bad, cwd: bad });
  await agent.say(
    user('u', bad), says('a', bad), { ...says('th', bad), role: 'thinking' },
    tool('t1', bad, { [bad]: bad }), result('t1', bad),
    tool('t2', 'Edit', { file_path: bad, old_string: bad, new_string: 'x' }), result('t2', bad, { patch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [`+${bad}`] }] }),
    tool('t3', 'Read', { file_path: bad }),
    { kind: 'question', id: 'q', at: 1, tool: 'x', state: 'open', questions: [{ question: bad, header: bad, multi: false, options: [{ label: bad, description: bad }] }] },
    { kind: 'approval', id: 'p', at: 1, tool: 'x', name: 'Bash', input: { command: bad, dangerouslyDisableSandbox: true }, reason: bad, state: 'open', choices: ['allow', 'deny'] },
    state('waiting', { model: bad, mode: bad, waiting_for: bad }),
  );
  const f = await opened(page);
  await expect(units(f)).toHaveCount(8);
  const shut = f.locator('.lem-agent-line[aria-expanded="false"]');
  while ((await shut.count()) > 0) await shut.first().click();
  expect(await view(f).locator('img, script, style, iframe, svg, object, embed, form, input, [style], [href], [src], [id]').count()).toBe(0);
  expect(await f.evaluate(() => (window as unknown as { pwned?: number }).pwned)).toBeUndefined();
  const text = (await view(f).textContent()) ?? '';
  expect(text).toContain('<img src="https://evil.test/x.png"');
  expect(text, 'a character that reorders text was drawn').not.toContain('\u202e');
  // All of a call is shown, not only its command.
  await expect(units(f).last()).toContainText('dangerouslyDisableSandbox: true');
  expect(await page.title()).not.toContain('PLANTED');
  expect(await f.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }) + document.title + location.href)).not.toContain('PLANTED');
  expect((await page.evaluate(() => (window as unknown as { __got: string[] }).__got)).join('\n'), 'the conversation was posted to the dashboard').not.toContain('PLANTED');
  expect(asked.filter((u) => u.includes('evil'))).toEqual([]);
  expect(csp).toEqual([]);
});

test('scrolled up, nothing moves and the new ones are counted; the press goes to them', async ({ page }) => {
  await agent.session();
  await agent.say(...Array.from({ length: 80 }, (_, i) => says(`m${i}`, `message ${i}\n`.repeat(3))));
  const f = await opened(page);
  await expect(units(f).last()).toContainText('message 79');
  await expect(f.locator('.lem-agent-down')).toBeHidden();
  await scroller(f).hover();
  await page.mouse.wheel(0, -900);
  await expect(f.locator('.lem-agent-down')).toHaveText('Latest');
  // The unit in the middle of the view, and where it is.
  const middle = (): Promise<[string, number]> => f.evaluate(() => {
    const r = document.querySelector('.lem-agent-scroll')!.getBoundingClientRect();
    const u = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)!.closest('.lem-agent-unit')!;
    return [u.textContent ?? '', u.getBoundingClientRect().top];
  });
  await expect.poll(async () => { const a = await middle(); await page.waitForTimeout(100); return JSON.stringify(a) === JSON.stringify(await middle()); }).toBe(true);
  const before = await middle();
  await agent.say(...[0, 1, 2].map((i) => says(`n${i}`, `new ${i}\n`.repeat(40))));
  await expect(f.locator('.lem-agent-down')).toHaveText('3 new');
  // Many small pieces, each a chance to be a part of a pixel off.
  for (let i = 0; i < 25; i++) {
    await agent.say(delta('n2', 'more\n'));
    await f.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  }
  const after = await middle();
  expect(after[0]).toBe(before[0]);
  expect(Math.abs(after[1] - before[1]), 'what was being read moved').toBeLessThanOrEqual(1);
  await f.locator('.lem-agent-down').click();
  const top = (id: string) => units(f).filter({ hasText: id }).evaluate((u) => u.getBoundingClientRect().top - document.querySelector('.lem-agent-scroll')!.getBoundingClientRect().top);
  expect(Math.abs((await top('new 0')) - 12)).toBeLessThan(3);
  // Away at the terminal, and back at the first not seen.
  await page.keyboard.press('End');
  await expect(f.locator('.lem-agent-down')).toBeHidden();
  await layoutButton(f, 'Terminal').click();
  await agent.say(...[3, 4].map((i) => says(`n${i}`, `new ${i}\n`.repeat(60))));
  await layoutButton(f, 'Agent').click();
  await expect(units(f).last()).toContainText('new 4');
  await expect.poll(async () => Math.abs((await top('new 3')) - 12)).toBeLessThan(3);
  await page.keyboard.press('Home');
  await expect(units(f).first()).toContainText('message 0');
});

test('a conversation of 4,000 items opens at once, drawing only what is near', async ({ page }, info) => {
  const words = 'The test races the session write, so it is read before it is there. '.repeat(6);
  const story = Array.from({ length: 1000 }, (_, i) => [
    user(`u${i}`, `Question ${i}`),
    says(`a${i}`, `Answer ${i}. ${words}`),
    tool(`b${i}`, 'Bash', { command: `npm test -- ${i}` }, { state: 'done' }),
    tool(`e${i}`, 'Edit', { file_path: `${SESSION.cwd}/f${i}.ts`, old_string: 'a\nb\nc', new_string: 'a\nB\nC\nc' }, { state: 'done' }),
  ]).flat();
  await agent.session();
  await agent.say(...story);
  const f = await terminal(page);
  await activateFrame(page, f);
  await expect(f.locator('.lem-agent-bar')).toBeVisible();
  const cdp = info.project.name === 'chromium' ? await page.context().newCDPSession(page) : null;
  // The frame is a process of its own: what slows it is asked of it.
  const own = cdp === null ? null : await page.context().newCDPSession(f).catch(() => cdp);
  const slow = Number(process.env['RT_AGENT_SLOW'] ?? '1');
  if (slow > 1) await own?.send('Emulation.setCPUThrottlingRate', { rate: slow });
  const figures = await f.evaluate(async () => {
    const frame = () => new Promise<number>((r) => requestAnimationFrame(r));
    const painted = async () => { await frame(); await frame(); };
    const s = document.querySelector('.lem-agent-scroll') as HTMLElement;
    const drawn = () => document.querySelectorAll('.lem-agent-scroll .lem-agent-unit').length;
    await painted();
    const t0 = performance.now();
    (document.querySelector('.lem-agent-switch button') as HTMLElement).click();
    while (drawn() === 0) await frame();
    await painted();
    const open = performance.now() - t0;
    const opened = drawn();
    const gaps: number[] = [];
    let last = await frame();
    for (let i = 0; i < 300; i++) {
      s.scrollTop -= 400;
      const t = await frame();
      gaps.push(t - last);
      last = t;
    }
    gaps.sort((a, b) => a - b);
    const t1 = performance.now();
    s.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }));
    await painted();
    const home = performance.now() - t1;
    return { open, opened, after: drawn(), p50: gaps[150], p95: gaps[285], worst: gaps[299], home, first: document.querySelector('.lem-agent-unit')?.textContent };
  });
  console.log(`agent view, 4,000 items, cpu/${slow}: ${JSON.stringify(figures)}`);
  expect(figures.opened).toBeLessThanOrEqual(200);
  expect(figures.first).toContain('Question 0');
});

test('a stream lost goes on from where it was; a new epoch is taken whole', async ({ page }) => {
  await agent.session();
  await agent.say(says('a', 'one', false), says('b', 'two'));
  const f = await opened(page);
  await expect(units(f)).toHaveText(['one', 'two']);
  let t0 = Date.now();
  await agent.break('unavailable');
  await agent.say(delta('a', ' more'), says('c', 'three'));
  await expect(units(f)).toHaveText(['one more', 'two', 'three']);
  expect((await agent.opens(t0)).map((l) => l['from'] !== undefined)).toEqual([true]);
  await agent.break('unavailable', { forget: true });
  await agent.say(says('d', 'four'));
  await expect(units(f)).toHaveText(['one more', 'two', 'three', 'four']);
  // The whole connection gone and back.
  t0 = Date.now();
  await closeConnections(page);
  await agent.say(says('e', 'five'));
  await expect(units(f)).toHaveText(['one more', 'two', 'three', 'four', 'five'], { timeout: 60_000 });
  expect(await layout(f)).toBe('agent');
  // Switched off: nothing of it stays, and it is not asked for again.
  t0 = Date.now();
  await agent.break('not_found');
  await expect(f.locator('.lem-agent-bar')).toBeHidden();
  await expect(f.locator('.xterm')).toBeVisible();
  expect(await f.locator('body').textContent()).not.toContain('five');
  expect(await agent.opens(t0)).toEqual([]);
});

test('a session that ends is still there to read, and goes with the press to the terminal', async ({ page }) => {
  await agent.session();
  await agent.say(...STORY);
  const f = await opened(page);
  await agent.session(null);
  await expect(f.locator('.lem-agent-status')).toHaveText('Ended');
  await expect(units(f).last()).toContainText('The login test passes');
  await layoutButton(f, 'Terminal').click();
  await expect(f.locator('.lem-agent-bar')).toBeHidden();
  // Beneath the terminal the switch comes and goes with it.
  await agent.session();
  await expect(f.locator('.lem-agent-bar')).toBeVisible();
  await agent.session(null);
  await expect(f.locator('.lem-agent-bar')).toBeHidden();
});

test('what only the terminal shows is answered there, and no key typed meanwhile lands in it', async ({ page }) => {
  await agent.session();
  await agent.say(...STORY);
  const f = await opened(page);
  const t0 = Date.now();
  await agent.say(state('waiting', { waiting_for: 'permission' }));
  await expect(f.getByText('Claude is asking something in the terminal')).toBeVisible();
  await expect(f.locator('.xterm')).toBeVisible();
  await page.keyboard.press('Enter');
  await page.keyboard.type('y');
  await page.waitForTimeout(200);
  expect(await typed(t0), 'a key typed at the conversation answered the question').toBe('');
  await f.locator('.xterm').click();
  await page.keyboard.type('1');
  await expect.poll(() => typed(t0)).toBe('1');
  await agent.say(state('busy'));
  await expect.poll(() => layout(f)).toBe('agent');
  // An approval shown here has the way to the terminal on it.
  await agent.say({ kind: 'approval', id: 'p', at: 1, tool: 't', name: 'Bash', input: { command: 'npm publish' }, reason: '', state: 'open', choices: ['allow', 'deny'] }, state('waiting', { waiting_for: 'permission' }));
  await expect(units(f).last()).toContainText('Run this command?');
  await units(f).last().getByRole('button', { name: 'Answer in the terminal' }).click();
  await expect.poll(() => layout(f)).toBe('asking');
  await agent.say({ kind: 'approval', id: 'p', at: 1, tool: 't', name: 'Bash', input: { command: 'npm publish' }, reason: '', state: 'denied', choices: [], by: 'terminal' }, state('busy'));
  await expect.poll(() => layout(f)).toBe('agent');
  await expect(units(f).last()).toHaveText('Denied: npm publish');
});

test('beside a terminal scrolled back, keys in the conversation stay there', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await agent.session();
  await agent.say(...STORY);
  const f = await opened(page);
  await layoutButton(f, 'Both').click();
  // The terminal's history opens over a shell on tmux's alternate screen.
  await f.locator('.xterm').click();
  await page.keyboard.type('alt\r');
  await expect(f.locator('.lem-test-rows')).toContainText('alt screen');
  await page.mouse.wheel(0, -600);
  await expect(f.locator('.lem-history')).toBeVisible();
  await f.locator('.lem-history').click();
  await scroller(f).click();
  const t0 = Date.now();
  await page.keyboard.type('rm');
  await page.waitForTimeout(200);
  expect(await typed(t0), 'a key typed in the conversation reached the program').toBe('');
  await expect(f.locator('.lem-history')).toBeVisible();
});

test('a view that opens by itself takes no keys from the dashboard', async ({ page }) => {
  await agent.session();
  await agent.say(...STORY);
  const f = await opened(page);
  await pressChrome(page);
  const field = async () => page.evaluate(() => {
    const i = document.createElement('input');
    i.id = 'mine';
    document.body.prepend(i);
    i.focus();
  });
  await field();
  await closeConnections(page);
  await agent.session();
  await agent.say(says('x', 'again'));
  await expect(units(f)).toHaveText(['again'], { timeout: 60_000 });
  await agent.say(state('waiting', { waiting_for: 'input' }));
  await expect.poll(() => layout(f)).toBe('asking');
  await agent.say(state('busy'));
  await expect.poll(() => layout(f)).toBe('agent');
  await page.keyboard.type('abc');
  expect(await page.evaluate(() => (document.getElementById('mine') as HTMLInputElement).value)).toBe('abc');
});

test('an engine that does not offer it is not asked, and nothing of it is loaded', async ({ page }) => {
  await agent.off();
  const files: string[] = [];
  page.on('request', (r) => files.push(r.url()));
  const t0 = Date.now();
  const f = await terminal(page);
  expect(await agent.opens(t0)).toEqual([]);
  expect(files.filter((u) => /agent-(view|stream)\.js|agent\.css/.test(u))).toEqual([]);
  expect(await f.locator('.lem-agent-bar').count()).toBe(0);
  expect(page.url().startsWith(D)).toBe(true);
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 320, height: 640 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });

  test('it opens in the conversation, under one row, with no key strip', async ({ page }) => {
    await agent.session();
    await agent.say(...STORY);
    const f = await terminal(page);
    await expect.poll(() => layout(f)).toBe('agent');
    await expect(units(f).last()).toContainText('The login test passes');
    const bar = f.locator('.lem-agent-bar');
    expect((await bar.boundingBox())?.height).toBe(44);
    expect(await bar.evaluate((b) => b.scrollWidth <= b.clientWidth && [...b.querySelectorAll('span, button')].filter((c) => (c as HTMLElement).offsetParent !== null).every((c) => c.getBoundingClientRect().height <= 44))).toBe(true);
    await expect(layoutButton(f, 'Both')).toBeHidden();
    expect(await f.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await expect(f.locator('.lem-keybar')).toBeHidden();
    await activateFrame(page, f, { tap: true });
    const t0 = Date.now();
    await layoutButton(f, 'Terminal').tap();
    await expect(f.locator('.xterm')).toBeVisible();
    await layoutButton(f, 'Agent').tap();
    await expect(view(f)).toBeVisible();
    expect(await resizes(t0)).toEqual([]);
  });
});
