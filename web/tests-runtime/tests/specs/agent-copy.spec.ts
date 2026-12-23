// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Copy in the Agent view: of a message as it was written, and of a code block alone.

import type { Frame, Locator, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, activateFrame, hostLog, pressChrome, resourceFrame } from '../lib/rt.ts';
import { openAsViewer } from '../lib/viewer.ts';
import { STORY, agent, delta, edited, layoutButton, result, says, sent, state, terminal, tool, units, user, view } from '../lib/agent.ts';

test.beforeEach(() => agent.on());
test.afterEach(() => agent.off());

const CODE = 'const s = await write();\n\tif (!s) return;';
const ANSWER = `It **races** the write, see \`session.ts\`:\n\n\`\`\`ts\n${CODE}\n\`\`\`\n\n- one <b>\n- two \u202e`;
const ASKED = 'Why does *login* fail?\n  And <b>when</b>?';

/** What the frame puts on the clipboard, [type, text] each, by either way there is. */
async function watchCopies(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const put: [string, string][] = [];
    (window as unknown as { __put: typeof put }).__put = put;
    const set = DataTransfer.prototype.setData;
    DataTransfer.prototype.setData = function (this: DataTransfer, type: string, data: string) {
      put.push([type, data]);
      set.call(this, type, data);
    };
    const clip = navigator.clipboard as Clipboard | undefined;
    if (clip === undefined) return;
    const write = clip.writeText.bind(clip);
    clip.writeText = (text) => {
      put.push(['text/plain', text]);
      return write(text);
    };
    clip.write = () => {
      put.push(['more than text', '']);
      return Promise.resolve();
    };
  });
}
const copies = (f: Frame) => f.evaluate(() => (window as unknown as { __put: [string, string][] }).__put.splice(0));

async function opened(page: Page, { tap = false } = {}): Promise<Frame> {
  await watchCopies(page);
  const f = await terminal(page);
  await activateFrame(page, f, { tap });
  await layoutButton(f, 'Agent').click();
  await expect(view(f)).toBeVisible();
  return f;
}

const buttons = (l: Frame | Locator) => l.locator('.lem-agent-copy');
const ofMessage = (unit: Locator) => unit.locator('> .lem-agent-copy');
const ofCode = (unit: Locator) => unit.locator('.lem-md-code > .lem-agent-copy');

async function press(page: Page, over: Locator, b: Locator): Promise<void> {
  await page.mouse.move(0, 0);
  await over.hover();
  await b.click();
  await expect(b).toHaveAccessibleName('Copied');
}

test('a message is copied as it was written and a code block alone, as plain text, and nobody is told', async ({ page, context, browserName }) => {
  if (browserName === 'chromium') await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: D });
  await page.addInitScript(() => {
    if (window !== window.top) return;
    const got: string[] = [];
    (window as unknown as { __got: string[] }).__got = got;
    addEventListener('message', (e) => got.push(JSON.stringify(e.data)));
  });
  await agent.session();
  await agent.say(user('u', ASKED), says('a', ANSWER), says('b', 'Another.'));
  const f = await opened(page);
  await expect(units(f)).toHaveCount(3);
  const told = () => page.evaluate(() => (window as unknown as { __got: string[] }).__got.splice(0).join('\n'));
  await told();
  const t0 = Date.now();
  const [question, answer] = [units(f).nth(0), units(f).nth(1)];
  for (const [over, b, want] of [
    [question, ofMessage(question), ASKED],
    [answer, ofMessage(answer), ANSWER],
    [answer.locator('.lem-md-code'), ofCode(answer), CODE],
  ] as const) {
    await activateFrame(page, f);
    await press(page, over, b);
    expect(await copies(f)).toEqual([['text/plain', want]]);
    if (browserName === 'chromium') {
      await pressChrome(page);
      const held = await page.evaluate(async () => {
        const items = await navigator.clipboard.read();
        return Promise.all(items.flatMap((i) => i.types.map(async (t) => [t, await (await i.getType(t)).text()])));
      });
      expect(held).toEqual([['text/plain', want]]);
    }
    await expect(b).toHaveAccessibleName('Copy');
  }
  expect(await agent.actions(t0)).toEqual([]);
  expect((await hostLog('stdin')).filter((l) => l.at >= t0)).toEqual([]);
  expect(await told()).not.toMatch(/races|login|await write|cop(y|ied)/i);
});

test('only the messages have one, and only a press of the person copies', async ({ page }) => {
  await agent.session();
  await agent.say(...STORY.slice(0, -1), { ...says('th', 'Hm.'), role: 'thinking' }, ...edited('e', 'a.ts', ['-a', '+b']), tool('t', 'Bash', { command: 'ls' }), result('t', 'a'), state('idle'));
  const f = await opened(page);
  await expect(f.locator('.lem-agent-end')).toContainText('changed');
  const shut = f.locator('.lem-agent-line[aria-expanded="false"]');
  while ((await shut.count()) > 0) await shut.first().click();
  // u1, a1, the subagent's a2, and a3.
  await expect(buttons(f)).toHaveCount(4);
  await expect(f.locator('[data-role] > .lem-agent-copy')).toHaveCount(4);
  const b = ofMessage(units(f).first());
  await b.evaluate((e) => {
    (e as HTMLElement).click();
    e.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await b.focus();
  await page.keyboard.press('Shift');
  expect(await copies(f)).toEqual([]);
  await expect(b).toHaveAccessibleName('Copy');
  await page.keyboard.press('Enter');
  await expect(b).toHaveAccessibleName('Copied');
  expect(await copies(f)).toEqual([['text/plain', 'Fix the flaky login test']]);
});

test('under a closed line there is none to reach; open, a subagent\'s answer and its code are copied, a thought\'s are not', async ({ page }) => {
  await agent.session();
  await agent.say(
    { ...says('th', ANSWER), role: 'thinking' }, says('m', 'So.'),
    tool('s', 'Agent', { description: 'look' }), { ...says('in', ANSWER), agent: 's' }, result('s', 'ok'), state('idle'),
  );
  const f = await opened(page);
  const [thought, fold] = [units(f).nth(0), units(f).nth(2)];
  await expect(buttons(f).filter({ visible: true })).toHaveCount(1);
  await expect(thought.locator('.lem-agent-body')).toHaveCount(0);
  await thought.locator('.lem-agent-line').click();
  await expect(thought.locator('pre')).toContainText('await write()');
  await expect(buttons(thought)).toHaveCount(0);
  await fold.locator('> .lem-agent-line').click();
  const answer = fold.locator('[data-role="assistant"]');
  for (const [over, b, want] of [[answer, ofMessage(answer), ANSWER], [answer.locator('.lem-md-code'), ofCode(answer), CODE]] as const) {
    await press(page, over, b);
    expect(await copies(f)).toEqual([['text/plain', want]]);
  }
  await fold.locator('> .lem-agent-line').click();
  await expect(buttons(f).filter({ visible: true })).toHaveCount(1);
});

test('a copy the browser refuses is not said to be one', async ({ page }) => {
  await agent.session();
  await agent.say(says('a', 'Words'));
  const f = await opened(page);
  await f.evaluate(() => {
    document.execCommand = () => false;
    navigator.clipboard.writeText = () => {
      document.body.dataset['refused'] = '';
      return Promise.reject(new DOMException('', 'NotAllowedError'));
    };
  });
  const b = ofMessage(units(f).first());
  await units(f).first().hover();
  await b.click();
  await expect(f.locator('body')).toHaveAttribute('data-refused', '');
  await page.waitForTimeout(300); // wait-ok: nothing is to come of it
  // Asked once: a retried look would pass when "Copied" is over.
  expect(await b.getAttribute('aria-label')).toBe('Copy');
});

test('a guest who is shown the conversation copies from it', async ({ page }) => {
  await watchCopies(page);
  await agent.session();
  await agent.say(says('a', ANSWER));
  await openAsViewer(page, { typist: true });
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  await activateFrame(page, f);
  await layoutButton(f, 'Agent').click();
  const t0 = Date.now();
  await press(page, units(f).first(), ofMessage(units(f).first()));
  expect(await copies(f)).toEqual([['text/plain', ANSWER]]);
  expect(await agent.actions(t0)).toEqual([]);
});

test('out of sight and of reach until the pointer or the keys are on it, and no text moves', async ({ page }) => {
  await agent.session();
  await agent.say(user('u', ASKED), says('a', ANSWER));
  const f = await opened(page);
  const answer = units(f).nth(1);
  const places = () => f.locator('.lem-agent-units').evaluate((e) => {
    const r = document.createRange();
    r.selectNodeContents(e);
    return JSON.stringify([...r.getClientRects()]);
  });
  const [mine, whole, code] = [ofMessage(units(f).first()), ofMessage(answer), ofCode(answer)];
  const seen = async () => Promise.all([mine, whole, code].map((b) => b.evaluate((e) => getComputedStyle(e).opacity === '1' && getComputedStyle(e).pointerEvents === 'auto')));
  await page.mouse.move(0, 0);
  await expect.poll(seen).toEqual([false, false, false]);
  const was = await places();
  await answer.locator('.lem-md > p').hover();
  await expect.poll(seen).toEqual([false, true, false]);
  await answer.locator('.lem-md-code').hover();
  await expect.poll(seen).toEqual([false, true, true]);
  await units(f).first().hover();
  await expect.poll(seen).toEqual([true, false, false]);
  await page.mouse.move(0, 0);
  await f.locator('.lem-agent-scroll').focus();
  for (const b of [mine, code, whole]) {
    await page.keyboard.press('Tab');
    await expect(b).toBeFocused();
    await expect.poll(async () => b.evaluate((e) => getComputedStyle(e).opacity)).toBe('1');
    expect(await places()).toBe(was);
  }
  await page.keyboard.press('Space');
  await expect(whole).toHaveAccessibleName('Copied');
  expect(await places()).toBe(was);
});

test('a message has none while it is written, and one once it ends or is stopped', async ({ page }) => {
  await agent.session();
  await agent.say(user('u', 'Go'), state('busy'), says('a', 'Half\n\n```\na\n```\n\nand', false));
  const f = await opened(page);
  const answer = units(f).nth(1);
  await expect(answer).toContainText('and');
  await expect(buttons(answer).filter({ visible: true })).toHaveCount(0);
  await agent.say(delta('a', ' more'), says('a', 'Half\n\n```\na\n```\n\nand more.'));
  await expect(buttons(answer).filter({ visible: true })).toHaveCount(2);
  await press(page, answer, ofMessage(answer));
  expect(await copies(f)).toEqual([['text/plain', 'Half\n\n```\na\n```\n\nand more.']]);
  await agent.say(says('b', 'Stopped he', false));
  await expect(units(f).nth(2)).toContainText('Stopped he');
  await expect(buttons(units(f).nth(2)).filter({ visible: true })).toHaveCount(0);
  await agent.say(state('idle'));
  await expect(buttons(units(f).nth(2)).filter({ visible: true })).toHaveCount(1);
});

test('a message of over 1 MB is copied whole, and the page goes on', async ({ page }) => {
  const long = `${'All of it, word for word.\n'.repeat(45_000)}The end.`;
  expect(long.length).toBeGreaterThan(1 << 20);
  await agent.session();
  await agent.say(says('a', long));
  const f = await opened(page);
  const b = ofMessage(units(f).first());
  await b.focus();
  await f.evaluate(() => {
    const w = window as unknown as { __gap: number };
    w.__gap = 0;
    let last = performance.now();
    const next = (): void => {
      w.__gap = Math.max(w.__gap, performance.now() - last);
      last = performance.now();
      requestAnimationFrame(next);
    };
    next();
  });
  await page.keyboard.press('Enter');
  await expect(b).toHaveAccessibleName('Copied');
  const put = await copies(f);
  expect(put.length).toBe(1);
  expect(put[0]?.[1] === long, 'the clipboard was given something else').toBe(true);
  expect(await f.evaluate(() => (window as unknown as { __gap: number }).__gap)).toBeLessThan(1000);
});

// The view's own look is light; it is dark in the terminal's.
for (const [name, look, scheme] of [
  ['light', {}, 'light'],
  ['dark', { theme: 'lem-dark', agent: { theme: 'terminal', size: 14, mono: false } }, 'terminal'],
] as const) {
  test.describe(`a phone 320 px wide, ${name}`, () => {
    test.use({ viewport: { width: 320, height: 640 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });

    test('always there, faint, and over no words', async ({ page }) => {
      await page.addInitScript((kept) => localStorage.setItem('lem.terminal.look.v1', kept), JSON.stringify(look));
      const line = 'word '.repeat(40).trim();
      await agent.session();
      await agent.can('send');
      await agent.say(
        user('u1', line), says('a1', line), user('u2', 'Ok'), says('a2', `\`\`\`\n${line}\n${line}\n\`\`\``), sent('u3', 'x'.repeat(200)),
        tool('t', 'Bash', { command: line }), result('t'), says('a3', 'Ok'), says('a4', `${line}\n\n\`\`\`\n${line}\n\`\`\`\n\n${line}`), state('idle'),
      );
      const f = await opened(page, { tap: true });
      await expect(units(f)).toHaveCount(8);
      await expect(buttons(f).filter({ visible: true })).toHaveCount(9);
      await expect(f.locator('body')).toHaveAttribute('data-agent-look', scheme);
      const { over, out, faint } = await f.evaluate(() => {
        const words: DOMRect[] = [];
        const walk = document.createTreeWalker(document.querySelector('.lem-agent-units') as Element, NodeFilter.SHOW_TEXT);
        while (walk.nextNode()) {
          const r = document.createRange();
          r.selectNodeContents(walk.currentNode);
          const pre = walk.currentNode.parentElement?.closest('pre');
          const end = pre ? pre.getBoundingClientRect().left + pre.clientLeft + pre.clientWidth : innerWidth;
          words.push(...[...r.getClientRects()].map((q) => new DOMRect(q.x, q.y, Math.max(0, Math.min(q.right, end) - q.x), q.height)));
        }
        const all = [...document.querySelectorAll('.lem-agent-copy')].map((e) => ({ e, r: e.getBoundingClientRect() }));
        return {
          over: all.filter(({ r }) => words.some((q) => q.width > 0 && q.left < r.right && q.right > r.left && q.top < r.bottom && q.bottom > r.top)).map(({ e }) => e.parentElement?.textContent),
          out: all.filter(({ r }) => r.left < 0 || r.right > innerWidth).length,
          faint: all.map(({ e }) => Number(getComputedStyle(e).opacity)).every((o) => o > 0.5 && o < 1),
        };
      });
      expect(over, 'Copy lies over words').toEqual([]);
      expect(out).toBe(0);
      expect(faint).toBe(true);
      await ofMessage(units(f).nth(1)).tap();
      await expect(ofMessage(units(f).nth(1))).toHaveAccessibleName('Copied');
      expect(await copies(f)).toEqual([['text/plain', line]]);
    });
  });
}
