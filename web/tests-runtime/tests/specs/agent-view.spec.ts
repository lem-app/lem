// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The agent view: a coding agent's session as a conversation in the terminal's own frame, with
// the terminal behind it or beside it. The fake host speaks the engine's side (lib/agent.ts).

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, activateFrame, closeConnections, go, hostLog, hostPrint, menusSettled, open, paneHead, pressChrome, resourceFrame, splitPane, watchCsp, paneItem, workspace } from '../lib/rt.ts';
import { termStats } from '../lib/term-hook.ts';
import { openAsViewer } from '../lib/viewer.ts';
import { SESSION, STORY, agent, agentBar, agentState, delta, layoutButton, live, result, says, state, terminal, tool, units, user, view, type Event, showBoth } from '../lib/agent.ts';

test.beforeEach(() => agent.on());
test.afterEach(() => agent.off());

const layout = (f: Frame) => f.evaluate(() => document.body.dataset['agent'] ?? 'none');
const typed = async (t0: number) => (await hostLog('stdin')).filter((l) => l.at >= t0).map((l) => String(l['data'])).join('');
const resizes = async (t0: number) => (await hostLog('resize')).filter((l) => l.at >= t0 && l['terminal'] === RES.termA.id);
/** A terminal may open before its frame is laid out, as in WebKit under load: it starts at 80x24 then,
 *  and gets its own size with the first layout. From here on it has it. */
async function sized(f: Frame): Promise<void> {
  await f.waitForFunction(() => innerWidth > 0, undefined, { polling: 50 });
  await f.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const { cols, rows } = await termStats(f);
  await expect.poll(async () => {
    const syns = (await hostLog('syn')).filter((l) => l['type'] === 'terminal' && l['resource'] === RES.termA.id);
    const last = [...syns, ...(await resizes(0))].sort((a, b) => a.at - b.at).at(-1);
    return [last?.['cols'], last?.['rows']];
  }).toEqual([cols, rows]);
}
const FIND_KEY = process.platform === 'darwin' ? 'Meta+F' : 'Control+Shift+F';
const scroller = (f: Frame) => f.locator('.lem-agent-scroll');

async function opened(page: Page): Promise<Frame> {
  const f = await terminal(page);
  await sized(f);
  await activateFrame(page, f);
  await layoutButton(f, 'Agent').click();
  await expect(view(f)).toBeVisible();
  return f;
}

test('the switch is there with a session only, one press each way, and the terminal is never touched', async ({ page }) => {
  const f = await terminal(page);
  await sized(f);
  await activateFrame(page, f);
  await expect.poll(async () => (await agent.opens(0)).length).toBeGreaterThan(0);
  await expect(agentBar(f)).toBeHidden();
  const tb = Date.now();
  await agent.session();
  await agent.say(...STORY);
  await expect(agentBar(f)).toBeVisible();
  // The pane's bar has the row it had: the terminal keeps its size.
  await page.waitForTimeout(500); // wait-ok: no event marks a resize that was never sent
  expect(await resizes(tb), 'a session that starts resized the terminal').toEqual([]);
  expect(await layout(f), 'the view was forced on the user').toBe('terminal');
  const syns = async () => (await hostLog('syn')).filter((l) => l['type'] === 'terminal' && l['resource'] === RES.termA.id).length;
  const before = await syns();
  const size = await termStats(f);
  const t0 = Date.now();
  await layoutButton(f, 'Agent').click();
  await expect(units(f).last()).toContainText('The login test passes');
  await expect(agentState(f)).toHaveText('Ready');
  await expect(f.locator('.xterm')).toBeHidden();
  // Keys meant for what is in sight reach nothing behind it.
  await page.keyboard.type('rm');
  await page.keyboard.press('Enter');
  await layoutButton(f, 'Terminal').click();
  await expect(f.locator('.xterm-helper-textarea')).toBeFocused();
  await page.keyboard.type('z');
  await expect.poll(() => typed(t0)).toBe('z');
  expect(await resizes(t0), 'looking at the conversation resized the terminal').toEqual([]);
  expect((await termStats(f)).cols).toBe(size.cols);
  expect(await syns(), 'switching opened the terminal again').toBe(before);

  // Beside each other the terminal has half the width, and the keys are where the press was.
  await page.setViewportSize({ width: 1600, height: 900 });
  await showBoth(f);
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

type Held = Window & { rtSteps?: { hold(): void; let(): void } };
/** From hold() to letGo() a page or a frame does not see that a divider's steps stopped, however slow the machine. */
const hold = (f: Page | Frame) => f.evaluate(() => (window as Held).rtSteps!.hold());
const letGo = (f: Page | Frame) => f.evaluate(() => (window as Held).rtSteps!.let());
const holdable = (page: Page) =>
  page.addInitScript(() => {
    const w = window as Held;
    const [set, clear] = [w.setTimeout.bind(w), w.clearTimeout.bind(w)];
    const held = new Map<number, () => void>();
    let holding = false;
    let n = 0;
    w.setTimeout = ((fn: () => void, ms?: number) => {
      if (!holding || ms !== 250) return set(fn, ms);
      held.set(--n, fn);
      return n;
    }) as typeof w.setTimeout;
    w.clearTimeout = (id) => { if (!held.delete(id as number)) clear(id); };
    w.rtSteps = {
      hold: () => { holding = true; },
      let: () => {
        holding = false;
        for (const fn of held.values()) fn();
        held.clear();
      },
    };
  });

/** The conversation in a pane beside an app, and the divider between them. */
async function besideApp(page: Page, width = 1440) {
  await holdable(page);
  await page.setViewportSize({ width, height: 900 });
  const f = await terminal(page);
  await agent.session();
  await agent.say(...STORY);
  await activateFrame(page, f);
  await layoutButton(f, 'Agent').click();
  await splitPane(page, RES.termA);
  await open(page, RES.a1);
  await expect(view(f)).toBeVisible();
  const still = () => expect(workspace(page).getByTestId('panes')).not.toHaveAttribute('data-settling', 'true');
  await still();
  await expect.poll(() => bare(f)).toBeLessThan(40);
  await sized(f);
  return {
    f,
    drag: async (steps: number, half?: () => Promise<void>) => {
      await hold(page);
      await hold(f);
      const d = await workspace(page).getByTestId('divider').boundingBox();
      if (d === null) throw new Error('no divider');
      await page.mouse.move(d.x + d.width / 2, d.y + d.height / 2);
      await page.mouse.down();
      // Over the app beside it, whose frame must not take the pointer.
      for (let i = 1; i <= steps; i++) {
        await page.mouse.move(d.x + d.width / 2 + i * 10, d.y + d.height / 2);
        await page.waitForTimeout(20); // wait-ok: the pace of a hand, never at rest
        if (i === steps / 2) await half?.();
      }
      return async () => {
        await letGo(page);
        await page.mouse.up();
        await still();
      };
    },
  };
}
/** The width beside the grid that it does not fill. */
const bare = (f: Frame) => f.evaluate(() => document.getElementById('terminal')!.clientWidth - document.querySelector('.xterm-screen')!.clientWidth);

const behind = (page: Page) => page.getByTestId(`slot-${RES.termA.id}`).evaluate((e) => [e, e.querySelector('iframe')!].map((x) => getComputedStyle(x).backgroundColor));

for (const how of ['alone', 'beside the terminal'] as const)
  test(`a divider dragged, the conversation ${how}: it follows each step, and the terminal is resized once`, async ({ page }) => {
    const both = how !== 'alone';
    const { f, drag } = await besideApp(page, both ? 2000 : 1440);
    if (both) {
      await showBoth(f);
      await expect.poll(() => layout(f)).toBe('both');
      await expect.poll(() => bare(f)).toBeLessThan(40);
      await sized(f);
    }
    const width = () => f.evaluate(() => document.querySelector('.lem-agent')!.clientWidth);
    const wider = async (than: number) => {
      await expect.poll(width, { message: 'the conversation waited for the pointer to rest' }).toBeGreaterThan(than);
      return width();
    };
    const t0 = Date.now();
    let half = await width();
    const release = await drag(24, async () => { half = await wider(half); });
    await wider(half);
    const colours = await behind(page);
    const own = await (both ? f.locator('body') : view(f)).evaluate((e) => getComputedStyle(e).backgroundColor);
    await release();
    expect.soft(colours, 'another colour behind the frame').toEqual([own, own]);
    expect(await resizes(t0), 'the terminal was resized before the steps stopped').toEqual([]);
    await letGo(f);
    await expect.poll(() => bare(f), { message: 'the terminal was not laid out once they stopped' }).toBeLessThan(40);
    await sized(f);
    expect(await resizes(t0)).toHaveLength(1);
  });

test('a pane hidden as its divider is let go: the terminal has its new size once it is shown again', async ({ page }) => {
  const { f, drag } = await besideApp(page);
  await (await drag(24))();
  expect(await bare(f)).toBeGreaterThan(100);
  await page.getByRole('link', { name: 'Home', exact: true }).first().click();
  await expect(page.getByTestId(`slot-${RES.termA.id}`)).toBeHidden();
  await letGo(f);
  await go(page, '/workspaces');
  await expect(view(f)).toBeVisible();
  await expect.poll(() => bare(f), { message: 'the terminal kept the size it had before the drag' }).toBeLessThan(40);
  await sized(f);
});

test('the terminal behind the conversation has the size its pane was dragged to as soon as it is shown', async ({ page }) => {
  const { f, drag } = await besideApp(page);
  await (await drag(24))();
  expect(await bare(f)).toBeGreaterThan(100);
  await activateFrame(page, f);
  await layoutButton(f, 'Terminal').click();
  await expect.poll(() => bare(f), { message: 'the terminal was shown at the size it had before the drag' }).toBeLessThan(40);
  await letGo(f);
  await sized(f);
});

const ASKS = state('waiting', { waiting_for: 'permission' });

test('a page turned while the agent asks: the terminal is laid out at once, and any steps after it once they stop', async ({ page }) => {
  await holdable(page);
  await page.setViewportSize({ width: 390, height: 844 });
  const f = await terminal(page);
  await agent.session();
  await agent.say(...STORY);
  await activateFrame(page, f);
  await layoutButton(f, 'Agent').click();
  await agent.say(ASKS);
  await expect.poll(() => layout(f)).toBe('asking');
  await sized(f);
  await hold(f);
  const t0 = Date.now();
  await page.setViewportSize({ width: 844, height: 390 });
  await expect.poll(() => bare(f), { message: 'the terminal waited to be laid out' }).toBeLessThan(40);
  await expect.poll(async () => (await resizes(t0)).length).toBe(1);
  const beside = 844 - (await f.evaluate(() => innerWidth));
  for (let width = 860; width <= 1000; width += 20) await page.setViewportSize({ width, height: 390 });
  // WebKit hands on a page's new size late.
  await expect.poll(async () => [await page.evaluate(() => innerWidth), await f.evaluate(() => innerWidth)]).toEqual([1000, 1000 - beside]);
  expect(await resizes(t0), 'the terminal was resized at every step').toHaveLength(1);
  await letGo(f);
  await expect.poll(() => bare(f)).toBeLessThan(40);
  await sized(f);
  expect(await resizes(t0)).toHaveLength(2);
});

test('a divider dragged while the agent asks: the terminal is resized once, when the divider is let go', async ({ page }) => {
  const { f, drag } = await besideApp(page);
  await agent.say(ASKS);
  await expect.poll(() => layout(f)).toBe('asking');
  await sized(f);
  const own = await f.evaluate(() => getComputedStyle(document.body).backgroundColor);
  await expect.poll(() => behind(page), { message: 'another colour behind the terminal' }).toEqual([own, own]);
  const t0 = Date.now();
  const release = await drag(24);
  expect(await resizes(t0), 'the terminal was resized while the divider moved').toEqual([]);
  await release();
  await letGo(f);
  await expect.poll(() => bare(f)).toBeLessThan(40);
  await sized(f);
  expect(await resizes(t0)).toHaveLength(1);
});

test('the agent asks while a divider is dragged: its pane is held from then on, and the terminal is not resized at each step', async ({ page }) => {
  const { f, drag } = await besideApp(page);
  const width = () => page.getByTestId(`slot-${RES.termA.id}`).locator('iframe').evaluate((e) => e.clientWidth);
  const was = await width();
  const t0 = Date.now();
  const release = await drag(40, async () => {
    expect(await width(), 'the conversation was held').toBeGreaterThan(was + 50);
    await agent.say(ASKS);
    await expect.poll(() => layout(f)).toBe('asking');
  });
  expect(await width(), 'the pane was not held once the agent asked').toBe(was);
  // The question's own layout, and one for the hold.
  expect((await resizes(t0)).length, 'the terminal was resized at each step').toBeLessThanOrEqual(2);
  await release();
  await letGo(f);
  await expect.poll(() => bare(f)).toBeLessThan(40);
  await sized(f);
  expect((await resizes(t0)).length).toBeLessThanOrEqual(4);
});

test('a subagent is a line of its own, with its steps under it', async ({ page }) => {
  await agent.session();
  await agent.say(...STORY);
  const f = await opened(page);
  const sub = units(f).filter({ hasText: 'Subagent: look for other races' });
  await expect(sub.locator('.lem-agent-meta')).toHaveText('2 steps');
  await sub.locator('.lem-agent-line').first().click();
  await expect(sub).toContainText('Nothing else writes it.');
  await expect(sub).toContainText('Searched for writeSession');
});

test('words are drawn as they come, cut inside a character, and a tool as it changes', async ({ page }) => {
  await agent.chunk(1);
  await agent.session();
  await agent.say(says('a', '', false), state('busy'));
  const f = await opened(page);
  await agent.say(delta('a', 'né 日'));
  await expect(units(f).last()).toHaveText('né 日');
  await agent.say(delta('a', '本 🙂'));
  await expect(units(f).first()).toHaveText('né 日本 🙂');
  await agent.say(says('a', 'né 日本 🙂'), tool('t', 'Bash', null, { state: 'writing' }));
  await expect(live(f)).toHaveText('Running a command');
  await agent.say(tool('t', 'Bash', { command: 'false' }), result('t', 'no', { state: 'failed' }));
  await expect(units(f).last()).toHaveText('falseFailed');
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
    tool('t3', 'Read', { file_path: bad }), result('t3'),
    { kind: 'question', id: 'q', at: 1, tool: 'x', state: 'open', questions: [{ question: bad, header: bad, multi: false, options: [{ label: bad, description: bad }] }] },
    { kind: 'approval', id: 'p', at: 1, tool: 'x', name: 'Bash', input: { command: bad, dangerouslyDisableSandbox: true }, reason: bad, state: 'open', choices: ['allow', 'deny'] },
    state('waiting', { model: bad, mode: bad, waiting_for: bad }),
  );
  const f = await opened(page);
  await expect(units(f)).toHaveCount(5);
  const shut = f.locator('.lem-agent-line[aria-expanded="false"]');
  while ((await shut.count()) > 0) await shut.first().click();
  // The message box draws its own icons and ids; nothing that loads or leads anywhere is in it either.
  expect(await view(f).locator('img, script, style, iframe, object, embed, form, input, .lem-agent-unit[style], .lem-agent-unit [style], [href], [src]').count()).toBe(0);
  expect(await view(f).locator('svg, [id]').evaluateAll((all) => all.filter((e) => e.closest('.lem-box') === null).length)).toBe(0);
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

/** How far the "New" line over the unit that says `text` is from its place at the top. */
const newLine = (f: Frame, text: string) => units(f).filter({ hasText: text }).evaluate((u) => {
  const line = u.previousElementSibling;
  if (line?.getAttribute('role') !== 'separator') return Infinity;
  return Math.abs(line.getBoundingClientRect().top - document.querySelector('.lem-agent-scroll')!.getBoundingClientRect().top - 12);
});

test('scrolled up, nothing moves and the new ones are counted; the press goes to them', async ({ page }) => {
  await agent.session();
  await agent.say(...Array.from({ length: 80 }, (_, i) => says(`m${i}`, `message ${i}\n`.repeat(3))));
  const f = await opened(page);
  await expect(units(f).last()).toContainText('message 79');
  await expect(f.locator('.lem-agent-down')).toBeHidden();
  // Not by the wheel: WebKit scrolls by it over many frames, and to one of two places.
  await scroller(f).evaluate((s) => { s.scrollTop -= 900; });
  await expect(f.locator('.lem-agent-down')).toBeVisible();
  await expect(f.locator('.lem-agent-down')).toHaveText('Latest');
  // The unit in the middle of the view, and where it is.
  const middle = (): Promise<[string, number]> => f.evaluate(() => {
    const r = document.querySelector('.lem-agent-scroll')!.getBoundingClientRect();
    const u = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)!.closest('.lem-agent-unit')!;
    return [u.textContent ?? '', u.getBoundingClientRect().top];
  });
  const before = await middle();
  await agent.say(...[0, 1, 2].map((i) => says(`n${i}`, `new ${i}\n\n`.repeat(40))));
  await expect(f.locator('.lem-agent-down')).toHaveText('3 new');
  // Many small pieces, each a chance to be a part of a pixel off.
  for (let i = 0; i < 25; i++) {
    await agent.say(delta('n2', 'more\n\n'));
    await f.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  }
  const after = await middle();
  expect(after[0]).toBe(before[0]);
  expect(Math.abs(after[1] - before[1]), 'what was being read moved').toBeLessThanOrEqual(1);
  await f.locator('.lem-agent-down').click();
  const top = (id: string) => units(f).filter({ hasText: id }).evaluate((u) => u.getBoundingClientRect().top - document.querySelector('.lem-agent-scroll')!.getBoundingClientRect().top);
  expect(Math.abs((await top('new 0')) - 12)).toBeLessThan(3);
  // Away at the terminal, and back at the first not seen, under its line.
  await page.keyboard.press('End');
  await expect(f.locator('.lem-agent-down')).toBeHidden();
  await layoutButton(f, 'Terminal').click();
  await agent.say(...[3, 4].map((i) => says(`n${i}`, `new ${i}\n\n`.repeat(60))));
  await layoutButton(f, 'Agent').click();
  await expect(units(f).last()).toContainText('new 4');
  await expect.poll(() => newLine(f, 'new 3')).toBeLessThan(3);
  await page.keyboard.press('Home');
  await expect(units(f).first()).toContainText('message 0');
});

/** The message at the top of the view: how far it went from where it is now, and the wait until the view has drawn
 *  or taken away others and is at rest, when it has all its room above again. */
async function reading(f: Frame) {
  const at = await f.evaluateHandle(async () => {
    const { VIEW } = (await import('/__bitbang__/agent-view.js' as string)) as { VIEW: { room: number } };
    const list = document.querySelector('.lem-agent-units') as HTMLElement;
    const view = document.querySelector('.lem-agent-scroll')!;
    const read = [...list.children].find((u) => u.getBoundingClientRect().bottom > view.getBoundingClientRect().top)!;
    const from = read.getBoundingClientRect().top;
    let changed = false;
    new MutationObserver(() => { changed = true; }).observe(list, { childList: true });
    return {
      went: () => {
        if (!read.isConnected) throw new Error('the view went so far that the message read was taken away');
        return read.getBoundingClientRect().top - from;
      },
      rest: () => changed && parseFloat(list.style.paddingTop) === VIEW.room * view.clientHeight,
    };
  });
  return {
    went: () => at.evaluate((a) => a.went()),
    rest: () => expect.poll(() => at.evaluate((a) => a.rest()), 'at rest').toBe(true),
  };
}

/** The wheels of go() move what is read by as much as they are turned, and nothing else does. */
async function wheeled(f: Frame, by: number, go: () => Promise<void>): Promise<void> {
  const { went, rest } = await reading(f);
  const off = async () => Math.abs((await went()) - by);
  await go();
  await expect.poll(off, `off a way of ${by}`).toBeLessThanOrEqual(1);
  await rest();
  expect(await off(), `off a way of ${by}, at rest`).toBeLessThanOrEqual(1);
}

test('older messages drawn above, or taken away there, do not carry the reader off', async ({ page }) => {
  await agent.session();
  await agent.say(...Array.from({ length: 300 }, (_, i) => says(`m${i}`, `message ${i}\n`.repeat(3))));
  const f = await opened(page);
  await expect(units(f).last()).toContainText('message 299');
  const screen = await scroller(f).evaluate((s) => s.clientHeight);
  await scroller(f).focus();
  const { went, rest } = await reading(f);
  await page.keyboard.press('PageUp');
  await rest();
  const key = await went();
  expect(key, 'Page Up').toBeGreaterThan(0);
  expect(key, 'Page Up').toBeLessThanOrEqual(screen);
  await scroller(f).hover();
  await wheeled(f, 900, () => page.mouse.wheel(0, -900));
  await scroller(f).evaluate(async (s) => {
    for (let i = 0; i < 50; i++) {
      s.scrollTop -= 100;
      await new Promise((r) => requestAnimationFrame(r));
    }
  });
  await wheeled(f, -3000, () => page.mouse.wheel(0, 3000));
});

/** The wheels up, a frame apart. */
const wheelUp = (page: Page, f: Frame, wheels: number[]) =>
  wheeled(f, wheels.reduce((sum, by) => sum + by, 0), async () => {
    for (const by of wheels) {
      await page.mouse.wheel(0, -by);
      await f.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
    }
  });

for (const paragraphs of [30, 60]) {
  test(`older messages of ${paragraphs} paragraphs, drawn above short ones, do not carry the reader off`, async ({ page }) => {
    await agent.session();
    await agent.say(...Array.from({ length: 200 }, (_, i) => says(`m${i}`, i < 120 ? `message ${i}\n\n`.repeat(paragraphs) : `message ${i}`)));
    const f = await opened(page);
    await expect(units(f).last()).toContainText('message 199');
    await scroller(f).hover();
    // They die away, as a trackpad sends them.
    await wheelUp(page, f, Array.from({ length: 40 }, (_, i) => Math.max(4, Math.round(200 * 0.9 ** i))));
  });
}

for (const what of ['wheel', 'scroll'] as const) {
  test(`a page held up by each ${what} does not carry the reader off`, async ({ page }) => {
    await agent.session();
    await agent.say(...Array.from({ length: 200 }, (_, i) => says(`m${i}`, i < 120 ? `message ${i}\n\n`.repeat(30) : `message ${i}`)));
    const f = await opened(page);
    await expect(units(f).last()).toContainText('message 199');
    await scroller(f).evaluate((s, type) => {
      s.addEventListener(type, () => {
        const until = performance.now() + 400;
        while (performance.now() < until);
      }, { passive: true });
    }, what);
    await scroller(f).hover();
    await wheelUp(page, f, [200, 200, 200, 200, 200, 200, 4, 4, 4, 4]);
  });
}

for (const what of ['wheel', 'keydown'] as const) {
  test(`the room above is made again after the last ${what}, not between two`, async ({ page }) => {
    await agent.session();
    await agent.say(...Array.from({ length: 300 }, (_, i) => says(`m${i}`, `message ${i}\n`.repeat(3))));
    const f = await opened(page);
    await expect(units(f).last()).toContainText('message 299');
    const { rest } = await reading(f);
    const rooms = await scroller(f).evaluate(async (s, type) => {
      const { VIEW } = (await import('/__bitbang__/agent-view.js' as string)) as { VIEW: { still: number } };
      const room = () => (document.querySelector('.lem-agent-units') as HTMLElement).style.paddingTop;
      const frame = () => new Promise((r) => requestAnimationFrame(r));
      s.scrollTop -= 900;
      await frame();
      await frame();
      const seen = new Set([room()]);
      for (const from = performance.now(); performance.now() - from < 3 * VIEW.still;) {
        s.dispatchEvent(new Event(type));
        await frame();
        seen.add(room());
      }
      return seen.size;
    }, what);
    expect(rooms).toBe(1);
    await rest();
  });
}

test('a sideways wheel or a key that scrolls nothing leaves the room above to be made', async ({ page }) => {
  await agent.session();
  await agent.say(...Array.from({ length: 300 }, (_, i) => says(`m${i}`, `message ${i}\n`.repeat(3))));
  const f = await opened(page);
  await expect(units(f).last()).toContainText('message 299');
  await scroller(f).focus();
  await scroller(f).hover();
  for (const nothing of [() => page.mouse.wheel(40, 0), () => page.keyboard.press('Shift')]) {
    await wheeled(f, 1800, async () => {
      const from = await scroller(f).evaluate((s) => s.scrollTop);
      await page.mouse.wheel(0, -1800);
      await scroller(f).evaluate(async (s, to) => {
        while (s.scrollTop > to) await new Promise((r) => requestAnimationFrame(r));
      }, from - 1799);
      await nothing();
    });
  }
});

test('the room above is made again no sooner on a screen of many frames a second', async ({ page }) => {
  await agent.session();
  await agent.say(...Array.from({ length: 300 }, (_, i) => says(`m${i}`, `message ${i}\n`.repeat(3))));
  const f = await opened(page);
  await expect(units(f).last()).toContainText('message 299');
  const [took, still] = await scroller(f).evaluate(async (s) => {
    const { VIEW } = (await import('/__bitbang__/agent-view.js' as string)) as { VIEW: { still: number } };
    const list = document.querySelector('.lem-agent-units')!;
    window.requestAnimationFrame = (fn) => window.setTimeout(() => fn(performance.now()), 1);
    s.scrollTop -= 900;
    await new Promise((r) => s.addEventListener('scroll', r, { once: true }));
    const from = performance.now();
    await new Promise((r) => new MutationObserver(r).observe(list, { attributeFilter: ['style'] }));
    return [performance.now() - from, VIEW.still] as const;
  });
  expect(took).toBeGreaterThan(still - 50);
});

test('made narrow and wide again, a wheel goes as far as it is turned', async ({ page }) => {
  await agent.session();
  await agent.say(...Array.from({ length: 300 }, (_, i) => says(`m${i}`, `message ${i} ${'with words that wrap '.repeat(30)}`)));
  const f = await opened(page);
  await expect(units(f).last()).toContainText('message 299');
  await scroller(f).hover();
  await wheeled(f, 3000, () => page.mouse.wheel(0, -3000));
  const wide = await scroller(f).evaluate((s) => s.clientWidth);
  await page.setViewportSize({ width: 620, height: 720 });
  await expect.poll(() => scroller(f).evaluate((s) => s.clientWidth)).toBeLessThan(wide);
  await page.setViewportSize({ width: 1280, height: 720 });
  await expect.poll(() => scroller(f).evaluate((s) => s.clientWidth)).toBe(wide);
  // In WebKit a wheel after a resize now and then scrolls nothing until the pointer has moved. Why is not known.
  await page.mouse.move(0, 0);
  await scroller(f).hover();
  await wheeled(f, 2000, () => page.mouse.wheel(0, -2000));
});

test('made narrow and wide again, the words being read stay where they are, and the latest stays the latest', async ({ page }) => {
  await agent.can('queue');
  await agent.session();
  await agent.say(...Array.from({ length: 300 }, (_, i) => says(`m${i}`, Array.from({ length: i % 3 === 0 ? 900 : 90 }, (_, n) => `w${i}x${n}`).join(' '))));
  const f = await opened(page);
  await expect(units(f).last()).toContainText('w299x89');
  const resize = async (width: number) => {
    const was = await scroller(f).evaluate((s) => s.clientWidth);
    await page.setViewportSize({ width, height: 720 });
    await expect.poll(() => scroller(f).evaluate((s) => s.clientWidth)).not.toBe(was);
    await f.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  };
  const fromEnd = () => scroller(f).evaluate((s) => Math.abs(s.scrollTop));
  await resize(620);
  expect(await fromEnd(), 'narrow, at the latest').toBeLessThanOrEqual(1);
  await resize(1280);
  expect(await fromEnd(), 'wide, at the latest').toBeLessThanOrEqual(1);

  await scroller(f).hover();
  await wheeled(f, 3000, () => page.mouse.wheel(0, -3000));
  await f.locator('.lem-agent-box textarea').fill('a line\n'.repeat(5));
  await f.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const word = await f.evaluateHandle(() => {
    const top = document.querySelector('.lem-agent-scroll')!.getBoundingClientRect().top;
    const texts = document.createTreeWalker(document.querySelector('.lem-agent-units')!, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    while (texts.nextNode()) {
      for (const { index } of (texts.currentNode as Text).data.matchAll(/w\d+x\d+/g)) {
        range.setStart(texts.currentNode, index);
        range.setEnd(texts.currentNode, index + 1);
        if (range.getBoundingClientRect().top >= top) return range;
      }
    }
    throw new Error('no word in sight');
  });
  const at = () => word.evaluate((r) => r.getBoundingClientRect().top - document.querySelector('.lem-agent-scroll')!.getBoundingClientRect().top);
  const line = await word.evaluate((r) => parseFloat(getComputedStyle(r.startContainer.parentElement!).lineHeight));
  const from = await at();
  for (const width of [620, 1280]) {
    await resize(width);
    expect(Math.abs((await at()) - from), `${width} wide`).toBeLessThanOrEqual(2 * line);
  }
  // The browser tells of a scroll before it tells of the new size.
  await f.evaluate(() => addEventListener('resize', () => document.querySelector('.lem-agent-scroll')!.dispatchEvent(new Event('scroll')), { once: true }));
  await resize(900);
  expect(Math.abs((await at()) - from), 'made narrow in a scroll').toBeLessThanOrEqual(2 * line);
  await layoutButton(f, 'Terminal').click();
  await expect(view(f)).toBeHidden();
  await page.setViewportSize({ width: 620, height: 720 });
  await expect.poll(() => f.evaluate(() => innerWidth)).toBeLessThanOrEqual(620);
  await layoutButton(f, 'Agent').click();
  await expect(view(f)).toBeVisible();
  await expect.poll(async () => Math.abs((await at()) - from), 'made narrow behind the terminal').toBeLessThanOrEqual(2 * line);
});

test('close to the end and made wider, the reader is not taken along with what comes, and is back where they were', async ({ page }) => {
  await agent.session();
  await agent.say(...Array.from({ length: 60 }, (_, i) => says(`m${i}`, Array.from({ length: i % 3 === 0 ? 900 : 90 }, (_, n) => `w${i}x${n}`).join(' '))));
  await page.setViewportSize({ width: 620, height: 720 });
  const f = await opened(page);
  await expect(units(f).last()).toContainText('w59x89');
  const framed = () => f.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const resize = async (width: number) => {
    const was = await scroller(f).evaluate((s) => s.clientWidth);
    await page.setViewportSize({ width, height: 720 });
    await expect.poll(() => scroller(f).evaluate((s) => s.clientWidth)).not.toBe(was);
    await framed();
  };
  const words = () => units(f).filter({ hasText: 'w59x89' }).evaluate((u) => u.getBoundingClientRect().bottom);
  const wideFrom = async (up: number) => {
    await scroller(f).focus();
    await page.keyboard.press('End');
    await framed();
    await scroller(f).evaluate((s, up) => { s.scrollTop = -up; }, up);
    await framed();
    const from = await words();
    await resize(1280);
    return from;
  };
  for (const [i, up] of [22, 60, 150].entries()) {
    await wideFrom(up);
    const read = await words();
    await agent.say(says(`n${i}`, 'one more '.repeat(60)));
    await expect(units(f).last()).toContainText('one more');
    await framed();
    expect(Math.abs((await words()) - read), `${up} px above the end, a message came`).toBeLessThanOrEqual(1);
    await resize(620);
    const from = await wideFrom(up);
    await resize(620);
    expect(Math.abs((await words()) - from), `${up} px above the end, there and back`).toBeLessThanOrEqual(1);
  }
  // To the end by the user's own key, and told once more of the scroll there.
  await wideFrom(22);
  await page.keyboard.press('End');
  await scroller(f).evaluate((s) => { s.dispatchEvent(new Event('scroll')); });
  await agent.say(says('z', 'the latest '.repeat(200)));
  await expect(units(f).last()).toContainText('the latest');
  await framed();
  expect(await scroller(f).evaluate((s) => Math.abs(s.scrollTop)), 'not taken to the latest').toBeLessThanOrEqual(1);
});

test('a scroll through a message of 1,000 paragraphs measures few of them', async ({ page }) => {
  await agent.session();
  await agent.say(...Array.from({ length: 30 }, (_, i) => says(`m${i}`, `message ${i}`)), says('long', Array.from({ length: 1000 }, (_, i) => `paragraph ${i}`).join('\n\n')));
  const f = await opened(page);
  await expect(units(f).last()).toContainText('paragraph 999');
  const most = await scroller(f).evaluate(async (s) => {
    const measure = Element.prototype.getBoundingClientRect;
    let n = 0;
    Element.prototype.getBoundingClientRect = function () { n++; return measure.call(this); };
    const counts: number[] = [];
    for (let i = 0; i < 20; i++) {
      s.scrollTop -= 60;
      n = 0;
      await new Promise((r) => s.addEventListener('scroll', () => r(null), { once: true }));
      counts.push(n);
    }
    Element.prototype.getBoundingClientRect = measure;
    return Math.max(...counts);
  });
  expect(most).toBeLessThanOrEqual(100);
});

test('no blank is seen over the first message on the way to it', async ({ page }) => {
  await agent.session();
  await agent.say(...Array.from({ length: 100 }, (_, i) => says(`m${i}`, i < 80 ? `message ${i}` : `message ${i}\n\n`.repeat(20))));
  const f = await opened(page);
  await expect(units(f).last()).toContainText('message 99');
  await scroller(f).hover();
  await f.evaluate(() => {
    const w = window as Window & { rtBlank?: number };
    const top = document.querySelector('.lem-agent-scroll')!.getBoundingClientRect().top;
    w.rtBlank = 0;
    const look = () => {
      w.rtBlank = Math.max(w.rtBlank!, document.querySelector('.lem-agent-unit')!.getBoundingClientRect().top - top - 12);
      requestAnimationFrame(look);
    };
    look();
  });
  const start = () => scroller(f).evaluate((s) => s.scrollTop <= s.clientHeight - s.scrollHeight + 1);
  // A wheel a few frames after the other: the view is never at rest on the way.
  for (let left = await scroller(f).evaluate((s) => s.scrollHeight); left > 0 && !(await start()); left -= 3000) {
    for (let i = 0; i < 5; i++) {
      await page.mouse.wheel(0, -600);
      await f.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    }
  }
  await expect.poll(start).toBe(true);
  await expect(units(f).first()).toContainText('message 0');
  expect(await f.evaluate(() => (window as Window & { rtBlank?: number }).rtBlank)).toBeLessThanOrEqual(1);
});

test('a finger lifted from a message drawn again under it leaves the room above to be made', async ({ page }) => {
  await agent.session();
  await agent.say(...Array.from({ length: 300 }, (_, i) => says(`m${i}`, `message ${i}\n`.repeat(3))), says('live', 'being written', false), state('busy'));
  const f = await opened(page);
  await expect(units(f).last()).toContainText('being written');
  const touch = (kind: string, fingers: number) => f.evaluate(([kind, fingers]) => {
    const w = window as Window & { rtUnder?: Element };
    if (kind === 'touchstart') {
      w.rtUnder = [...document.querySelectorAll('.lem-agent-unit')].at(-1)!;
      while (w.rtUnder.firstElementChild !== null) w.rtUnder = w.rtUnder.firstElementChild;
    }
    const e = new Event(kind, { bubbles: true });
    Object.defineProperty(e, 'touches', { value: Array(fingers).fill({}) });
    w.rtUnder!.dispatchEvent(e);
    return w.rtUnder!.isConnected;
  }, [kind, fingers] as const);
  const room = () => f.locator('.lem-agent-list > .lem-agent-units').evaluate((u) => parseFloat(getComputedStyle(u).paddingTop));
  const full = await room();
  await touch('touchstart', 1);
  await agent.say(delta('live', '\n\n# a heading\n\n- a list'));
  await expect(units(f).last()).toContainText('a list');
  expect(await touch('touchend', 0), 'it is not drawn again').toBe(false);
  await scroller(f).evaluate(async (s) => {
    for (let i = 0; i < 20; i++) {
      s.scrollTop -= 200;
      await new Promise((r) => requestAnimationFrame(r));
    }
  });
  await expect.poll(room).toBe(full);
});

test('long messages are drawn a few at a time, as the view opens and as it is scrolled', async ({ page }) => {
  const long = 'a *b* `c` [d](https://e.com) \n'.repeat(700);
  await agent.session();
  await agent.say(...Array.from({ length: 60 }, (_, i) => says(`m${i}`, `message ${i}\n\n${long}`)));
  const f = await terminal(page);
  await activateFrame(page, f);
  await expect(agentBar(f)).toBeVisible();
  // All that is ever drawn: what is too far is taken away again before a frame shows it.
  await f.evaluate(() => {
    const w = window as unknown as { drawn: number };
    w.drawn = 0;
    new MutationObserver((l) => { for (const m of l) w.drawn += m.addedNodes.length; }).observe(document.querySelector('.lem-agent-units')!, { childList: true });
  });
  const drawn = () => f.evaluate(() => (window as unknown as { drawn: number }).drawn);
  await layoutButton(f, 'Agent').click();
  await expect(units(f).last()).toContainText('message 59');
  await expect.poll(drawn).toBeGreaterThan(0);
  expect(await drawn()).toBeLessThanOrEqual(4);
  await f.evaluate(() => {
    document.querySelector('.lem-agent-scroll')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }));
  });
  await expect(units(f).first()).toContainText('message 0');
  await expect(units(f).first()).toBeInViewport();
  expect(await drawn()).toBeLessThanOrEqual(8);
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
  await expect(agentBar(f)).toBeVisible();
  const cdp = info.project.name === 'chromium' ? await page.context().newCDPSession(page) : null;
  // The frame is a process of its own: what slows it is asked of it.
  const own = cdp === null ? null : await page.context().newCDPSession(f).catch(() => cdp);
  const slow = Number(process.env['RT_AGENT_SLOW'] ?? '1');
  if (slow > 1) await own?.send('Emulation.setCPUThrottlingRate', { rate: slow });
  type Opened = Window & { rtOpened?: Promise<{ open: number; opened: number }> };
  await f.evaluate(async () => {
    const frame = () => new Promise<number>((r) => requestAnimationFrame(r));
    const painted = async () => { await frame(); await frame(); };
    const drawn = () => document.querySelectorAll('.lem-agent-scroll .lem-agent-unit').length;
    await painted();
    (window as Opened).rtOpened = new Promise((done) => {
      window.addEventListener('message', async (e) => {
        if ((e.data as { t?: string } | null)?.t !== 'agent_layout') return;
        const t0 = performance.now();
        while (drawn() === 0) await frame();
        await painted();
        done({ open: performance.now() - t0, opened: drawn() });
      }, true);
    });
  });
  await layoutButton(f, 'Agent').click();
  const figures = await f.evaluate(async () => {
    const { open, opened } = await (window as Opened).rtOpened!;
    const frame = () => new Promise<number>((r) => requestAnimationFrame(r));
    const painted = async () => { await frame(); await frame(); };
    const s = document.querySelector('.lem-agent-scroll') as HTMLElement;
    const drawn = () => document.querySelectorAll('.lem-agent-scroll .lem-agent-unit').length;
    let drawnMost = 0;
    const gaps: number[] = [];
    const own: number[] = [];
    let told = 0;
    addEventListener('scroll', () => { told = performance.now(); }, true);
    s.addEventListener('scroll', () => own.push(performance.now() - told));
    let last = await frame();
    for (let i = 0; i < 100; i++) {
      s.scrollTop -= 400;
      const t = await frame();
      gaps.push(t - last);
      last = t;
      drawnMost = Math.max(drawnMost, drawn());
    }
    gaps.sort((a, b) => a - b);
    own.sort((a, b) => a - b);
    const t1 = performance.now();
    s.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }));
    await painted();
    const most = drawnMost;
    const home = performance.now() - t1;
    return { open, opened, most, p50: gaps[50], p95: gaps[95], worst: gaps[99], own: own[own.length >> 1]!, home, first: document.querySelector('.lem-agent-unit')?.textContent };
  });
  console.log(`agent view, 4,000 items, cpu/${slow}: ${JSON.stringify(figures)}`);
  expect(figures.opened).toBeLessThanOrEqual(200);
  expect(figures.most, 'what was scrolled past stayed on the page').toBeLessThanOrEqual(200);
  expect(figures.own, 'ms that the view takes itself for a scroll').toBeLessThanOrEqual(100);
  expect(figures.first).toContain('Question 0');
  // Back down through what was taken away: each step moves what is in sight by that much and no
  // more, and the questions come in order.
  const down = await f.evaluate(async () => {
    const s = document.querySelector('.lem-agent-scroll') as HTMLElement;
    const middle = () => {
      const r = s.getBoundingClientRect();
      return [...document.querySelectorAll('.lem-agent-units > .lem-agent-unit')].find((u) => u.getBoundingClientRect().bottom > r.top + r.height / 2) as HTMLElement;
    };
    const off: number[] = [];
    const seen: number[] = [];
    for (let i = 0; i < 50; i++) {
      const u = middle();
      const top = u.getBoundingClientRect().top;
      s.scrollTop += 400;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      off.push(Math.abs(top - u.getBoundingClientRect().top - 400));
      const n = /(?:Question|Answer|--) ?(\d+)/.exec(middle().textContent ?? '')?.[1];
      if (n !== undefined) seen.push(Number(n));
    }
    return { off: Math.max(...off), seen };
  });
  expect(down.off, 'the conversation jumped').toBeLessThanOrEqual(1.5);
  expect(down.seen.length).toBeGreaterThan(20);
  expect(down.seen).toEqual([...down.seen].sort((a, b) => a - b));
});

/** Closes the page's connection; the next one waits for the call of what this returns. */
async function away(page: Page, f: Frame): Promise<() => void> {
  let back = () => {};
  const held = new Promise<void>((r) => { back = r; });
  await page.route('**/v1/connections', async (r) => {
    await held;
    await r.continue();
  });
  await closeConnections(page);
  await expect(agentState(f).filter({ hasNotText: 'Reconnecting' })).toHaveCount(0);
  return back;
}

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
  // What is said meanwhile comes on the new stream only: the old connection could still bring it,
  // and what follows would meet no stream.
  const back = await away(page, f);
  await agent.say(says('e', 'five'));
  back();
  await expect(units(f)).toHaveText(['one more', 'two', 'three', 'four', 'five'], { timeout: 60_000 });
  expect(await layout(f)).toBe('agent');
  // Switched off: nothing of it stays, and it is not asked for again.
  t0 = Date.now();
  await agent.break('not_found');
  await expect(agentBar(f)).toBeHidden();
  await expect(f.locator('.xterm')).toBeVisible();
  expect(await f.locator('body').textContent()).not.toContain('five');
  expect(await agent.opens(t0)).toEqual([]);
});

test('switched off while the connection was away, nothing of the conversation stays', async ({ page }) => {
  await agent.session();
  await agent.say(says('a', 'one'));
  const f = await opened(page);
  await expect(units(f)).toHaveText(['one']);
  const back = await away(page, f);
  const t0 = Date.now();
  await agent.off();
  back();
  await expect(agentBar(f)).toBeHidden({ timeout: 60_000 });
  await expect(f.locator('.xterm')).toBeVisible();
  await expect(units(f)).toHaveCount(0);
  expect(await agent.opens(t0)).toEqual([]);
});

test('a session that ends is still there to read, and goes with the press to the terminal', async ({ page }) => {
  await agent.session();
  await agent.say(...STORY);
  const f = await opened(page);
  await agent.session(null);
  await expect(agentState(f)).toHaveText('Ended');
  await expect(units(f).last()).toContainText('The login test passes');
  await layoutButton(f, 'Terminal').click();
  await expect(agentBar(f)).toBeHidden();
  // Beneath the terminal the switch comes and goes with it.
  await agent.session();
  await expect(agentBar(f)).toBeVisible();
  await agent.session(null);
  await expect(agentBar(f)).toBeHidden();
});

test('what only the terminal shows is answered there, and no key typed meanwhile lands in it', async ({ page }) => {
  await agent.session();
  await agent.say(...STORY);
  const f = await opened(page);
  const t0 = Date.now();
  await agent.say(state('waiting', { waiting_for: 'permission' }));
  await expect(f.getByText('Claude is asking')).toBeVisible();
  await expect(f.locator('.xterm')).toBeVisible();
  // Where the question is, at the top of a screen with little on it, the bar is not.
  const bar = async () => (await f.locator('.lem-agent-ask').boundingBox())?.y ?? 0;
  const middle = ((await f.locator('.xterm').boundingBox())?.y ?? 0) + ((await f.locator('.xterm').boundingBox())?.height ?? 0) / 2;
  expect(await bar()).toBeGreaterThan(middle);
  await page.keyboard.press('Enter');
  await page.keyboard.type('y');
  // Nor by any other way to the keys than a press: the window come back to, a panel closed, a
  // connection lost.
  await f.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.keyboard.type('y');
  await page.keyboard.press(FIND_KEY);
  await expect(f.locator('.lem-find')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(f.locator('.lem-find')).toBeHidden();
  await page.keyboard.type('y');
  const t1 = Date.now();
  await closeConnections(page);
  await expect.poll(async () => (await agent.opens(t1)).length, { timeout: 60_000 }).toBeGreaterThan(0);
  await expect(agentState(f)).toHaveText('Needs you');
  expect(await layout(f)).toBe('asking');
  await page.keyboard.type('y');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(400);
  expect(await typed(t0), 'a key typed at the conversation answered the question').toBe('');
  expect((await resizes(t0)).filter((l) => l.at < t1), 'the question resized the terminal').toEqual([]);
  await f.locator('.xterm').click();
  // What lay over the top of the grid is gone before anything can be answered.
  await expect(f.getByText('Claude is asking')).toBeHidden();
  await page.keyboard.type('1');
  await expect.poll(() => typed(t0)).toBe('1');
  await agent.say(state('busy'));
  await expect.poll(() => layout(f)).toBe('agent');
  // On a full screen it is at the end, and the bar over the oldest lines.
  await hostPrint(RES.termA, 'line\r\n'.repeat(80) + ' > 1. Yes');
  await expect(f.locator('.lem-test-rows')).toContainText('> 1. Yes');
  await agent.say(state('waiting', { waiting_for: 'permission' }));
  await expect.poll(() => layout(f)).toBe('asking');
  expect(await bar()).toBeLessThan(middle);
  // And follows the screen, as a dialog may be drawn after the bar.
  await page.mouse.move(0, 0);
  await hostPrint(RES.termA, '\x1b[2J\x1b[H > 1. Yes');
  await expect.poll(bar).toBeGreaterThan(middle);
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
  await showBoth(f);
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
  // A button that goes with its press leaves the keys at nobody: still not the terminal's.
  await agent.say(tool('b', 'Bash', { command: 'seq 90' }), result('b', Array.from({ length: 90 }, (_, i) => `line ${i}`).join('\n')));
  await units(f).last().locator('.lem-agent-line').click();
  await f.locator('.lem-history').click();
  await f.locator('.lem-agent-all').click();
  await page.keyboard.type('rm');
  await f.evaluate(() => {
    const d = new DataTransfer();
    d.setData('text/plain', 'PASTED');
    document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true }));
  });
  await page.waitForTimeout(400);
  expect(await typed(t0), 'what was typed or pasted after a press in the conversation reached the program').toBe('');
});

test('beside the terminal, a copy is of what was selected in the conversation', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await agent.session();
  await agent.say(says('w', 'conversation'));
  const f = await opened(page);
  await showBoth(f);
  await f.locator('.xterm').dblclick({ position: { x: 20, y: 8 } });
  await units(f).last().locator('.lem-md').dblclick({ position: { x: 20, y: 10 } });
  await f.evaluate(() => {
    window.addEventListener('copy', (e) => { (window as unknown as { __copy: unknown }).__copy = [e.defaultPrevented, String(getSelection())]; });
  });
  await page.keyboard.press('ControlOrMeta+C');
  await expect.poll(() => f.evaluate(() => (window as unknown as { __copy: unknown }).__copy)).toEqual([false, 'conversation']);
});

test('a file dropped on the conversation goes nowhere, and find does not open behind it', async ({ page }) => {
  await agent.session();
  await agent.say(...STORY);
  const f = await opened(page);
  const t0 = Date.now();
  await page.keyboard.press(FIND_KEY);
  await f.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File(['one'], 'notes.txt'));
    for (const type of ['dragover', 'drop']) document.body.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
  });
  await page.waitForTimeout(500);
  await expect(f.locator('.lem-find')).toBeHidden();
  expect(await typed(t0)).toBe('');
});

const asked = (more: object = {}) => ({ kind: 'approval', id: 'p', at: 1, tool: 't', name: 'Bash', input: { command: 'npm publish', description: 'Look around' }, reason: '', state: 'open', choices: ['allow', 'deny'], ...more });

test('the terminal ended: what was said stays, and nothing is left to answer', async ({ page }) => {
  await agent.session();
  // Asked by a subagent: in the conversation all the same, not in a closed fold.
  await agent.say(...STORY, asked({ agent: 's1' }));
  const f = await opened(page);
  await expect(units(f).last()).toContainText('Run this command?');
  await expect(units(f).last().locator('.lem-agent-pre')).toHaveText(['npm publish']);
  await expect(f.getByRole('button', { name: 'Answer in the terminal' })).toBeVisible();
  await agent.end();
  await expect(agentState(f)).toHaveText('Ended');
  await expect(units(f).last()).toHaveText('No longer asked: npm publish');
  await expect(f.getByRole('button', { name: 'Answer in the terminal' })).toHaveCount(0);
});

test('a call nested without end is said to be so, and holds up nothing after it', async ({ page }) => {
  await agent.session();
  const f = await opened(page);
  const nest = (n: number): unknown => JSON.parse('['.repeat(n) + ']'.repeat(n));
  await agent.say(asked({ id: 'p1', name: 'mcp__x__y', input: { v: nest(4000) } }), asked({ id: 'p2', name: 'mcp__x__y', input: { v: nest(9000) } }), says('z', 'after it'));
  await expect(units(f).last()).toHaveText('after it', { timeout: 3000 });
  await expect(units(f)).toHaveCount(3);
});

// Every way a person's input has to the terminal, each leaving something in its log where the
// terminal has the keys.
const ROUTES: Record<string, (page: Page, f: Frame) => Promise<void>> = {
  'a key': (page) => page.keyboard.type('k'),
  'Enter': (page) => page.keyboard.press('Enter'),
  'a key after the window came back': async (page, f) => {
    await f.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.keyboard.type('w');
  },
  'a key after find closed': async (page) => {
    await page.keyboard.press(FIND_KEY);
    await page.keyboard.press('Escape');
    await page.keyboard.type('f');
  },
  'a key with the focus put on the grid': async (page, f) => {
    await f.evaluate(() => (document.querySelector('.xterm-helper-textarea') as HTMLElement).focus());
    await page.keyboard.type('g');
  },
  'a key at the field itself': (_, f) => f.evaluate(() => {
    document.querySelector('.xterm-helper-textarea')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true } as KeyboardEventInit));
  }),
  'an input method': (_, f) => f.evaluate(async () => {
    const t = document.querySelector('.xterm-helper-textarea') as HTMLTextAreaElement;
    t.value = '';
    t.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    t.value = 'ni';
    t.dispatchEvent(new CompositionEvent('compositionupdate', { data: 'ni', bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));
    t.dispatchEvent(new CompositionEvent('compositionend', { data: 'ni', bubbles: true }));
  }),
  'a paste at the field': (_, f) => paste(f, '.xterm-helper-textarea'),
  'the key bar, and whatever types for it': (_, f) => f.evaluate(() => (window as unknown as { __lemT: { term: { input: (s: string) => void } } }).__lemT.term.input('b')),
  'the menu, and whatever pastes for it': (_, f) => f.evaluate(() => (window as unknown as { __lemT: { term: { paste: (s: string) => void } } }).__lemT.term.paste('m')),
  'the wheel over a program that reads the mouse': (_, f) => f.evaluate(() => {
    const s = document.querySelector('.xterm-screen') as HTMLElement;
    const r = s.getBoundingClientRect();
    for (let i = 0; i < 5; i++) s.dispatchEvent(new WheelEvent('wheel', { deltaY: 100, clientX: r.left + 30, clientY: r.top + 30, bubbles: true, cancelable: true }));
  }),
  'a file dropped': async (page, f) => {
    await f.evaluate(() => {
      const dt = new DataTransfer();
      dt.items.add(new File(['one'], 'notes.txt'));
      for (const type of ['dragover', 'drop']) document.body.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
    });
    await page.waitForTimeout(300);
  },
};
const paste = (f: Frame, at: string) => f.evaluate((to) => {
  const d = new DataTransfer();
  d.setData('text/plain', 'PASTED');
  document.querySelector(to)?.dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true }));
}, at);

const asking = async (f: Frame) => {
  await agent.say(state('waiting', { waiting_for: 'permission' }));
  await expect.poll(() => layout(f)).toBe('asking');
};
/** The agent asks in the terminal, whose history is scrolled back. */
async function historyAsAsked(page: Page): Promise<Frame> {
  const f = await terminal(page);
  await activateFrame(page, f);
  await f.locator('.xterm').click();
  await page.keyboard.type('alt\r');
  await expect(f.locator('.lem-test-rows')).toContainText('alt screen');
  await layoutButton(f, 'Agent').click();
  await asking(f);
  await f.locator('.xterm').hover({ position: { x: 200, y: 200 } });
  await page.mouse.wheel(0, -600);
  await expect(f.locator('.lem-history')).toBeVisible();
  return f;
}
async function fromHistory(page: Page): Promise<Frame> {
  const f = await historyAsAsked(page);
  await f.locator('.lem-history').click({ position: { x: 200, y: 200 } });
  await expect(f.getByText('Claude is asking')).toBeHidden();
  await layoutButton(f, 'Agent').click();
  await expect.poll(() => layout(f)).toBe('agent');
  return f;
}
// What holds the keys in each state, and the last press before it, on the bar or the pane.
const HELD: Record<string, (page: Page) => Promise<Frame>> = {
  'asking, after the connection came back': async (page) => {
    const f = await opened(page);
    await asking(f);
    const t = Date.now();
    await closeConnections(page);
    await expect.poll(async () => (await agent.opens(t)).length, { timeout: 60_000 }).toBeGreaterThan(0);
    await expect(agentState(f)).toHaveText('Needs you');
    return f;
  },
  'asking, with the history scrolled back': async (page) => {
    const f = await historyAsAsked(page);
    await f.getByText('Claude is asking').click();
    return f;
  },
  'the conversation, chosen from the history scrolled back and pressed': fromHistory,
  'asking again, after the conversation was chosen from the history': async (page) => {
    const f = await fromHistory(page);
    await agent.say(state('busy'));
    await asking(f);
    return f;
  },
  // The grid had the keys when the dashboard took them, and the session came back meanwhile.
  'asking, after a press on the pane': async (page) => {
    const f = await opened(page);
    await agent.break('not_found');
    await expect.poll(() => layout(f)).toBe('none');
    await f.locator('.xterm').click();
    await pressChrome(page);
    await closeConnections(page);
    await expect.poll(() => layout(f), { timeout: 60_000 }).toBe('agent');
    await asking(f);
    await paneHead(page, RES.termA).click({ position: { x: 600, y: 8 } });
    await page.waitForTimeout(300);
    return f;
  },
  'the conversation': opened,
  'both, opened by a press': async (page) => {
    await page.setViewportSize({ width: 1600, height: 900 });
    const f = await opened(page);
    await showBoth(f);
    return f;
  },
  'both, with a field of the conversation in use': async (page) => {
    await page.setViewportSize({ width: 1600, height: 900 });
    await agent.can('send');
    await agent.session();
    const f = await opened(page);
    await showBoth(f);
    await f.locator('.xterm').click();
    await f.locator('.lem-box-field').click();
    return f;
  },
};

// Each route alone, so that a hole is named.
async function sentBy(page: Page, f: Frame, skip: string[]): Promise<Record<string, boolean>> {
  await hostPrint(RES.termA, '\x1b[?1000h\x1b[?1006h');
  const sent: Record<string, boolean> = {};
  for (const [name, go] of Object.entries(ROUTES)) {
    if (skip.includes(name)) continue;
    const t0 = Date.now();
    await go(page, f);
    await page.waitForTimeout(250);
    sent[name] = (await typed(t0)) !== '';
  }
  return sent;
}
// Firefox gives a made-up paste no data.
const unable = (browser: string) => (browser === 'firefox' ? ['a paste at the field'] : []);

test('every route of input reaches the program where the terminal has the keys', async ({ page, browserName }) => {
  const f = await terminal(page);
  await activateFrame(page, f);
  await f.locator('.xterm').click();
  const sent = await sentBy(page, f, unable(browserName));
  expect(Object.entries(sent).filter(([, yes]) => !yes).map(([name]) => name)).toEqual([]);
});

for (const [name, held] of Object.entries(HELD)) {
  test(`no route of input reaches the program: ${name}`, async ({ page, browserName }) => {
    await agent.session();
    await agent.say(...STORY);
    const f = await held(page);
    const sent = await sentBy(page, f, unable(browserName));
    expect(Object.entries(sent).filter(([, yes]) => yes).map(([route]) => route)).toEqual([]);
    // The terminal still answers for itself, or a program would hang.
    const t0 = Date.now();
    await hostPrint(RES.termA, '\x1b[5n\x1b[c');
    await expect.poll(() => typed(t0)).toMatch(/^\x1b\[0n\x1b\[\?[\d;]+c$/);
  });
}

test('behind the conversation, Insert path types nothing and says so; an Enter held on Open terminal is no answer', async ({ page }) => {
  await agent.session();
  await agent.say(...STORY);
  const f = await opened(page);
  await layoutButton(f, 'Terminal').click();
  await paneItem(page, RES.termA, 'Files');
  await menusSettled(page);
  await layoutButton(f, 'Agent').click();
  const t0 = Date.now();
  await f.getByRole('button', { name: 'More: README.md', exact: true }).click();
  await f.getByRole('button', { name: 'Insert path', exact: true }).click();
  await expect(f.locator('.lem-note')).toHaveText('Open the terminal to insert a path');
  await f.getByRole('button', { name: 'Close files' }).click();
  await asking(f);
  await f.getByRole('button', { name: 'Open terminal' }).focus();
  for (let i = 0; i < 4; i++) await page.keyboard.down('Enter');
  await page.waitForTimeout(200);
  expect(await typed(t0)).toBe('');
  await page.keyboard.up('Enter');
  await page.keyboard.press('Enter');
  await expect.poll(() => typed(t0)).toBe('\r');
});

test('a program is told that the terminal lost the focus, though the keys are held by then', async ({ page }) => {
  await agent.session();
  await agent.say(...STORY);
  const f = await opened(page);
  await asking(f);
  await f.locator('.xterm').click();
  await hostPrint(RES.termA, '\x1b[?1004h ready');
  await expect(f.locator('.lem-test-rows')).toContainText('ready');
  const t0 = Date.now();
  await layoutButton(f, 'Agent').click();
  await expect.poll(() => typed(t0)).toBe('\x1b[O');
});

test('thinking with nothing said takes no place and is not counted', async ({ page }) => {
  const think = (id: string): Event => ({ kind: 'message', id, at: 1, role: 'thinking', text: '', done: true });
  await agent.session();
  await agent.say(...Array.from({ length: 1000 }, (_, i) => [user(`u${i}`, `Question ${i}`), think(`t${i}`), says(`a${i}`, `Answer ${i}\n`.repeat(4))]).flat());
  const f = await opened(page);
  await expect(units(f).last()).toContainText('Answer 999');
  const most = await f.evaluate(async () => {
    const s = document.querySelector('.lem-agent-scroll') as HTMLElement;
    let n = 0;
    for (let i = 0; i < 200; i++) {
      s.scrollTop += i < 100 ? -400 : 400;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      n = Math.max(n, document.querySelectorAll('.lem-agent-unit').length);
    }
    return n;
  });
  expect(most, 'what was scrolled past stayed on the page').toBeLessThanOrEqual(250);
  await expect(units(f).last()).toContainText('Answer 999');
  // Back at the first new words, though a thinking came before them.
  await layoutButton(f, 'Terminal').click();
  await agent.say(think('t'), says('n0', 'new 0\n\n'.repeat(60)), says('n1', 'new 1\n\n'.repeat(60)), think('tt'));
  await layoutButton(f, 'Agent').click();
  await expect.poll(() => newLine(f, 'new 0')).toBeLessThan(5);
  await expect(f.locator('.lem-agent-down')).toHaveText('1 new');
});

test('6,000 messages at once are taken without the page standing still, and only the last are drawn', async ({ page }) => {
  await agent.session();
  await agent.say(user('u', 'Count'));
  const f = await opened(page);
  await expect(units(f)).toHaveText(['Count']);
  await f.evaluate(() => {
    const w = window as Window & { rtDrawn?: number };
    w.rtDrawn = 0;
    new MutationObserver((all) => { for (const m of all) w.rtDrawn! += m.addedNodes.length; }).observe(document.querySelector('.lem-agent-units')!, { childList: true });
  });
  await agent.say(...Array.from({ length: 6000 }, (_, i) => says(`m${i}`, `m ${i}`)));
  await expect(units(f).last()).toHaveText('m 5999');
  await expect(units(f).last()).toBeInViewport();
  // One go at a time, however the burst was cut on its way: never the most of it.
  expect(await f.evaluate(() => (window as Window & { rtDrawn?: number }).rtDrawn)).toBeLessThan(3000);
});

test('a subagent goes on past the call that started it, dropped as too old', async ({ page }) => {
  await agent.session();
  const many = Array.from({ length: 4600 }, (_, i) => says(`m${i}`, `m ${i}`));
  await agent.say(tool('s', 'Agent', { description: 'big' }), { ...says('e0', 'early'), agent: 's' }, ...many);
  const f = await opened(page);
  await expect(units(f).last()).toContainText('m 4599');
  await agent.say({ ...says('late', 'late step'), agent: 's' });
  await expect(units(f).last()).toContainText('Subagent');
  await units(f).last().locator('.lem-agent-line').click();
  await expect(units(f).last()).toContainText('late step');
});

test('a viewer is never shown the conversation, whatever the engine offers', async ({ page }) => {
  await agent.session();
  await agent.say(...STORY);
  const t0 = Date.now();
  await openAsViewer(page);
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-test-rows')).toContainText('lem-rt view');
  await page.waitForTimeout(500);
  expect(await agent.opens(t0)).toEqual([]);
  expect(await agentBar(f).count()).toBe(0);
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
  expect(await agentBar(f).count()).toBe(0);
  expect(page.url().startsWith(D)).toBe(true);
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 320, height: 640 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });

  test('it opens in the conversation, under one row, with no key strip', async ({ page }) => {
    await agent.session();
    await agent.say(...STORY);
    const f = await terminal(page);
    await sized(f);
    await expect.poll(() => layout(f)).toBe('agent');
    await expect(units(f).last()).toContainText('The login test passes');
    const chosen = (name: string) => paneHead(page, RES.termA).getByRole('button', { name, exact: true });
    expect(await f.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await expect(f.locator('.lem-keybar')).toBeHidden();
    await activateFrame(page, f, { tap: true });
    const t0 = Date.now();
    await chosen('Terminal').tap();
    await expect(f.locator('.xterm')).toBeVisible();
    await chosen('Agent').tap();
    await expect(view(f)).toBeVisible();
    expect(await resizes(t0)).toEqual([]);
  });
});
