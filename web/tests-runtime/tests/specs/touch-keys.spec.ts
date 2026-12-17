// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// For touch only the pointerup is a user activation, and iOS Safari moves no keys into a
// cross-origin frame without one, so the cover must give at the lift. Neither harness browser
// enforces that rule, so the order is what is asserted.
// An app's connection frame must pass the keys on within the give's own act: the `focus`
// message is handled after it, too late for iOS.

import type { CDPSession, Frame, Locator, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, contentFrame, open, resourceFrame, signIn, workspace } from '../lib/rt.ts';

const DEVICES = [
  ['phone', { width: 390, height: 664 }],
  ['tablet', { width: 820, height: 1106 }],
] as const;

/** 'xterm', 'body' or a tag name, then whether the document has the focus. */
const keysIn = (f: Frame) =>
  f.evaluate(() => {
    const a = document.activeElement;
    const where = a?.classList.contains('xterm-helper-textarea') ? 'xterm' : a === document.body || a === null ? 'body' : a.tagName;
    return `${where}:${document.hasFocus()}`;
  });

const sessions = new WeakMap<Page, CDPSession>();

/** Trusted CDP touch input on Chromium. WebKit's Playwright has only whole taps, so there the
 * phases are untrusted script pointer events: they show the order, never an activation. */
async function touch(page: Page, browserName: string, phase: 'start' | 'move' | 'end', x: number, y: number): Promise<void> {
  if (browserName === 'chromium') {
    // One session for the whole touch: its phases belong together.
    let cdp = sessions.get(page);
    if (cdp === undefined) {
      cdp = await page.context().newCDPSession(page);
      sessions.set(page, cdp);
    }
    const type = phase === 'start' ? 'touchStart' : phase === 'move' ? 'touchMove' : 'touchEnd';
    await cdp.send('Input.dispatchTouchEvent', { type, touchPoints: phase === 'end' ? [] : [{ x, y, id: 1 }] });
    return;
  }
  await page.evaluate(({ phase, x, y }) => {
    const w = window as unknown as { __touchAt?: Element | null };
    if (phase === 'start') w.__touchAt = document.elementFromPoint(x, y);
    const el = w.__touchAt;
    if (el === null || el === undefined) return;
    const type = phase === 'start' ? 'pointerdown' : phase === 'move' ? 'pointermove' : 'pointerup';
    el.dispatchEvent(
      new PointerEvent(type, { bubbles: true, cancelable: true, button: phase === 'move' ? -1 : 0, pointerId: 41, pointerType: 'touch', isPrimary: true, clientX: x, clientY: y }),
    );
  }, { phase, x, y });
}

/** The pointer events the page saw, the focus and the keys' marks, for a failure to say. */
async function watchPresses(page: Page): Promise<() => Promise<string>> {
  await page.evaluate(() => {
    const w = window as unknown as { __rtPresses: string[] };
    w.__rtPresses = [];
    const t0 = performance.now();
    const who = (el: EventTarget | null) => (el instanceof Element ? (el.closest('[data-testid]')?.getAttribute('data-testid') ?? el.tagName.toLowerCase()) : String(el));
    const say = (m: string) => w.__rtPresses.push(`${Math.round(performance.now() - t0)} ms ${m}`);
    for (const type of ['pointerdown', 'pointerup', 'pointercancel', 'lostpointercapture', 'mousedown', 'click'])
      addEventListener(
        type,
        (e) => {
          const p = e as PointerEvent;
          say(`${type} trusted ${e.isTrusted} ${p.pointerType ?? ''} id ${p.pointerId ?? ''} primary ${p.isPrimary ?? ''} at ${p.clientX},${p.clientY} on ${who(e.target)}, the focus on ${who(document.activeElement)}`);
        },
        true,
      );
    addEventListener('blur', (e) => e.target === window && say(`window blur, the focus on ${who(document.activeElement)}`));
    new MutationObserver((ms) => {
      for (const m of ms) say(`${who(m.target)} data-keys=${(m.target as Element).getAttribute('data-keys')}`);
    }).observe(document.body, { attributes: true, subtree: true, attributeFilter: ['data-keys'] });
    new MutationObserver((ms) => {
      for (const m of ms) {
        for (const n of m.addedNodes) if (n instanceof Element && n.getAttribute('data-testid')?.startsWith('cover-')) say(`${n.getAttribute('data-testid')} added`);
        for (const n of m.removedNodes) if (n instanceof Element && n.getAttribute('data-testid')?.startsWith('cover-')) say(`${n.getAttribute('data-testid')} removed`);
      }
    }).observe(document.body, { childList: true, subtree: true });
  });
  return () =>
    page.evaluate(() =>
      [
        ...(window as unknown as { __rtPresses: string[] }).__rtPresses,
        `now: the focus on ${document.activeElement?.tagName.toLowerCase() ?? 'none'}, document.hasFocus ${document.hasFocus()}, covers ${[...document.querySelectorAll('[data-testid^="cover-"]')].map((c) => c.getAttribute('data-testid')).join(' ')}`,
      ].join('\n'),
    );
}

async function centre(l: Locator): Promise<{ x: number; y: number }> {
  const b = await l.boundingBox();
  if (b === null) throw new Error('no box');
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
}

const PRESSES = () => {
  const w = window as unknown as { __presses: number };
  w.__presses = 0;
  addEventListener('pointerdown', () => (w.__presses += 1), true);
};
/** Records whether this window took the keys before its parent handled the `focus` message,
 * that is, within the give's own act. */
const IN_GIVE = () => {
  const w = window as unknown as { __focusMsg: boolean; __parentInGive: string };
  w.__focusMsg = false;
  w.__parentInGive = '';
  addEventListener(
    'message',
    (e) => {
      if ((e.data as { t?: string } | null)?.t === 'focus') w.__focusMsg = true;
    },
    true,
  );
  addEventListener(
    'focus',
    (e) => {
      if (e.target !== window) return;
      // A give's act begins: its message is yet to come.
      w.__focusMsg = false;
      try {
        if (parent !== window) w.__parentInGive = String(!(parent as unknown as { __focusMsg?: boolean }).__focusMsg);
      } catch {
        w.__parentInGive = 'cross-origin';
      }
    },
    true,
  );
};
const parentInGive = (f: Frame) => f.evaluate(() => (window as unknown as { __parentInGive?: string }).__parentInGive ?? '');
const presses = (f: Frame) => f.evaluate(() => (window as unknown as { __presses?: number }).__presses ?? -1);

for (const [device, viewport] of DEVICES) {
  test.describe(`a tap on a pane reached workspace first, ${device}`, () => {
    test.skip(({ browserName }) => browserName === 'firefox', 'Chromium and WebKit only (README, Skips)');
    test.use({ viewport, hasTouch: true, isMobile: async ({ browserName }, use) => use(browserName !== 'firefox') });

    for (const r of [RES.termA, RES.a1]) {
      const kind = r.id.startsWith('trm_') ? 'terminal' : 'app';
      test(`${kind}: the cover gives the keys at the touch's lift, not its press; the grant holds and the next tap is the frame's`, async ({ page, context, browserName }) => {
        await context.addInitScript(PRESSES);
        await context.addInitScript(IN_GIVE);
        await signIn(page, 'u1', '/workspaces');
        await open(page, r);
        // Workspace first: the page loaded again, the pane restored under its cover.
        await page.reload();
        await expect(workspace(page)).toBeVisible();
        const top = await resourceFrame(page, r);
        const f = kind === 'terminal' ? top : await contentFrame(page, r);
        if (kind === 'terminal') await expect(f.locator('.lem-test-rows')).toContainText('$', { timeout: 30_000 });
        const cover = page.getByTestId(`cover-${r.id}`);
        const slot = page.getByTestId(`slot-${r.id}`);
        await expect(cover).toHaveCount(1);

        // The press alone gives nothing: before the lift there is no user activation.
        const c = await centre(cover);
        await touch(page, browserName, 'start', c.x, c.y);
        await page.waitForTimeout(300);
        expect(await top.evaluate(() => document.hasFocus()), 'the keys given at a touch\'s press, before any user activation').toBe(false);
        expect(await page.evaluate(() => document.activeElement?.tagName)).not.toBe('IFRAME');
        await expect(slot).not.toHaveAttribute('data-keys', 'true');
        await touch(page, browserName, 'end', c.x, c.y);
        await expect(slot).toHaveAttribute('data-keys', 'true');
        await expect(cover).toHaveCount(0);
        if (kind === 'terminal') await expect.poll(() => keysIn(f)).toBe('xterm:true');

        // Back to the cover (the keys to the Workspace), then the user's own tap.
        await workspace(page).focus();
        await expect(cover).toHaveCount(1);
        const b = await slot.boundingBox();
        if (b === null) throw new Error('no slot box');
        const at = { x: b.x + b.width / 2, y: b.y + b.height / 2 };
        await page.touchscreen.tap(at.x, at.y);
        await expect(slot).toHaveAttribute('data-keys', 'true');
        await expect(cover).toHaveCount(0);
        if (kind === 'app') {
          await expect.poll(() => f.evaluate(() => document.hasFocus())).toBe(true);
          // Only WebKit has iOS's single-process order; Chromium's frames can handle the message first.
          if (browserName === 'webkit') expect(await parentInGive(f), "the app's page took the keys after the give's act").toBe('true');
        }
        // The viewport shrinks as iOS's keyboard comes up; the grant must survive it.
        await page.setViewportSize({ width: viewport.width, height: Math.round(viewport.height * 0.55) });
        await page.waitForTimeout(2000);
        await expect(slot).toHaveAttribute('data-keys', 'true');
        await expect(cover).toHaveCount(0);
        await page.setViewportSize(viewport);
        await page.waitForTimeout(500);
        await expect(slot).toHaveAttribute('data-keys', 'true');
        // The next tap lands in the frame: its own gesture there.
        const before = await presses(f);
        const b2 = await slot.boundingBox();
        if (b2 === null) throw new Error('no slot box');
        await page.touchscreen.tap(b2.x + b2.width / 2, b2.y + b2.height / 2);
        await expect.poll(() => presses(f)).toBeGreaterThan(before);
        await expect(slot).toHaveAttribute('data-keys', 'true');
        if (kind === 'terminal') expect(await keysIn(f)).toBe('xterm:true');
      });
    }

    test("app: a tap on its pane's header gives it the keys, on to the app's page in the same act; the next tap on the app's field is the app's own, and focuses it", async ({ page, context, browserName }) => {
      await context.addInitScript(IN_GIVE);
      await signIn(page, 'u1', '/workspaces');
      await open(page, RES.a1);
      await page.reload();
      await expect(workspace(page)).toBeVisible();
      const f = await contentFrame(page, RES.a1);
      await f.evaluate(() => {
        const i = document.createElement('input');
        i.id = 'field';
        i.style.cssText = 'position:fixed;left:20px;top:80px;width:200px;height:40px';
        document.body.append(i);
        const w = window as unknown as { __focusedBy: string; __autofocus: boolean };
        w.__focusedBy = '';
        w.__autofocus = true;
        let pressed = false;
        addEventListener('pointerdown', () => (pressed = true), true);
        i.addEventListener('focus', () => (w.__focusedBy = pressed ? 'tap' : 'script'));
        // As an app may: its field takes the keys its page is given.
        addEventListener('focus', () => {
          if (w.__autofocus) i.focus();
        });
      });
      const cover = page.getByTestId(`cover-${RES.a1.id}`);
      const slot = page.getByTestId(`slot-${RES.a1.id}`);
      const head = workspace(page).getByTestId('pane-head');
      await expect(head).toHaveCount(1);
      await expect(cover).toHaveCount(1);
      await expect(workspace(page).getByTestId('panes')).not.toHaveAttribute('data-settling', 'true');
      const hb = await head.boundingBox();
      if (hb === null) throw new Error('no header box');
      // On the header's handle: the right part of its name row, past the name.
      await page.touchscreen.tap(hb.x + hb.width * 0.6, hb.y + Math.min(hb.height, 32) / 2);
      await expect(slot).toHaveAttribute('data-keys', 'true');
      await expect(cover).toHaveCount(0);
      await expect.poll(() => f.evaluate(() => document.hasFocus())).toBe(true);
      if (browserName === 'webkit') expect(await parentInGive(f), "the app's page took the keys after the give's act").toBe('true');
      await page.waitForTimeout(1000);
      await expect(slot).toHaveAttribute('data-keys', 'true');
      expect(await f.evaluate(() => document.activeElement?.id), "the late focus message took the keys off the app's field").toBe('field');
      await f.evaluate(() => {
        const w = window as unknown as { __focusedBy: string; __autofocus: boolean };
        w.__autofocus = false;
        w.__focusedBy = '';
        (document.activeElement as HTMLElement | null)?.blur();
      });
      // The app focuses its field in its own gesture, where iOS raises the keyboard.
      const field = await f.locator('#field').boundingBox();
      if (field === null) throw new Error('no field box');
      await page.touchscreen.tap(field.x + 20, field.y + 20);
      await expect.poll(() => f.evaluate(() => document.activeElement?.id)).toBe('field');
      expect(await f.evaluate(() => (window as unknown as { __focusedBy: string }).__focusedBy)).toBe('tap');
      await page.waitForTimeout(500);
      await expect(slot).toHaveAttribute('data-keys', 'true');
      expect(await page.getByRole('status').filter({ hasText: /kept receiving/ }).count()).toBe(0);
    });

    test("a pane's header on a phone gives at the touch's lift, not its press", async ({ page, browserName }) => {
      test.skip(device !== 'phone', "a phone's header (no drag)");
      await signIn(page, 'u1', '/workspaces');
      await open(page, RES.termA);
      await page.reload();
      const f = await resourceFrame(page, RES.termA);
      await expect(f.locator('.lem-test-rows')).toContainText('$', { timeout: 30_000 });
      const slot = page.getByTestId(`slot-${RES.termA.id}`);
      const head = workspace(page).getByTestId('pane-head');
      await expect(head).toHaveCount(1);
      await expect(workspace(page).getByTestId('panes')).not.toHaveAttribute('data-settling', 'true');
      const hb = await head.boundingBox();
      if (hb === null) throw new Error('no header box');
      const at = { x: hb.x + hb.width * 0.6, y: hb.y + Math.min(hb.height, 32) / 2 };
      await touch(page, browserName, 'start', at.x, at.y);
      await page.waitForTimeout(300);
      expect(await f.evaluate(() => document.hasFocus()), "the keys given at a touch's press, before any user activation").toBe(false);
      await expect(slot).not.toHaveAttribute('data-keys', 'true');
      await touch(page, browserName, 'end', at.x, at.y);
      await expect(slot).toHaveAttribute('data-keys', 'true');
      await expect.poll(() => keysIn(f)).toBe('xterm:true');
    });

    test('a touch begun on one pane and lifted on another gives neither', async ({ page, browserName }) => {
      test.skip(device !== 'tablet', 'two panes side by side');
      // Made on a wide screen (Split right in the header).
      await page.setViewportSize({ width: 1280, height: 800 });
      await signIn(page, 'u1', '/workspaces');
      await open(page, RES.termA);
      await workspace(page).getByRole('button', { name: 'Split right' }).click();
      await expect(workspace(page).getByTestId('empty-pane')).toBeVisible();
      await open(page, RES.a1);
      // An iPad in landscape: the two side by side (portrait shows one at a time).
      await page.setViewportSize({ width: 1180, height: 820 });
      await page.reload();
      await expect(workspace(page).getByTestId('pane-head')).toHaveCount(2);
      const coverA = page.getByTestId(`cover-${RES.termA.id}`);
      const coverB = page.getByTestId(`cover-${RES.a1.id}`);
      await expect(coverA).toHaveCount(1);
      await expect(coverB).toHaveCount(1);
      await expect(workspace(page).getByTestId('panes')).not.toHaveAttribute('data-settling', 'true');
      const a = await centre(coverA);
      const b = await centre(coverB);
      const told = await watchPresses(page);
      await touch(page, browserName, 'start', a.x, a.y);
      for (let i = 1; i <= 6; i++) await touch(page, browserName, 'move', a.x + ((b.x - a.x) * i) / 6, a.y);
      await touch(page, browserName, 'end', b.x, b.y);
      await page.waitForTimeout(500);
      for (const r of [RES.termA, RES.a1]) {
        await expect(page.getByTestId(`slot-${r.id}`), `a touch across two panes gave ${r.label} the keys`).not.toHaveAttribute('data-keys', 'true');
      }
      await expect(coverA).toHaveCount(1);
      await expect(coverB).toHaveCount(1);
      await page.touchscreen.tap(b.x, b.y);
      try {
        await expect(page.getByTestId(`slot-${RES.a1.id}`)).toHaveAttribute('data-keys', 'true');
      } catch (e) {
        const now = await page.evaluate((id) => document.querySelector(`[data-testid="cover-${id}"]`)?.getBoundingClientRect().toJSON() ?? 'gone', RES.a1.id);
        throw new Error(`${e instanceof Error ? e.message : String(e)}\ntapped at ${b.x},${b.y}; app one's cover now ${JSON.stringify(now)}\nwhat the page saw since the touch began:\n${await told()}`);
      }
    });
  });
}
