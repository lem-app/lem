// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The Agent view's message box, alone, with a stand-in for the session.

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { watchCsp } from '../lib/rt.ts';
import { ALL, CHOICES, BUSY, COMMANDS, IDLE, SESSION, mountBox } from '../lib/agent-box.ts';

const OK = { ok: true };
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

/** The contrast of an element's text with what it lies on, by WCAG's formula. */
const contrast = (page: Page, selector: string, pseudo?: string) =>
  page.evaluate(
    ([selector, pseudo]) => {
      const light = (css: string) => {
        const n = css.match(/[\d.]+/g)!.map(Number).slice(0, 3);
        const [r, g, b] = n.map((v) => (css.startsWith('color(') ? v : v / 255)).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
        return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
      };
      const e = document.querySelector(selector!)!;
      let under: Element | null = e;
      const ground = (x: Element) => getComputedStyle(x).backgroundColor;
      while (under !== null && /^(transparent|rgba\(.*, 0\))$/.test(ground(under))) under = under.parentElement;
      const [a, b] = [light(getComputedStyle(e, pseudo).color), light(ground(under!))].sort((x, y) => y - x);
      return (a! + 0.05) / (b! + 0.05);
    },
    [selector, pseudo],
  );

async function onPhone(browser: import('@playwright/test').Browser, run: (page: Page) => Promise<void>, height = 568) {
  const c = await browser.newContext({ viewport: { width: 320, height }, isMobile: true, hasTouch: true, ignoreHTTPSErrors: true });
  try {
    await run(await c.newPage());
  } finally {
    await c.close();
  }
}

test('Enter sends once however often it is pressed, Shift+Enter is a new line, and the page around hears nothing', async ({ page, context }) => {
  const violations = await watchCsp(context);
  const b = await mountBox(page);
  await b.field.click();
  await page.keyboard.type('one');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('two');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  expect(await b.acts()).toEqual([{ do: 'queue', text: 'one\ntwo' }]);
  await expect(b.field).toHaveValue('');
  await b.answer(OK);
  // Held down.
  await page.keyboard.type('three');
  await page.keyboard.down('Enter');
  await page.keyboard.type('four');
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  expect((await b.acts()).map((a) => a.text)).toEqual(['one\ntwo', 'three']);
  await expect(b.field).toHaveValue('four');
  expect(await b.outside()).toEqual([]);
  // Firefox asks for the test page's icon, which the policy refuses.
  expect(violations.filter((v) => !v.blocked.endsWith('/favicon.ico'))).toEqual([]);
});

test('an Enter that ends a composition never sends', async ({ page, browserName }) => {
  const b = await mountBox(page);
  await b.field.click();
  // As Chromium and Firefox report it, then as Safari does: the composition over, the key code left.
  await b.field.evaluate((f: HTMLTextAreaElement) => {
    const key = (o: object) => f.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...o }));
    f.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    f.value = '日本';
    key({ isComposing: true, keyCode: 229 });
    key({ keyCode: 13 });
    f.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '日本' }));
    key({ keyCode: 229 });
  });
  expect(await b.acts()).toEqual([]);
  await expect(b.field).toHaveValue('日本');
  if (browserName === 'chromium') {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.imeSetComposition', { text: 'ご', selectionStart: 1, selectionEnd: 1 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 229 });
    await cdp.send('Input.insertText', { text: '語' });
    expect(await b.acts()).toEqual([]);
    await expect(b.field).toHaveValue('日本語');
  }
  await page.keyboard.press('Enter');
  expect((await b.acts()).length).toBe(1);
});

test('sent in mid-word, the word the keyboard writes once more is taken out again', async ({ page }) => {
  const b = await mountBox(page, { auto: OK });
  await b.field.click();
  const compose = (end: string) =>
    b.field.evaluate((f: HTMLTextAreaElement, end) => {
      f.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      f.value = 'say hello';
      f.dispatchEvent(new Event('input', { bubbles: true }));
      f.closest('.lem-box')!.querySelector<HTMLButtonElement>('.lem-box-send')!.click();
      f.value = end;
      f.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: end }));
    }, end);
  await compose('hello');
  await expect(b.field).toHaveValue('');
  await compose('new');
  await expect(b.field).toHaveValue('new');
  expect((await b.acts()).map((a) => a.text)).toEqual(['say hello', 'say hello']);
});

test('a refused message comes back; with another begun it waits beside it', async ({ page }) => {
  const b = await mountBox(page);
  await b.field.click();
  await page.keyboard.type('first');
  await page.keyboard.press('Enter');
  await b.answer({ ok: false, code: 'busy' });
  await expect(b.field).toHaveValue('first');
  await expect(page.locator('.lem-box-note', { hasText: 'Not sent: the session is busy' })).toBeVisible();
  await page.keyboard.press('Enter');
  await page.keyboard.type('second');
  await b.answer({ ok: false, code: 'failed' });
  await expect(b.field).toHaveValue('second');
  await button(page, 'Edit').click();
  await expect(b.field).toHaveValue('first\n\nsecond');
  expect((await b.acts()).length).toBe(2);
});

test('a message with nothing to read in it is as an empty one', async ({ page }) => {
  const b = await mountBox(page);
  await b.field.fill(' \u0001 ');
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toHaveAttribute('aria-disabled', 'true');
  await b.field.press('Enter');
  await b.field.fill('read this');
  await b.field.press('Enter');
  await expect.poll(async () => (await b.acts()).map((a) => a.text)).toEqual(['read this']);
});

test('a first message that the terminal does not take says why', async ({ page }) => {
  const b = await mountBox(page, { can: ['send'], session: { ...SESSION, id: 'home' } });
  await b.field.click();
  await page.keyboard.type('first');
  for (const [code, says] of [['unsupported', 'Not sent: send the first message in the terminal'], ['invalid', 'Not sent: there is unsent text in the terminal']]) {
    await page.keyboard.press('Enter');
    await b.answer({ ok: false, code });
    await expect(page.locator('.lem-box-note', { hasText: says })).toBeVisible();
    await expect(b.field).toHaveValue('first');
  }
});

test('an unknown outcome is said and never sent again but by a press', async ({ page }) => {
  const b = await mountBox(page);
  await b.field.click();
  for (const lost of [{ ok: false, code: 'unknown' }, 'break', { ok: 'yes' }] as const) {
    await page.keyboard.type('deploy');
    await page.keyboard.press('Enter');
    await b.answer(lost);
    await expect(page.locator('.lem-box-state', { hasText: 'May not have been sent' })).toBeVisible();
    await expect(b.field).toHaveValue('');
    // What a reconnect brings.
    await b.update({ can: [], session: null });
    await b.update({ can: ALL, state: IDLE, session: SESSION });
    await page.keyboard.press('Enter');
    const before = (await b.acts()).length;
    await button(page, 'Send again').evaluate((e: HTMLElement) => {
      e.click();
      e.click();
    });
    expect((await b.acts()).length).toBe(before + 1);
    await b.answer(OK);
    await expect(page.locator('.lem-box-state', { hasText: 'May not have been sent' })).toHaveCount(0);
    await expect(b.field).toBeFocused();
  }
});

test('a message not answered as the user goes to another session is said to be unsure in its own, and never in the other', async ({ page }) => {
  const b = await mountBox(page);
  await b.field.fill('did this get there');
  await b.field.press('Enter');
  expect(await b.leave()).toBe('');
  await b.answer({ ok: false, code: 'invalid' });
  await expect(b.field).toHaveValue('');
  await expect(page.locator('.lem-box-row')).toHaveCount(0);
  for (let i = 0; i < 2; i++) {
    await b.comeBack();
    await expect(page.locator('.lem-box-row')).toContainText(['did this get thereMay not have been sent']);
    await expect(b.field).toHaveValue('');
    expect(await b.leave()).toBe('');
  }
  await b.comeBack();
  await page.getByRole('button', { name: 'Edit' }).click();
  await expect(b.field).toHaveValue('did this get there');
  expect(await b.acts()).toHaveLength(1);
});

test('a draft outlives a layout switch and a reconnect, and the field stays under the keys', async ({ page }) => {
  const b = await mountBox(page);
  await b.field.click();
  await page.keyboard.type('half a tho');
  await b.update({ can: [], session: null, state: null });
  await page.keyboard.type('ught');
  await expect(b.field).toHaveValue('half a thought');
  await expect(button(page, 'Send')).toHaveCount(0);
  await page.keyboard.press('Enter');
  await page.evaluate(() => document.body.prepend(document.querySelector('.lem-box')!));
  await b.update({ can: ALL, state: IDLE, session: SESSION });
  await expect(b.field).toHaveValue('half a thought');
  expect(await b.acts()).toEqual([]);
  await button(page, 'Send').click();
  expect(await b.acts()).toEqual([{ do: 'queue', text: 'half a thought' }]);
});

test('a message the session can take no more comes back whole, at its full height', async ({ page }) => {
  for (const can of [[], ['interrupt'], ['set']]) {
    const b = await mountBox(page);
    await b.field.fill('keep\nme');
    const full = await b.field.evaluate((f) => f.clientHeight);
    await b.field.press('Enter');
    await b.field.blur();
    await b.update({ can, session: null });
    await b.answer({ ok: false, code: 'gone' });
    await expect(b.field).toHaveValue('keep\nme');
    await expect(b.field).toBeVisible();
    expect(await b.field.evaluate((f) => f.clientHeight)).toBe(full);
  }
});

test('no control comes to lie where another was when what the session takes changes', async ({ page }) => {
  const b = await mountBox(page, { state: BUSY });
  await b.field.fill('one');
  await b.field.press('Enter');
  await b.answer('break');
  await b.field.fill('two');
  const places = async () => {
    const out: Record<string, number> = {};
    for (const n of ['Stop', 'Queue', 'Send again', 'Edit', 'Dismiss']) {
      const at = button(page, n);
      if ((await at.count()) > 0) out[n] = (await at.boundingBox())!.x;
    }
    return out;
  };
  const before = await places();
  expect(Object.keys(before)).toHaveLength(5);
  await b.update({ can: ['interrupt'] });
  const { Queue: _q, 'Send again': _s, ...rest } = before;
  expect(await places()).toEqual(rest);
  await b.update({ can: ALL });
  expect(await places()).toEqual(before);
});

// Chromium alone lets a test compose as a keyboard does.
test('sent or completed in mid-composition, the next words and keys work as before', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'only Chromium has a protocol call that composes');
  const b = await mountBox(page, { auto: OK });
  const cdp = await page.context().newCDPSession(page);
  const compose = (text: string) => cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
  await b.field.click();
  await page.keyboard.type('say ');
  await compose('hello');
  await button(page, 'Send').click();
  await expect(b.field).toHaveValue('');
  await compose('hello');
  await cdp.send('Input.insertText', { text: 'hello' });
  await expect(b.field).toHaveValue('hello');
  await page.keyboard.press('Enter');
  await compose('ok');
  await button(page, 'Send').click();
  await page.keyboard.type('plain');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/');
  await compose('comp');
  await b.list.getByRole('option', { name: '/compact' }).click();
  await expect(b.field).toHaveValue('/compact ');
  await page.keyboard.press('Enter');
  await expect(b.field).toHaveValue('');
  expect((await b.acts()).map((a) => a.text ?? a.name)).toEqual(['say hello', 'hello', 'ok', 'plain', 'compact']);
});

test('a long paste goes whole, one past the limit stays in the field', async ({ page }) => {
  const b = await mountBox(page, { auto: OK });
  // The browser's own paste: WebKit's insertText command takes a minute over this many lines, in any
  // textarea.
  const paste = async (n: number) => {
    await page.evaluate((n) => {
      const from = document.createElement('textarea');
      from.value = 'x'.repeat(99).concat('\n').repeat(n / 100);
      document.body.append(from);
      from.select();
    }, n);
    await page.keyboard.press('ControlOrMeta+c');
    await page.evaluate(() => document.activeElement!.remove());
    await b.field.selectText();
    await page.keyboard.press('ControlOrMeta+v');
    await expect.poll(async () => (await b.field.inputValue()).length).toBe(n);
  };
  await paste(200_000);
  const { height, frame } = await b.field.evaluate((f) => ({ height: f.clientHeight, frame: innerHeight }));
  expect(height).toBeLessThanOrEqual(Math.min(240, frame * 0.4) + 1);
  await page.keyboard.press('Enter');
  expect((await b.acts())[0]!.text!.length).toBe(199_999);
  await paste(300_000);
  await page.keyboard.press('Enter');
  await expect(page.locator('.lem-box-note', { hasText: 'Too long to send' })).toBeVisible();
  expect((await b.acts()).length).toBe(1);
  expect((await b.field.inputValue()).length).toBe(300_000);
});

test('the field grows with its lines and leaves a conversation read at its end where it was', async ({ page }) => {
  const b = await mountBox(page, { auto: OK });
  const atEnd = () => page.locator('#talk').evaluate((t) => Math.round(t.scrollHeight - t.clientHeight - t.scrollTop));
  const height = () => b.field.evaluate((f) => f.clientHeight);
  await b.field.click();
  const one = await height();
  await b.field.fill('a\nb\nc\nd');
  const four = await height();
  expect(four).toBeGreaterThan(one + 50);
  await page.locator('#talk').evaluate((t) => t.scrollTo(0, t.scrollHeight));
  await page.keyboard.type('e');
  expect(await atEnd()).toBe(0);
  await page.keyboard.press('Enter');
  expect(await height()).toBe(one);
});

test('the command list: keys, filter, undo, a press, and Esc that closes it before it interrupts', async ({ page }) => {
  const b = await mountBox(page, { state: BUSY, auto: OK });
  await b.field.click();
  await page.keyboard.type('/');
  await expect(b.list.getByRole('option')).toHaveCount(4);
  await page.keyboard.type('co');
  await expect(b.list.getByRole('option')).toHaveCount(2);
  await page.keyboard.press('ArrowDown');
  await expect(b.list.getByRole('option', { name: '/context' })).toHaveAttribute('aria-selected', 'true');
  expect(await b.field.getAttribute('aria-activedescendant')).toBe(await b.list.getByRole('option', { name: '/context' }).getAttribute('id'));
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(b.field).toHaveValue('/compact ');
  await expect(b.list).toHaveCount(0);
  expect(await b.acts()).toEqual([]);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(b.field).toHaveValue('/co');
  await page.keyboard.press('Escape');
  await expect(b.list).toHaveCount(0);
  expect(await b.acts()).toEqual([]);
  await page.keyboard.type('n');
  await expect(b.list).toHaveCount(0);
  await page.keyboard.press('Escape');
  expect(await b.acts()).toEqual([{ do: 'interrupt' }]);
  await expect(b.field).toHaveValue('/con');
  await b.field.fill('');
  await page.keyboard.type('/rev');
  await b.list.getByRole('option').click();
  await expect(b.field).toBeFocused();
  await page.keyboard.type('the last commit');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/clear');
  await page.keyboard.press('Enter');
  expect((await b.acts()).slice(1)).toEqual([{ do: 'command', name: 'review', args: 'the last commit' }, { do: 'command', name: 'clear' }]);
});

test('the chosen command stays chosen when the session sends its commands again', async ({ page }) => {
  const b = await mountBox(page, { auto: OK });
  await b.field.click();
  await page.keyboard.type('/');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  const context = b.list.getByRole('option', { name: '/context' });
  await b.update({ commands: COMMANDS });
  await expect(context).toHaveAttribute('aria-selected', 'true');
  await b.update({ commands: [{ name: 'agents', description: '' }, ...COMMANDS] });
  await expect(context).toHaveAttribute('aria-selected', 'true');
  // Gone: none is chosen, so Enter and Tab pick none, whatever lies there now; back, it is again.
  await b.update({ commands: COMMANDS.filter((c) => c.name !== 'context') });
  await expect(b.list.getByRole('option')).toHaveCount(3);
  await expect(b.list.locator('[aria-selected="true"]')).toHaveCount(0);
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await expect(b.field).toHaveValue('/');
  await b.update({ commands: [] });
  await b.update({ commands: COMMANDS });
  await expect(context).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Enter');
  await expect(b.field).toHaveValue('/context ');
  expect(await b.acts()).toEqual([]);
  await b.field.fill('');
  await page.keyboard.type('/');
  await b.update({ commands: COMMANDS.slice(1) });
  await page.keyboard.press('ArrowUp');
  await expect(b.list.getByRole('option').last()).toHaveAttribute('aria-selected', 'true');
});

test('a list scrolled by hand stays where it is while the session reports its state', async ({ page }) => {
  const commands = Array.from({ length: 60 }, (_, i) => ({ name: `command-${i}`, description: '' }));
  const b = await mountBox(page, { state: BUSY, commands });
  await b.field.click();
  await page.keyboard.type('/');
  await b.list.evaluate((l) => l.scrollTo(0, 900));
  await b.update({ state: { ...BUSY, context: { used: 90000, max: 200000 } } });
  await b.update({ commands });
  expect(await b.list.evaluate((l) => l.scrollTop)).toBe(900);
  await page.keyboard.press('ArrowDown');
  await expect(b.list.getByRole('option', { name: '/command-1', exact: true })).toBeInViewport({ ratio: 1 });
});

test('what carries meaning is as readable as the terminal itself in each theme', async ({ page }) => {
  const THEMES = [
    ['Catppuccin Latte', '#4c4f69', '#eff1f5'],
    ['One Dark', '#abb2bf', '#21252b'],
    ['Solarized Dark', '#839496', '#002b36'],
    ['Solarized Light', '#657b83', '#fdf6e3'],
  ] as const;
  for (const [name, fg, bg] of THEMES) {
    const b = await mountBox(page, { look: [fg, bg], state: { ...BUSY, queue: [{ id: 'q', text: 'next' }] } });
    await b.field.click();
    const placeholder = await contrast(page, '.lem-box-field', '::placeholder');
    await page.keyboard.type('/');
    const own = await contrast(page, '.lem-box-field');
    for (const what of ['.lem-box-state', '.lem-box-text', '.lem-box-pick .lem-box-full', '.lem-box-context', '.lem-box-item:last-child span:last-child'])
      expect(await contrast(page, what), `${what} in ${name}`).toBeGreaterThanOrEqual(Math.min(4.5, own));
    // The Solarized pair is under 4.5 by its own colours.
    if (!name.startsWith('Solarized')) expect(placeholder, `the placeholder in ${name}`).toBeGreaterThanOrEqual(4.5);
  }
});

test('the list keeps to the room above the box, and with none there is no list to choose from', async ({ page }) => {
  await page.setViewportSize({ width: 568, height: 190 });
  const b = await mountBox(page);
  await b.field.click();
  await page.keyboard.type('/');
  expect((await b.list.boundingBox())!.y).toBeGreaterThanOrEqual(0);
  await expect(b.list.getByRole('option').first()).toBeInViewport({ ratio: 1 });
  await page.setViewportSize({ width: 568, height: 110 });
  await expect(b.list).toHaveCount(0);
  await page.setViewportSize({ width: 568, height: 400 });
  await expect(b.list.getByRole('option')).toHaveCount(4);
});

test('names and descriptions of the session are text', async ({ page }) => {
  const evil = '<img src=x onerror=alert(1)>';
  const b = await mountBox(page, {
    commands: [{ name: '<b>x</b>'.replace('/', ''), description: evil }],
    state: { ...BUSY, model: evil, mode: evil, queue: [{ id: 'q', text: evil }] },
  });
  await b.field.click();
  await page.keyboard.type('/');
  await expect(b.list.getByRole('option')).toContainText(evil);
  await expect(page.getByRole('listitem')).toContainText(evil);
  expect(await page.locator('.lem-box :is(img, b)').count()).toBe(0);
});

test('only what the session takes is shown', async ({ page }) => {
  const b = await mountBox(page, { can: [] });
  const root = page.locator('.lem-box');
  await expect(root).toBeHidden();
  await b.update({ can: ['send'], state: BUSY });
  await expect(b.field).toBeVisible();
  await expect(button(page, 'Send')).toBeVisible();
  await expect(button(page, 'Stop')).toHaveCount(0);
  await expect(page.getByRole('combobox')).toHaveCount(0);
  await expect(root).toContainText('Opus 5.5');
  await b.field.click();
  await page.keyboard.type('/');
  await expect(b.list).toHaveCount(0);
  await b.update({ can: ALL, choices: null });
  // Nothing is offered that the session did not name.
  await expect(page.getByRole('combobox')).toHaveCount(0);
  await expect(root).toContainText('Ask before edits');
  await b.update({ choices: CHOICES });
  await expect(button(page, 'Queue')).toBeVisible();
  await expect(button(page, 'Stop')).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Model' })).toHaveCount(1);
  await b.update({ state: { ...BUSY, queue: [{ id: 'q1', text: 'then the docs' }] } });
  await expect(page.getByRole('listitem')).toHaveText('Queuedthen the docs');
});

// Choices and context arrive before the session takes a set: model, mode and context are then
// facts, not controls, and stay one row on a phone.
const READ_ONLY = { can: ['send', 'queue', 'interrupt'], choices: CHOICES, state: { ...IDLE, mode: 'auto', context: { used: 76000, max: 200000 } } };

test('with nothing to set, model, mode and context are statuses', async ({ page }) => {
  const { state } = READ_ONLY;
  const b = await mountBox(page, READ_ONLY);
  const bar = page.locator('.lem-box-bar');
  await expect(bar).toContainText('Opus 5.5');
  await expect(bar).toContainText('Auto');
  await expect(bar).toContainText('38%context');
  await expect(page.getByRole('combobox')).toHaveCount(0);
  await expect(bar.locator('.lem-box-pick')).toHaveCount(2);
  for (const pick of await bar.locator('.lem-box-pick').all()) await expect(pick).toBeHidden();
  for (const fact of await bar.locator('.lem-box-fact').all()) {
    expect(await fact.evaluate((e) => [getComputedStyle(e).cursor, e.closest('button, a, select, [role="button"]'), e.querySelector('svg')])).toEqual(['auto', null, null]);
  }
  await b.update({ state: { ...state, mode: 'plan', model: 'claude-sonnet-5-5' } });
  await expect(bar).toContainText('Sonnet 5.5');
  await expect(bar).toContainText('Plan');
});

test('with nothing to set, the bar is one row on a phone', async ({ browser, browserName }) => {
  test.skip(browserName === 'firefox', 'Firefox is no phone here: it has no isMobile');
  await onPhone(browser, async (phone) => {
    await mountBox(phone, READ_ONLY);
    const rows = await phone.locator('.lem-box-bar > :not([hidden])').evaluateAll((all) => new Set(all.map((e) => { const r = e.getBoundingClientRect(); return Math.round(r.top + r.height / 2); })).size);
    expect(rows).toBe(1);
    await expect(phone.locator('.lem-box-bar')).toContainText('38%');
  });
});

// As Claude Code 2.1.353 gives them: models by their names alone, and no mode it lets be set.
const STEER = {
  can: ALL,
  choices: { models: ['default', 'sonnet', 'opus', 'haiku', 'fable', 'best', 'sonnet[1m]', 'opus[1m]', 'fable[1m]', 'opusplan'].map((name) => ({ name, label: name })), modes: [] },
  state: { ...IDLE, mode: 'default' },
};

test('the model is chosen in the bar, the mode stays a status, one row on a phone', async ({ browser, browserName }) => {
  test.skip(browserName === 'firefox', 'Firefox is no phone here: it has no isMobile');
  const c = await browser.newContext({ viewport: { width: 390, height: 700 }, isMobile: true, hasTouch: true, ignoreHTTPSErrors: true });
  try {
    const page = await c.newPage();
    const b = await mountBox(page, STEER);
    const bar = page.locator('.lem-box-bar');
    const model = page.getByRole('combobox', { name: 'Model' });
    await expect(model).toBeAttached();
    await expect(page.getByRole('combobox', { name: 'Mode', exact: true })).toHaveCount(0);
    await expect(bar.locator('.lem-box-fact:not([hidden])', { hasText: 'Ask' })).toBeVisible();
    const rows = await page.locator('.lem-box-bar > :not([hidden])').evaluateAll((all) => new Set(all.map((e) => { const r = e.getBoundingClientRect(); return Math.round(r.top + r.height / 2); })).size);
    expect(rows).toBe(1);
    await model.selectOption('sonnet[1m]');
    expect(await b.acts()).toEqual([{ do: 'set', model: 'sonnet[1m]' }]);
  } finally {
    await c.close();
  }
});

test('OpenCode’s Build and Plan are chosen in the bar, and are a status where they cannot be set', async ({ page }) => {
  const state = { ...IDLE, mode: 'Build' };
  const choices = { models: [], modes: ['Build', 'Plan'].map((name) => ({ name, label: name })) };
  const b = await mountBox(page, { session: { agent: 'opencode' }, state, choices });
  const mode = page.getByRole('combobox', { name: 'Mode', exact: true });
  await expect(mode.getByRole('option')).toHaveText(['Build', 'Plan']);
  await mode.selectOption('Plan');
  expect(await b.acts()).toEqual([{ do: 'set', mode: 'Plan' }]);
  await b.answer(OK);
  await b.update({ state: { ...state, mode: 'Plan' } });
  await expect(mode).toHaveValue('Plan');
  // Changed in the terminal.
  await b.update({ state });
  await expect(mode).toHaveValue('Build');
  // An engine or a plugin from before.
  await b.update({ choices: { models: [], modes: [] } });
  await expect(mode).toHaveCount(0);
  await expect(page.locator('.lem-box-fact:not([hidden])', { hasText: 'Build' })).toBeVisible();
});

test('model and mode: what is chosen is asked for, and what was refused goes back', async ({ page }) => {
  const b = await mountBox(page);
  const model = page.getByRole('combobox', { name: 'Model' });
  const mode = page.getByRole('combobox', { name: 'Mode', exact: true });
  await model.selectOption('sonnet');
  await mode.selectOption('plan');
  expect(await b.acts()).toEqual([{ do: 'set', model: 'sonnet' }, { do: 'set', mode: 'plan' }]);
  await b.answer({ ok: false, code: 'failed' });
  await expect(model).toHaveValue('opus');
  await expect(page.locator('.lem-box-note', { hasText: 'Model not changed' })).toBeVisible();
  await b.answer(OK);
  await b.update({ state: { ...IDLE, mode: 'plan' } });
  await expect(mode).toHaveValue('plan');
  expect(await b.outside()).toEqual([]);
});

test('Stop asks once while it waits, and Esc leaves an open question alone', async ({ page }) => {
  const b = await mountBox(page, { state: { ...BUSY, status: 'waiting', waiting_for: 'permission' } });
  await b.field.click();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Escape');
  expect(await b.acts()).toEqual([]);
  await button(page, 'Stop').click();
  await button(page, 'Stop').click();
  expect(await b.acts()).toEqual([{ do: 'interrupt' }]);
  await b.answer({ ok: false, code: 'unknown' });
  await expect(page.locator('.lem-box-note')).toHaveText('May not have stopped');
  await expect(page.getByRole('status')).toHaveText('May not have stopped');
  await expect(b.field).toBeFocused();
});

// Planted: a press on its way to Send as the box folds, and one to Stop as it opens again. The page's
// clock is moved by hand: how fast the machine is says nothing here.
test('Send and Stop do not take each other’s press as the box folds and opens', async ({ page }) => {
  await page.clock.install();
  const b = await mountBox(page, { state: BUSY, auto: { ok: true } });
  await b.field.fill('a draft');
  await page.clock.pauseAt(Date.now() + 60_000);
  await b.update({ asked: true });
  await expect(button(page, 'Queue')).toBeHidden();
  await button(page, 'Stop').click();
  expect(await b.acts()).toEqual([]);
  await page.clock.runFor(500);
  await b.update({ asked: false });
  await button(page, 'Queue').click();
  expect(await b.acts()).toEqual([]);
  await expect(b.field).toHaveValue('a draft');
  await page.clock.runFor(500);
  await button(page, 'Queue').click();
  expect(await b.acts()).toEqual([{ do: 'queue', text: 'a draft' }]);
  await b.update({ asked: true });
  await page.clock.runFor(500);
  await button(page, 'Stop').click();
  expect(await b.acts()).toEqual([{ do: 'queue', text: 'a draft' }, { do: 'interrupt' }]);
});

test('Stop, reached with the keys and gone when the turn ends, leaves the keys to the field', async ({ page }) => {
  const b = await mountBox(page, { state: BUSY });
  await button(page, 'Stop').focus();
  await b.update({ state: IDLE });
  await expect(b.field).toBeFocused();
});

test('a phone: Enter is a new line, the button sends, and all is in reach at 320 px over a keyboard', async ({ browser, browserName }) => {
  test.skip(browserName === 'firefox', 'Firefox is no phone here: it has no isMobile');
  await onPhone(
    browser,
    async (page) => {
      const b = await mountBox(page, { state: BUSY });
      await b.field.tap();
      await page.keyboard.type('a');
      await page.keyboard.press('Enter');
      await page.keyboard.type('b');
      expect(await b.acts()).toEqual([]);
      for (const c of [button(page, 'Queue'), button(page, 'Stop'), page.getByRole('combobox', { name: 'Model' }), page.getByRole('combobox', { name: 'Mode', exact: true })]) {
        const r = (await c.boundingBox())!;
        expect(Math.min(r.width, r.height)).toBeGreaterThanOrEqual(44);
        expect(r.x).toBeGreaterThanOrEqual(0);
        expect(r.x + r.width).toBeLessThanOrEqual(320);
        expect(r.y + r.height).toBeLessThanOrEqual(300);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
      await button(page, 'Queue').tap();
      expect(await b.acts()).toEqual([{ do: 'queue', text: 'a\nb' }]);
      await expect(b.field).toBeFocused();
      await b.update({ state: { ...BUSY, queue: [{ id: 'q1', text: 'one' }, { id: 'q2', text: 'two' }] } });
      await b.answer('break');
      for (const name of ['Send again', 'Edit', 'Dismiss']) await expect(button(page, name)).toBeInViewport({ ratio: 1 });
      await button(page, 'Dismiss').tap();
      await page.keyboard.type('/');
      const l = (await b.list.boundingBox())!;
      expect(l.y).toBeGreaterThanOrEqual(0);
      await b.list.getByRole('option', { name: '/compact' }).tap();
      await expect(b.field).toHaveValue('/compact ');
      await expect(b.field).toBeFocused();
    },
    300,
  );
});
