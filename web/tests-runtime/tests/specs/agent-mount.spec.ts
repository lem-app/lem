// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The message box and the Markdown of the conversation in the terminal's page: what is written
// there goes to the session and nowhere else, and every action comes to an end.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, activateFrame, closeConnections, hostLog, hostPrint, open, watchCsp } from '../lib/rt.ts';
import { SESSION, STORY, agent, agentBar, delta, layoutButton, says, sent, state, terminal, units, user, type Event, showBoth } from '../lib/agent.ts';

test.beforeEach(async () => {
  await agent.on();
  await agent.can('send', 'queue', 'interrupt');
});
test.afterEach(() => agent.off());

const FIND_KEY = process.platform === 'darwin' ? 'Meta+F' : 'Control+Shift+F';
const field = (f: Frame) => f.locator('.lem-box-field');
const rows = (f: Frame) => f.locator('.lem-box-row:visible');
const STOPPED = 'Not sent. Claude takes messages again once something is typed in the terminal';
const typed = async (t0: number) => (await hostLog('stdin')).filter((l) => l.at >= t0).map((l) => String(l['data'])).join('');

async function opened(page: Page, ...events: Event[]): Promise<Frame> {
  await agent.session();
  await agent.say(...(events.length > 0 ? events : STORY));
  const f = await terminal(page);
  await activateFrame(page, f);
  await layoutButton(f, 'Agent').click();
  await expect(field(f)).toBeVisible();
  return f;
}

test('a message goes to the session shown, whole and once, and no key of it to the terminal', async ({ page }) => {
  const f = await opened(page);
  const t0 = Date.now();
  // The press that opened the conversation put the keys in its box.
  await expect(field(f)).toBeFocused();
  await page.keyboard.type('Run it again');
  await page.keyboard.press('Enter');
  await expect.poll(() => agent.actions(t0)).toHaveLength(1);
  const [a] = await agent.actions(t0);
  expect(a).toEqual({ do: 'queue', text: 'Run it again', id: expect.stringMatching(/^[0-9a-f]{32}$/), epoch: expect.stringMatching(/^[0-9a-f]{16}$/) });
  await expect(field(f)).toHaveValue('');
  await expect(rows(f)).toHaveCount(0);
  expect(await typed(t0)).toBe('');
});

test('two pages on one terminal send side by side, and neither loses its stream', async ({ page, context }) => {
  const one = await opened(page);
  const other = await context.newPage();
  const two = await terminal(other);
  await activateFrame(other, two);
  await layoutButton(two, 'Agent').click();
  const t0 = Date.now();
  for (const [p, f, name] of [[page, one, 'one'], [other, two, 'two']] as const) {
    await p.bringToFront();
    await field(f).click();
    for (const n of [1, 2]) {
      await field(f).fill(`${name} ${n}`);
      await p.keyboard.press('Enter');
      await expect(field(f)).toHaveValue('');
    }
  }
  await expect.poll(async () => (await agent.actions(t0)).map((a) => a['text'])).toEqual(['one 1', 'one 2', 'two 1', 'two 2']);
  expect(new Set((await agent.actions(t0)).map((a) => a['id'])).size).toBe(4);
  await page.waitForTimeout(500);
  expect(await agent.opens(t0), 'a stream was reset and opened again').toEqual([]);
  for (const f of [one, two]) await expect(rows(f)).toHaveCount(0);
});

test('a terminal opened on two pages before either knew of the other keeps both frames, and what is written there', async ({ page, context }) => {
  // The first page's save waits until the second has read; the second's, until there is a draft.
  const gate = () => {
    let pass = () => {};
    const passed = new Promise<void>((r) => { pass = r; });
    return { pass: () => pass(), passed };
  };
  const [read, drafted] = [gate(), gate()];
  const other = await context.newPage();
  for (const [p, g] of [[page, read], [other, drafted]] as const) {
    await p.route('**/v1/workspace', async (r) => {
      if (r.request().method() === 'PUT') await g.passed;
      await r.continue();
    });
  }
  const saves: number[] = [];
  other.on('response', (r) => {
    if (!r.url().endsWith('/v1/workspace')) return;
    if (r.request().method() === 'PUT') saves.push(r.status());
    else read.pass();
  });
  await opened(page);
  // By this one the second page shows that it took in what the first had stored.
  const stored = page.waitForResponse((r) => r.request().method() === 'PUT' && r.ok() && (r.request().postData() ?? '').includes(RES.termB.id));
  await open(page, RES.termB);
  const two = await terminal(other);
  await activateFrame(other, two);
  await layoutButton(two, 'Agent').click();
  const t0 = Date.now();
  await field(two).fill('half a thought');
  await stored;
  await expect(other.locator('[data-ws-entry]')).toHaveCount(1);
  drafted.pass();
  await expect.poll(() => saves[0], 'precondition: the second page wrote over what it had not read').toBe(409);
  await expect(other.locator('[data-ws-entry]')).toHaveCount(2);
  expect(two.isDetached(), 'the frame was replaced').toBe(false);
  await expect(field(two)).toHaveValue('half a thought');
  expect(await agent.opens(t0)).toEqual([]);
});

test('a message and a stop come to an end when the connection is lost or the session changes', async ({ page }) => {
  const f = await opened(page, ...STORY, state('busy'));
  await agent.outcome(null);
  await field(f).fill('one');
  await page.keyboard.press('Enter');
  await f.getByRole('button', { name: 'Stop' }).click();
  await expect(rows(f)).toContainText(['Sending']);
  let t0 = Date.now();
  await closeConnections(page);
  await expect(rows(f)).toContainText(['May not have been sent'], { timeout: 60_000 });
  await expect(f.locator('.lem-box-note')).toHaveText('May not have stopped');
  await expect.poll(async () => (await agent.opens(t0)).length, { timeout: 60_000 }).toBeGreaterThan(0);
  await expect(f.locator('.lem-agent-status')).toHaveText('Working');
  // Never again by itself; and Stop is not dead.
  expect(await agent.actions(t0)).toEqual([]);
  await f.getByRole('button', { name: 'Stop' }).click();
  await expect.poll(async () => (await agent.actions(t0)).map((a) => a['do'])).toEqual(['interrupt']);
  await f.getByRole('button', { name: 'Send again' }).click();
  await expect.poll(async () => (await agent.actions(t0)).length).toBe(2);
  t0 = Date.now();
  await agent.session();
  await expect(rows(f)).toContainText(['May not have been sent']);
  expect(await agent.actions(t0)).toEqual([]);
});

test('a queued message is shown once while it waits, and why it was not taken', async ({ page }) => {
  const f = await opened(page, ...STORY, state('busy'));
  await agent.outcome(null);
  const t0 = Date.now();
  await field(f).fill('then this');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await agent.actions(t0)).length).toBe(1);
  const id = (await agent.actions(t0))[0]?.['id'];
  await agent.say(state('busy', { queue: [{ id, text: 'then this' }] }));
  await expect(rows(f)).toHaveText(['Queuedthen this']);
  await page.waitForTimeout(600);
  await expect(rows(f)).toHaveText(['Queuedthen this']);
  await agent.say(state('busy', { queue: [] }), { kind: 'outcome', re: id, ok: false, code: 'stopped' });
  await expect(f.locator('.lem-box-note')).toHaveText(STOPPED);
  await expect(field(f)).toHaveValue('then this');
  await expect(rows(f)).toHaveCount(0);
  // Refused while another is being written: it stands above that one.
  const t1 = Date.now();
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await agent.actions(t1)).length).toBe(1);
  await field(f).fill('something else');
  await agent.say({ kind: 'outcome', re: (await agent.actions(t1))[0]?.['id'], ok: false, code: 'stopped' });
  await expect(rows(f)).toContainText([`then this${STOPPED}`]);
  await expect(field(f)).toHaveValue('something else');
});

/** One message queued, the connection lost, and the stream on again with the message still queued. */
async function queuedThenBack(page: Page): Promise<{ f: Frame; queue: object[] }> {
  const f = await opened(page, ...STORY, state('busy'));
  await agent.outcome(null);
  const t0 = Date.now();
  await field(f).fill('then this');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await agent.actions(t0)).length).toBe(1);
  const queue = [{ id: (await agent.actions(t0))[0]?.['id'], text: 'then this' }];
  await agent.say(state('busy', { queue }));
  await expect(rows(f)).toHaveText(['Queuedthen this']);
  const t1 = Date.now();
  await closeConnections(page);
  await expect.poll(async () => (await agent.opens(t1)).length, { timeout: 60_000 }).toBeGreaterThan(0);
  await expect(f.locator('.lem-agent-status')).toHaveText('Working');
  await agent.say(state('busy', { queue, model: 'claude-opus-5-5' }));
  await expect(f.locator('.lem-box')).toContainText('Opus 5.5');
  await expect(rows(f)).toHaveText(['Queuedthen this']);
  return { f, queue };
}

for (const first of ['message', 'queue'] as const) {
  test(`a queued message is one row after the connection was lost and came back, until it is in the conversation (${first} first)`, async ({ page }) => {
    const { f } = await queuedThenBack(page);
    const its = [sent('q1', 'then this'), state('busy', { queue: [] })];
    await agent.say(...(first === 'message' ? its : its.reverse()));
    await expect(units(f).last()).toContainText('then this');
    await expect(rows(f)).toHaveCount(0);
  });
}

test('a queued message refused after the connection was lost stays, whatever else is said in its words', async ({ page }) => {
  const { f, queue } = await queuedThenBack(page);
  await agent.say(state('idle', { queue: [] }), { kind: 'outcome', re: (queue[0] as { id: string }).id, ok: false, code: 'stopped' });
  await expect(rows(f)).toContainText(['then thisMay not have been sent']);
  await agent.say(user('q1', 'then this'), sent('q2', 'then that'));
  await expect(units(f).last()).toContainText('then that');
  await expect(rows(f)).toContainText(['then thisMay not have been sent']);
  // It had gone in after all.
  await agent.say(sent('q3', 'then this'));
  await expect(rows(f)).toHaveCount(0);
});

test('a queued message stays when the stream is refused and offered again, and the history has the same words', async ({ page }) => {
  const { f } = await queuedThenBack(page);
  await agent.break('not_found');
  await expect(agentBar(f)).toBeHidden();
  await agent.session();
  await agent.say(sent('old', 'then this'), state('idle'));
  const t0 = Date.now();
  await closeConnections(page);
  await expect.poll(async () => (await agent.opens(t0)).length, { timeout: 60_000 }).toBeGreaterThan(0);
  await expect(agentBar(f)).toBeVisible();
  await layoutButton(f, 'Agent').click();
  await expect(rows(f)).toContainText(['then thisMay not have been sent']);
});

test('lost before the queue was told, it is queued once the session says so; another session leaves it open', async ({ page }) => {
  const f = await opened(page, ...STORY, state('busy'));
  await agent.outcome(null);
  const t0 = Date.now();
  await field(f).fill('then this');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await agent.actions(t0)).length).toBe(1);
  const queue = [{ id: (await agent.actions(t0))[0]?.['id'], text: 'then this' }];
  const t1 = Date.now();
  await closeConnections(page);
  await expect(rows(f)).toContainText(['May not have been sent'], { timeout: 60_000 });
  await expect.poll(async () => (await agent.opens(t1)).length, { timeout: 60_000 }).toBeGreaterThan(0);
  await agent.say(state('busy', { queue }));
  await expect(rows(f)).toHaveText(['Queuedthen this']);
  await agent.session();
  await expect(rows(f)).toContainText(['May not have been sent']);
});

test('what is written as the agent asks goes on, with a way to the terminal over it', async ({ page }) => {
  const f = await opened(page, ...STORY, state('busy'));
  const t0 = Date.now();
  await field(f).click();
  await page.keyboard.type('fix the ');
  await agent.say(state('waiting', { waiting_for: 'permission' }));
  await expect(f.getByText('Claude is asking')).toBeVisible();
  await expect(f.getByRole('button', { name: 'Open terminal' })).toBeVisible();
  await page.keyboard.type('login ');
  await agent.say(state('busy'));
  await expect(f.getByText('Claude is asking')).toBeHidden();
  await page.keyboard.type('test');
  await expect(field(f)).toHaveValue('fix the login test');
  expect(await typed(t0)).toBe('');
});

test('a question answered in the terminal, with one Enter too many, does not send the draft', async ({ page }) => {
  const f = await opened(page, ...STORY, state('busy'));
  await field(f).fill('half a thou');
  await agent.say(state('waiting', { waiting_for: 'permission' }));
  await f.getByRole('button', { name: 'Open terminal' }).click();
  const t0 = Date.now();
  await page.keyboard.press('Enter');
  await expect.poll(() => typed(t0)).toBe('\r');
  await agent.say(state('busy'));
  await expect(field(f)).toBeVisible();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(400);
  expect(await agent.actions(t0)).toEqual([]);
  expect(await typed(t0)).toBe('\r');
  await expect(field(f)).toHaveValue('half a thou');
});

test.describe('on a tablet', () => {
  test.use({ viewport: { width: 1180, height: 820 }, hasTouch: true, isMobile: true });
  test('the grid scrolled by a finger leaves find and copy to the box that has the keys', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'only there can a finger be drawn over the page');
    const f = await opened(page);
    await showBoth(f);
    // On a touch screen the menu's choice gives no keys, and the first tap gives them to the frame.
    await activateFrame(page, f, { tap: true });
    await field(f).tap();
    await page.keyboard.type('words');
    const b = (await f.locator('.xterm').boundingBox())!;
    const cdp = await page.context().newCDPSession(page);
    const at = (dy: number) => [{ x: b.x + b.width / 2, y: b.y + b.height / 2 + dy }];
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(0) });
    for (const d of [10, 30, 60, 90]) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: at(d) });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await expect(field(f)).toBeFocused();
    const t0 = Date.now();
    await page.keyboard.press(FIND_KEY);
    await page.waitForTimeout(200);
    await expect(f.locator('.lem-find')).toBeHidden();
    await page.keyboard.type('!');
    await expect(field(f)).toHaveValue('words!');
    expect(await typed(t0)).toBe('');
  });
});

test('a message that waited as the conversation was cleared is back in the box', async ({ page }) => {
  const f = await opened(page, ...STORY, state('busy'));
  await agent.outcome(null);
  const t0 = Date.now();
  await field(f).fill('then this');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await agent.actions(t0)).length).toBe(1);
  const id = (await agent.actions(t0))[0]?.['id'];
  await agent.say(state('busy', { queue: [{ id, text: 'then this' }] }));
  await expect(rows(f)).toHaveText(['Queuedthen this']);
  // All at once, as the engine says it: the answer, and the next conversation, empty.
  await agent.say(
    { kind: 'outcome', re: id, ok: false, code: 'gone' },
    { kind: 'start', epoch: 'fedcba9876543210', resumed: false, cut: false, can: ['send', 'queue', 'interrupt'], session: { ...SESSION, id: 'next' } },
    { kind: 'ready' },
  );
  await expect(units(f)).toHaveCount(0);
  await expect(field(f)).toHaveValue('then this');
  await expect(f.locator('.lem-box-note')).toHaveText('Not sent: the conversation has ended');
  await expect(rows(f)).toHaveCount(0);
});

test('copy, paste, find and keys in the box are the box\'s, with the terminal scrolled back beside it', async ({ page, browserName }) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  const f = await opened(page);
  await showBoth(f);
  await f.locator('.xterm').click();
  await page.keyboard.type('alt\r');
  await expect(f.locator('.lem-test-rows')).toContainText('alt screen');
  await page.mouse.wheel(0, -600);
  await expect(f.locator('.lem-history')).toBeVisible();
  await field(f).click();
  const t0 = Date.now();
  await page.keyboard.type('words here');
  await page.keyboard.press('ControlOrMeta+A');
  await f.evaluate(() => {
    document.addEventListener('copy', (e) => {
      const t = e.target as HTMLTextAreaElement;
      (window as unknown as { __copy: unknown }).__copy = [e.defaultPrevented, t.value.slice(t.selectionStart, t.selectionEnd)];
    }, true);
  });
  await page.keyboard.press('ControlOrMeta+C');
  await expect.poll(() => f.evaluate(() => (window as unknown as { __copy: unknown }).__copy)).toEqual([false, 'words here']);
  await expect(f.locator('.lem-history')).toBeVisible();
  if (browserName !== 'firefox') {
    const left = await field(f).evaluate((t) => {
      const d = new DataTransfer();
      d.setData('text/plain', 'PASTED');
      return t.dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true }));
    });
    expect(left, 'the paste was taken from the box').toBe(true);
  }
  await page.keyboard.press(FIND_KEY);
  await page.waitForTimeout(200);
  await expect(f.locator('.lem-find')).toBeHidden();
  await page.keyboard.press('End');
  await page.keyboard.type('!');
  await expect(field(f)).toHaveValue('words here!');
  await expect(f.locator('.lem-history')).toBeVisible();
  expect(await typed(t0)).toBe('');
});

test('a copy in the box is of the box, with something selected in the terminal', async ({ page, browserName }) => {
  test.skip(browserName === 'firefox', 'a made copy event has no clipboard there');
  await page.setViewportSize({ width: 1600, height: 900 });
  const f = await opened(page);
  await hostPrint(RES.termA, `\x1b[2J\x1b[H${'terminalword\r\n'.repeat(10)}`);
  await showBoth(f);
  await f.locator('.xterm').dblclick({ position: { x: 60, y: 60 } });
  const copied = () => f.evaluate(() => {
    const d = new DataTransfer();
    document.activeElement?.dispatchEvent(new ClipboardEvent('copy', { clipboardData: d, bubbles: true, cancelable: true }));
    return d.getData('text/plain');
  });
  expect(await copied(), 'nothing was selected in the terminal').toContain('terminalword');
  await field(f).click();
  await page.keyboard.type('words here');
  await page.keyboard.press('ControlOrMeta+A');
  expect(await copied(), 'the copy was taken from the box').toBe('');
});

test('the draft stays through every layout and the end of the session', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  const f = await opened(page);
  await field(f).fill('half a thou');
  await field(f).evaluate((t) => { (window as unknown as { __field: Element }).__field = t; });
  await layoutButton(f, 'Terminal').click();
  await showBoth(f);
  await layoutButton(f, 'Agent').click();
  await agent.say(state('waiting', { waiting_for: 'permission' }));
  await expect(f.getByText('Claude is asking')).toBeVisible();
  await agent.say(state('idle'));
  await expect(field(f)).toBeVisible();
  await agent.session(null);
  await expect(f.locator('.lem-agent-status')).toHaveText('Ended');
  await expect(f.getByRole('button', { name: 'Send' })).toBeHidden();
  await agent.session();
  await expect(f.getByRole('button', { name: 'Send' })).toBeVisible();
  await expect(field(f)).toHaveValue('half a thou');
  expect(await field(f).evaluate((t) => (window as unknown as { __field: Element }).__field === t)).toBe(true);
});

test('a frame given the keys by no press takes no text into the box, and the draft is kept', async ({ page }) => {
  const f = await opened(page);
  await field(f).fill('draft');
  const value = await field(f).evaluate((el) => {
    const t = el as HTMLTextAreaElement;
    // As when the keys went elsewhere and another frame put them back here.
    window.dispatchEvent(new Event('blur'));
    t.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    t.value = 'draftni';
    t.dispatchEvent(new InputEvent('input', { data: 'ni', inputType: 'insertCompositionText', bubbles: true }));
    const during = t.value;
    t.value = 'draftni';
    t.dispatchEvent(new CompositionEvent('compositionend', { data: 'ni', bubbles: true }));
    return [during, t.value];
  });
  expect(value).toEqual(['draft', 'draft']);
});

test('the agent\'s words are drawn as Markdown, and a link only asks', async ({ page, context }) => {
  const csp = await watchCsp(context);
  const f = await opened(page,
    says('m1', 'It is **done**, see [the docs](https://example.com/a) and [this](javascript:alert(1)).\n\n<img src=x onerror=alert(1)>\n\n```\nnpm test\n```'),
    { kind: 'message', id: 'u', at: 1, role: 'user', text: 'as **typed**', done: true },
    { kind: 'message', id: 's', at: 1, role: 'summary', text: 'The session so far', done: true },
    says('m2', '', false));
  const first = units(f).first();
  await expect(first.locator('strong')).toHaveText('done');
  await expect(first.locator('pre')).toHaveText('npm test');
  expect(await first.locator('img, [href], [src], [onerror]').count()).toBe(0);
  await expect(first).toContainText('<img src=x onerror=alert(1)>');
  await expect(first.getByRole('link')).toHaveCount(1);
  await expect(units(f).nth(1)).toContainText('as **typed**');
  const summary = units(f).nth(2);
  await expect(summary).toHaveText('Conversation compacted');
  await summary.locator('.lem-agent-line').click();
  await expect(summary).toContainText('The session so far');
  await agent.say(delta('m2', '- one\n- t'));
  await agent.say(delta('m2', 'wo'));
  await expect(units(f).last().locator('li')).toHaveText(['one', 'two']);
  let popups = 0;
  page.on('popup', () => { popups++; });
  await first.getByRole('link').click();
  await expect(f.locator('.lem-link-offer, .lem-copy-offer').filter({ hasText: 'example.com' })).toBeVisible();
  expect(popups).toBe(0);
  expect(csp).toEqual([]);
});

const LONG: [string, string, string, string, number][] = [
  ['a code block', 'pre', '```\n', 'const value = await read(stream, { from: epoch, seq });\n'.repeat(6), 1],
  ['a paragraph', 'p', '', 'a *b* `c` [d](https://e.com) \n'.repeat(12), 80],
  ['a list', 'ul', '', '- a *b* `c` d\n'.repeat(24), 30],
  ['a table', 'table', '| x | y | z |\n|---|---|---|\n', '| a *b* | `c` | d |\n'.repeat(18), 35],
];
for (const [what, tag, head, piece, start] of LONG) {
  test(`${what} that grows to the most a message shows leaves the terminal its time`, async ({ page }) => {
    const f = await opened(page, says('m', head + piece.repeat(start), false), says('tick', '# at', false));
    const [grown, tick] = [units(f).first(), units(f).last()];
    await expect(grown.locator(tag)).toBeVisible();
    await expect(tick).toHaveText('at');
    // The view's clock stands still but for what the test adds: a drawing takes `cost`, whatever the machine's load.
    const cost = 10;
    const clock = await f.evaluateHandle(([tag, cost]) => {
      const c = { now: Math.ceil(performance.now()), drawn: [] as number[] };
      performance.now = () => c.now;
      let made = false;
      const create = document.createElement.bind(document);
      document.createElement = ((name: string) => {
        if (name === tag) {
          made = true;
          c.drawn.push(c.now);
        }
        return create(name);
      }) as typeof document.createElement;
      const height = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight')!;
      Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
        ...height,
        get() {
          if (made) c.now += cost;
          made = false;
          return height.get!.call(this) as number;
        },
      });
      return c;
    }, [tag, cost] as const);
    const pass = (ms: number) => clock.evaluate((c, ms) => { c.now += ms; }, ms);
    for (let i = 0; i < 40; i++) {
      await agent.say(delta('m', piece), delta('tick', ` ${i}`));
      await expect(tick).toContainText(` ${i}`);
      await pass(cost);
    }
    await agent.say(delta('m', '\n```\n\nthe end'));
    await pass(5 * cost);
    await expect(grown).toContainText(what === 'a code block' ? 'the end' : 'Shortened here. The terminal has all of it.');
    const drawn = await clock.evaluate((c) => c.drawn);
    expect(drawn.length, 'it was drawn as it grew').toBeGreaterThan(5);
    const apart = drawn.slice(1).map((at, i) => at - drawn[i]!);
    expect(Math.min(...apart), `drawn ${drawn.length} times: more than a fifth of the time`).toBeGreaterThanOrEqual(5 * cost);
  });
}
