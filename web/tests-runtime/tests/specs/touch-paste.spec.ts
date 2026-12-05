// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

// Paste on a touch screen (term.js, "Touch selection and paste"): a long
// press opens the bar, with Paste (and Copy, over text); Paste is an
// editable field that has the focus, so the system's own menu opens on it
// and its Paste arrives as a paste event, into the one paste sink. Run at an
// iPhone's and an iPad's size and scale, with touch (the frame does not
// sniff the browser), on Chromium and (by default) WebKit.
//
// What this cannot show: the system's menu itself. The harness's browsers
// draw no iOS callout or Android toolbar and raise no on-screen keyboard;
// a paste event at the field stands for the user's tap on the system's
// Paste. What it does show: the bar, its focus and inputmode (the keyboard
// as it was), where a paste there goes, what closes the bar, and that
// nothing reads the clipboard. lib/touch.ts says how touches are driven.

import { devices, expect, test, type Frame, type Page } from '@playwright/test';
import { RES, SECURE, hostLog, open, resourceFrame, signIn, type HostLine } from '../lib/rt.ts';
import { Finger, blankAfterPrompt, cellOf, grid } from '../lib/touch.ts';

const termA = (l: HostLine[], t0: number) => l.filter((x) => x.at >= t0 && x.terminal === RES.termA.id);
const typedSince = async (t0: number) => termA(await hostLog('stdin'), t0).map((l) => String(l.data)).join('');

interface Spied {
  reads: string[];
  copies: string[];
}

/**
 * From every frame's first script: any clipboard read a page could start
 * (navigator.clipboard.read and readText, execCommand('paste'), a
 * clipboard-read permission query), and what a copy writes.
 */
async function spy(page: Page): Promise<void> {
  await page.context().addInitScript(() => {
    const w = window as unknown as { __spied: { reads: string[]; copies: string[] } };
    w.__spied = { reads: [], copies: [] };
    const clip = navigator.clipboard as Clipboard | undefined;
    if (clip !== undefined) {
      for (const name of ['read', 'readText'] as const) {
        const orig = (clip[name] as (...a: unknown[]) => Promise<unknown>).bind(clip);
        (clip as unknown as Record<string, unknown>)[name] = (...a: unknown[]) => {
          w.__spied.reads.push(`navigator.clipboard.${name}`);
          return orig(...a);
        };
      }
      const write = clip.writeText.bind(clip);
      clip.writeText = (t: string) => {
        w.__spied.copies.push(t);
        return write(t);
      };
    }
    const exec = Document.prototype.execCommand;
    Document.prototype.execCommand = function (this: Document, cmd: string, ui?: boolean, value?: string) {
      if (String(cmd).toLowerCase() === 'paste') w.__spied.reads.push('execCommand(paste)');
      return exec.call(this, cmd, ui, value);
    };
    const perms = navigator.permissions as Permissions | undefined;
    if (perms !== undefined) {
      const query = perms.query.bind(perms);
      perms.query = (d: PermissionDescriptor) => {
        if (String(d?.name).includes('clipboard-read')) w.__spied.reads.push('permissions.query(clipboard-read)');
        return query(d);
      };
    }
    const set = DataTransfer.prototype.setData;
    DataTransfer.prototype.setData = function (this: DataTransfer, type: string, data: string) {
      w.__spied.copies.push(data);
      set.call(this, type, data);
    };
  });
}

const spied = (f: Frame) => f.evaluate(() => (window as unknown as { __spied: Spied }).__spied);

/** What the system's Paste does: a paste event, with the text, at the field. */
const systemPaste = (f: Frame, text: string) =>
  f.evaluate((t) => {
    const dt = new DataTransfer();
    dt.setData('text/plain', t);
    document.querySelector('.lem-paste')?.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, text);

/** termA open at the device's size, its grid focused by a tap. */
async function shell(page: Page, browserName: string): Promise<{ f: Frame; finger: Finger }> {
  await spy(page);
  await signIn(page);
  await open(page, RES.termA);
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.xterm-rows')).toContainText('$');
  await f.locator('.xterm').tap();
  return { f, finger: await Finger.on(page, f, browserName) };
}

async function run(page: Page, f: Frame, cmd: string, expectText: string): Promise<void> {
  await f.locator('.xterm').tap();
  await page.keyboard.type(`${cmd}\r`);
  await expect(f.locator('.xterm-rows')).toContainText(expectText);
}

/** The keyboard down, as after the system's Done: nothing in the frame has the focus. */
const keyboardDown = (f: Frame) => f.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());

const focusIs = (f: Frame) =>
  f.evaluate(() => {
    const a = document.activeElement;
    return a?.classList.contains('lem-paste') ? 'paste' : a?.classList.contains('xterm-helper-textarea') ? 'xterm' : 'none';
  });

/** Whether xterm draws a selection (its layer may hold empty boxes from earlier). */
const selectionDrawn = (f: Frame) =>
  f.evaluate(() =>
    [...document.querySelectorAll('.xterm-selection div')].some((d) => {
      const r = d.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    }),
  );

const bar = (f: Frame) => f.locator('.lem-selbar');
const pasteField = (f: Frame) => bar(f).getByRole('textbox', { name: 'Paste' });

for (const [name, device] of [
  ['iPhone', devices['iPhone 15']],
  ['iPad', devices['iPad Pro 11']],
] as const) {
  test.describe(`touch paste, ${name}`, () => {
    // Firefox has no isMobile, is no phone's browser here, and ignores
    // clipboardData on a synthetic paste event (README, Skips).
    test.skip(({ browserName }) => browserName === 'firefox', 'Chromium and WebKit only');
    test.use({
      viewport: device.viewport,
      deviceScaleFactor: device.deviceScaleFactor,
      hasTouch: true,
      isMobile: async ({ browserName }, use) => use(browserName !== 'firefox'),
    });

    test('a long press on a blank cell opens the bar with Paste alone, focused with no keyboard; the system\'s Paste there reaches the shell once, bracketed and cleaned, and the bar goes', async ({ page, browserName }) => {
      const { f, finger } = await shell(page, browserName);
      await run(page, f, 'alt', 'alt screen');   // bracketed paste on, as a line editor asks
      await keyboardDown(f);
      const at = await blankAfterPrompt(f);
      const t = Date.now();
      await finger.fire('start', [at]);
      await page.waitForTimeout(700);
      // Android's long-press contextmenu, the finger still down: the bar is the menu.
      const menuPrevented = await f.evaluate(({ x, y }) => {
        const e = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 2 });
        (document.elementFromPoint(x, y) ?? document.body).dispatchEvent(e);
        return e.defaultPrevented;
      }, at);
      await finger.fire('end', [at]);
      expect(menuPrevented, 'the browser\'s own menu opened over the bar').toBe(true);

      await expect(bar(f)).toBeVisible();
      await expect(bar(f).getByRole('button', { name: 'Copy' })).toBeHidden();
      await expect(pasteField(f)).toBeVisible();
      await expect(pasteField(f)).toBeFocused();
      // The keyboard was down: it stays down.
      await expect(pasteField(f)).toHaveAttribute('inputmode', 'none');
      expect(await selectionDrawn(f), 'a long press on a blank cell selected something').toBe(false);
      // A 44 pt target, over the finger.
      const r = await f.evaluate(() => {
        const b = document.querySelector('.lem-selbar')?.getBoundingClientRect();
        const p = document.querySelector('.lem-paste')?.getBoundingClientRect();
        return { barTop: b?.top ?? 0, barBottom: b?.bottom ?? 0, barLeft: b?.left ?? 0, barRight: b?.right ?? 0, w: p?.width ?? 0, h: p?.height ?? 0, vw: innerWidth };
      });
      expect(r.w).toBeGreaterThanOrEqual(44);
      expect(r.h).toBeGreaterThanOrEqual(44);
      // Above the finger, or below it on the top row: never under it.
      expect(r.barBottom <= at.y || r.barTop >= at.y, `the bar covers the finger: ${JSON.stringify({ ...r, at })}`).toBe(true);
      expect(r.barLeft).toBeGreaterThanOrEqual(0);
      expect(r.barRight).toBeLessThanOrEqual(r.vw);
      expect(JSON.stringify(await typedSince(t)), 'the long press typed something').toBe('""');

      await systemPaste(f, 'one\x1b[201~two');
      await expect(bar(f)).toBeHidden();
      const sent = '\x1b[200~one[201~two\x1b[201~';
      await expect.poll(() => typedSince(t)).toBe(sent);
      await page.waitForTimeout(500);
      expect(await typedSince(t), `${SECURE} the paste was not sent once, inside the bracket, with its ESC removed`).toBe(sent);
      expect(await f.evaluate(() => (document.querySelector('.lem-paste') as HTMLTextAreaElement).value), 'text stayed in the field').toBe('');
      expect(await focusIs(f), 'the keyboard came up after the paste').toBe('none');
    });

    test('over text the bar has Copy then Paste; with the keyboard up it stays up, and the focus goes back to xterm after the paste; Copy still copies', async ({ page, browserName }) => {
      const { f, finger } = await shell(page, browserName);
      await run(page, f, 'pick alpha-beta gamma', 'pick alpha-beta gamma');
      expect(await focusIs(f), 'the tap did not focus xterm').toBe('xterm');
      const t = Date.now();
      const word = await cellOf(f, 'alpha-beta', 3);
      await finger.press(word);
      await expect(bar(f)).toBeVisible();
      await expect(f.locator('.lem-handle').first()).toBeVisible();
      expect(await selectionDrawn(f), 'no selection drawn').toBe(true);
      // In this order: Copy, then Paste.
      const items = await f.evaluate(() =>
        [...(document.querySelector('.lem-selbar')?.children ?? [])]
          .filter((e) => (e as HTMLElement).offsetWidth > 0)
          .map((e) => e.getAttribute('aria-label') ?? e.textContent),
      );
      expect(items).toEqual(['Copy', 'Paste']);
      await expect(pasteField(f)).toBeFocused();
      // The keyboard was up: the field keeps it up.
      await expect(pasteField(f)).toHaveAttribute('inputmode', 'text');

      await systemPaste(f, 'hello');
      await expect(bar(f)).toBeHidden();
      await expect(f.locator('.lem-handle').first()).toBeHidden();
      await expect.poll(() => typedSince(t)).toBe('hello');
      expect(await focusIs(f), 'the focus did not go back to xterm').toBe('xterm');
      // (xterm redraws its selection layer on its next frame.)
      await expect.poll(() => selectionDrawn(f), { message: 'the selection stayed after the paste' }).toBe(false);

      // Copy, from the same bar, copies the word and nothing else.
      await f.evaluate(() => {
        (window as unknown as { __spied: Spied }).__spied.copies = [];   // the paste's own DataTransfer
      });
      await finger.press(await cellOf(f, 'alpha-beta', 3));
      await bar(f).getByRole('button', { name: 'Copy' }).click();
      await expect(f.locator('.lem-note')).toHaveText('Copied');
      await expect.poll(async () => (await spied(f)).copies).toEqual(['alpha-beta']);
      await expect(bar(f)).toBeHidden();
      expect(await focusIs(f)).toBe('xterm');
      await page.waitForTimeout(300);
      expect(await typedSince(t), 'selecting or copying typed into the shell').toBe('hello');
    });

    test('the bar goes on a tap elsewhere, a key (which goes to the shell), Escape and a drag (which still scrolls); Cmd+V and Ctrl+V are left to the browser', async ({ page, browserName }) => {
      const { f, finger } = await shell(page, browserName);
      await run(page, f, 'lines', 'line-200');
      await keyboardDown(f);
      const g = await grid(f);
      const ch = g.height / g.rows;
      let t = Date.now();

      // A tap elsewhere: closed, nothing typed, the keyboard still down.
      await finger.press(await blankAfterPrompt(f));
      await expect(pasteField(f)).toBeFocused();
      const elsewhere = await cellOf(f, 'line-190', 2);
      await finger.fire('start', [elsewhere]);
      await finger.fire('end', [elsewhere]);
      await expect(bar(f)).toBeHidden();
      expect(await focusIs(f), 'a tap that closes the bar raised the keyboard').toBe('none');

      // The paste keys (a hardware keyboard on an iPad): the browser's,
      // which pastes into the field (the paste event above).
      await finger.press(await blankAfterPrompt(f));
      await expect(pasteField(f)).toBeFocused();
      const keys = await f.evaluate(() => {
        const field = document.querySelector('.lem-paste') as HTMLTextAreaElement;
        return [{ metaKey: true }, { ctrlKey: true }].map((mods) => {
          const e = new KeyboardEvent('keydown', { key: 'v', code: 'KeyV', keyCode: 86, bubbles: true, cancelable: true, ...mods } as KeyboardEventInit);
          field.dispatchEvent(e);
          return e.defaultPrevented;
        });
      });
      expect(keys, 'a paste key was cancelled in the field').toEqual([false, false]);
      await expect(bar(f)).toBeVisible();

      // Escape closes, and sends nothing.
      await page.keyboard.press('Escape');
      await expect(bar(f)).toBeHidden();
      await page.waitForTimeout(300);
      expect(JSON.stringify(await typedSince(t)), 'the bar, a tap or Escape typed something').toBe('""');

      // A key closes it and goes to the shell, as from xterm.
      await finger.press(await blankAfterPrompt(f));
      await expect(pasteField(f)).toBeFocused();
      t = Date.now();
      await page.keyboard.type('x');
      await expect(bar(f)).toBeHidden();
      await expect.poll(() => typedSince(t)).toBe('x');
      expect(await focusIs(f), 'typing did not go on in xterm').toBe('xterm');
      await page.keyboard.press('Backspace');
      await expect.poll(() => typedSince(t)).toBe('x\x7f');
      await keyboardDown(f);

      // A drag closes it and scrolls, as ever.
      await finger.press(await blankAfterPrompt(f));
      await expect(bar(f)).toBeVisible();
      t = Date.now();
      const x = g.left + g.width / 2;
      await finger.drag({ x, y: g.top + 2.5 * ch }, { x, y: g.top + 2.5 * ch + 15.5 * ch }, { steps: 20 });
      await expect(bar(f)).toBeHidden();
      await expect(f.locator('.xterm-rows')).not.toContainText('line-200');
      expect(JSON.stringify(await typedSince(t)), 'the drag typed something').toBe('""');
    });

    test('[secure] the touch paste reads no clipboard: no read API, no execCommand paste, no clipboard-read permission', async ({ page, browserName }) => {
      const { f, finger } = await shell(page, browserName);
      const allow = await (await f.frameElement()).getAttribute('allow');
      expect(allow ?? '', `${SECURE} the terminal frame is allowed to read the clipboard`).not.toContain('clipboard-read');
      if (browserName === 'chromium') {
        const policy = await f.evaluate(() => (document as unknown as { featurePolicy?: { allowsFeature(f: string): boolean } }).featurePolicy?.allowsFeature('clipboard-read'));
        expect(policy, `${SECURE} the terminal frame's policy allows clipboard-read`).toBe(false);
      }
      const t = Date.now();
      await keyboardDown(f);
      await finger.press(await blankAfterPrompt(f));
      await expect(pasteField(f)).toBeFocused();
      await pasteField(f).tap();    // the tap that opens the system's menu
      await page.waitForTimeout(300);
      await systemPaste(f, 'from the system menu');
      await expect.poll(() => typedSince(t)).toBe('from the system menu');
      await page.waitForTimeout(300);
      expect((await spied(f)).reads, `${SECURE} the touch paste read the clipboard`).toEqual([]);
    });

    test('[secure] a paste at the bar\'s field while the history view is stale reaches nothing', async ({ page, browserName }) => {
      const { f, finger } = await shell(page, browserName);
      await run(page, f, 'alt', 'alt screen');
      const g = await grid(f);
      const ch = g.height / g.rows;
      const x = g.left + g.width / 2;
      // A drag at tmux's prompt opens the view; the program then draws on
      // the live screen: the view is stale. (No long press reaches the bar
      // now, the view being over the grid: the paste stands for one the
      // system's menu still had open, or a key's.)
      await page.keyboard.type('redraw\r');
      await expect(f.locator('.xterm-rows')).toContainText('pick alpha-beta gamma');
      const t = Date.now();
      await finger.drag({ x, y: g.top + 3 * ch }, { x, y: g.top + 9 * ch });
      await expect(f.locator('.lem-history')).toBeVisible();
      await expect(f.locator('.lem-live')).toHaveClass(/lem-new/, { timeout: 5000 });
      await systemPaste(f, 'pasted-while-stale');
      await expect(f.locator('.lem-history')).toBeHidden();
      await page.waitForTimeout(300);
      expect(JSON.stringify(await typedSince(t)), `${SECURE} a paste on a stale view reached the shell`).toBe('""');
    });

    test(`screens: the bar on an ${name}`, async ({ page, browserName }) => {
      test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');
      const { f, finger } = await shell(page, browserName);
      await run(page, f, 'pick alpha-beta gamma', 'pick alpha-beta gamma');
      await finger.press(await cellOf(f, 'alpha-beta', 3));
      await expect(bar(f)).toBeVisible();
      await page.screenshot({ path: `./results/screens/touch-paste-${name}-${browserName}-copy-paste.png` });
      await page.keyboard.press('Escape');
      await expect(bar(f)).toBeHidden();
      await keyboardDown(f);
      await finger.press(await blankAfterPrompt(f));
      await expect(bar(f)).toBeVisible();
      await page.screenshot({ path: `./results/screens/touch-paste-${name}-${browserName}-paste.png` });
    });
  });
}
