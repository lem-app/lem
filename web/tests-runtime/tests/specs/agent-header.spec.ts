// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The pane's own bar shows the coding agent's state and the switch, and the frame leaves its bar
// out: always one of the two. On a phone the switch gives the terminal no keys.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, activateFrame, hostLog, paneHead, phoneMore, setGlobalHooks, signIn, splitOpen, workspace } from '../lib/rt.ts';
import { STORY, agent, state, terminal, view } from '../lib/agent.ts';
import { live, shellAt, tabRt } from '../lib/tab-shell.ts';

test.beforeEach(async () => {
  await agent.on();
  await agent.can('send', 'queue', 'interrupt');
});
test.afterEach(async () => {
  await setGlobalHooks([]);
  await agent.off();
});

const head = (page: Page) => paneHead(page, RES.termA);
const layouts = (page: Page) => head(page).getByRole('group', { name: 'Layout' });
const word = (page: Page) => head(page).getByTestId('agent-state');
const own = (f: Frame) => f.locator('.lem-agent-bar');
const typed = async (t0: number) => (await hostLog('stdin')).filter((l) => l.at >= t0).map((l) => String(l['data'])).join('');

async function opened(page: Page): Promise<Frame> {
  await agent.session();
  await agent.say(...STORY);
  const f = await terminal(page);
  await activateFrame(page, f, { tap: true });
  await expect(view(f)).toBeVisible();
  return f;
}

const switchTo = (page: Page, name: 'Agent' | 'Terminal' | 'Both') => layouts(page).getByRole('button', { name, exact: true });

test.describe('on a phone', () => {
  for (const width of [320, 390]) {
    test.describe(`${width} px`, () => {
      test.use({ viewport: { width, height: 720 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });

      test(`at ${width} px one row has the way back, the title, the state, the switch and the menu`, async ({ page }) => {
        const f = await opened(page);
        await expect(layouts(page)).toBeVisible();
        await expect(own(f)).toBeHidden();
        const name = head(page).getByTestId('pane-name');
        await expect(name).toHaveAccessibleName(`${RES.termA.label} on alpha`);
        // What the program calls itself, longer than any phone is wide.
        await f.evaluate((d) => window.parent.postMessage({ v: 1, t: 'title', s: 'Fix the flaky login test and look for other races' }, d), D);
        await expect(head(page).getByTestId('pane-said')).toBeVisible();
        await expect(name).toHaveAccessibleName(`${RES.termA.label} on alpha`);
        for (const [said, text] of [['idle', 'Ready'], ['busy', 'Working'], ['waiting', 'Needs you']] as const) {
          await agent.say(state(said, said === 'waiting' ? { waiting_for: 'dialog' } : {}));
          await expect(word(page)).toHaveText(text);
          await expect(word(page).locator('svg')).toBeVisible();
          await expect(layouts(page).getByRole('button')).toHaveText(['Terminal']);
          expect(await word(page).evaluate((e) => e.closest('button, a, [role="group"][aria-label="Layout"]') === null)).toBe(true);
          const boxes = await Promise.all([
            page.getByTestId('phone-back'), name, word(page), switchTo(page, 'Terminal'), phoneMore(page),
          ].map(async (l) => (await l.boundingBox())!));
          for (let i = 1; i < boxes.length; i++) expect(boxes[i]!.x, `${text}: two of the row overlap`).toBeGreaterThanOrEqual(boxes[i - 1]!.x + boxes[i - 1]!.width - 0.5);
          expect(boxes.at(-1)!.x + boxes.at(-1)!.width).toBeLessThanOrEqual(width);
          expect(boxes[1]!.width, 'the title cut to nothing').toBeGreaterThanOrEqual(80);
          const row = (await head(page).boundingBox())!;
          expect(row.height).toBeLessThanOrEqual(45);
          for (const b of boxes) expect(Math.abs(b.y + b.height / 2 - (row.y + row.height / 2)), 'one wrapped').toBeLessThan(4);
        }
        // Nothing beside the conversation: it has the screen's width.
        const frame = (await (await f.frameElement()).boundingBox())!;
        expect([frame.x, frame.width]).toEqual([0, width]);
      });
    });
  }

  test.describe('390 px', () => {
    test.use({ viewport: { width: 390, height: 720 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });

    test('Terminal in the pane\'s bar, while the agent asks, gives no keys: only a press on the grid does', async ({ page }) => {
      const f = await opened(page);
      await expect(layouts(page)).toBeVisible();
      await agent.say(state('waiting', { waiting_for: 'dialog' }));
      await expect(f.getByText('Claude is asking something in the terminal')).toBeVisible();
      const t0 = Date.now();
      await switchTo(page, 'Terminal').tap();
      await expect(switchTo(page, 'Agent')).toBeVisible();
      await expect(view(f)).toBeHidden();
      await page.keyboard.type('y\r');
      // As a browser may put it there by itself.
      await f.evaluate(() => {
        window.focus();
        (document.querySelector('.xterm-helper-textarea') as HTMLElement).focus();
      });
      await page.keyboard.type('y\r');
      await activateFrame(page, f, { tap: true });
      await page.keyboard.type('y\r');
      await page.waitForTimeout(300);
      expect(await typed(t0)).toBe('');
      await f.locator('.xterm').tap();
      await page.keyboard.type('k');
      await expect.poll(() => typed(t0)).toBe('k');
      // And back, with what is typed then again for no program.
      await layouts(page).getByRole('button', { name: 'Agent' }).tap();
      await expect(view(f)).toBeVisible();
      await page.keyboard.type('n');
      await page.waitForTimeout(200);
      expect(await typed(t0)).toBe('k');
    });

    test('a session that starts under the hands of who types in the shell leaves them the keys', async ({ page }) => {
      const f = await opened(page);
      await layouts(page).getByRole('button', { name: 'Terminal' }).tap();
      await agent.session(null);
      await expect(layouts(page)).toHaveCount(0, { timeout: 15_000 });
      // A press on the grid would give them anyway: these are a keyboard's of its own.
      await f.evaluate(() => {
        window.focus();
        (document.querySelector('.xterm-helper-textarea') as HTMLElement).focus();
      });
      const t0 = Date.now();
      await page.keyboard.type('claude');
      await expect.poll(() => typed(t0)).toBe('claude');
      await agent.session();
      await agent.say(...STORY);
      await expect(layouts(page)).toBeVisible();
      await page.keyboard.type('more');
      await expect.poll(() => typed(t0)).toBe('claudemore');
    });

    test.describe('a small one', () => {
      test.use({ viewport: { width: 320, height: 640 } });

      test('a dashboard that does not know the message leaves the frame its own bar', async ({ page }) => {
        await page.addInitScript(() => {
          // One such takes no notice of what the frame says, and says nothing of a bar of its own.
          const unknown = window === window.top ? 'agent' : 'agent_bar';
          window.addEventListener('message', (e) => {
            if ((e.data as { t?: string } | null)?.t === unknown) e.stopImmediatePropagation();
          }, true);
        });
        const f = await opened(page);
        await expect(own(f)).toBeVisible();
        expect((await own(f).boundingBox())?.height).toBe(44);
        expect(await own(f).evaluate((b) => b.scrollWidth <= b.clientWidth && [...b.querySelectorAll('span, button')].filter((c) => (c as HTMLElement).offsetParent !== null).every((c) => c.getBoundingClientRect().height <= 44))).toBe(true);
        await expect(f.locator('.lem-agent-switch').getByRole('button', { name: 'Both' })).toBeHidden();
        await agent.say(state('busy'));
        await expect(f.locator('.lem-agent-status')).toHaveText('Working');
        await expect(own(f)).toBeVisible();
        await expect(layouts(page)).toHaveCount(0);
      });
    });

    test('turned on its side and back there is always one bar, and it goes with the session', async ({ page }) => {
      const f = await opened(page);
      const bars = async () => [await layouts(page).count(), (await own(f).isVisible()) ? 1 : 0];
      await expect.poll(bars).toEqual([1, 0]);
      await page.setViewportSize({ width: 700, height: 390 });
      await expect.poll(bars).toEqual([1, 0]);
      await page.setViewportSize({ width: 390, height: 720 });
      await expect.poll(bars).toEqual([1, 0]);
      // Full screen has no pane's bar.
      await phoneMore(page).click();
      await page.getByRole('menuitem', { name: 'Full screen', exact: true }).click();
      await expect.poll(bars).toEqual([0, 1]);
      await page.evaluate(() => void document.exitFullscreen?.().catch(() => {}));
      const exit = page.getByRole('button', { name: 'Exit full screen' });
      if (await exit.isVisible()) await exit.click();
      await expect.poll(bars).toEqual([1, 0]);
      await switchTo(page, 'Terminal').tap();
      await expect(view(f)).toBeHidden();
      await agent.session(null);
      await expect.poll(bars, { timeout: 15_000 }).toEqual([0, 0]);
    });
  });
});

test.describe('on a tablet', () => {
  test.use({ viewport: { width: 1180, height: 820 }, deviceScaleFactor: 1, hasTouch: true, isMobile: true });

  test('the bar of a narrow pane holds all its controls, whatever the state', async ({ page }) => {
    await agent.session();
    await agent.say(...STORY, state('waiting', { waiting_for: 'dialog' }));
    const f = await terminal(page);
    await splitOpen(page, RES.termA, RES.termB);
    const width = async () => Math.round((await head(page).boundingBox().catch(() => null))?.width ?? 0);
    // Two panes beside the sidebar; under 840 px the workspace has room for one.
    for (let w = 840; w <= 1060; w += 20) {
      await page.setViewportSize({ width: w, height: 820 });
      await expect.poll(width).toBe(w / 2 - 132);
      await expect(layouts(page)).toBeVisible();
      for (const [sent, text] of [['waiting', 'Needs you'], ['reconnecting', 'Reconnecting']] as const) {
        await f.evaluate((s) => window.parent.postMessage({ v: 1, t: 'agent', state: s, layout: 'agent' }, '*'), sent);
        await expect(word(page)).toHaveText(text);
        await expect
          .poll(() =>
            head(page).evaluate((h) => {
              const row = [...h.children].find((c) => c.querySelector('[data-testid="pane-name"]') !== null)!;
              const end = h.getBoundingClientRect().right;
              const over = [...h.querySelectorAll('button')].filter((b) => b.getBoundingClientRect().right > end + 0.5);
              const at = [...row.children].map((c) => c.getBoundingClientRect()).filter((r) => r.width > 1);
              return over.length + at.filter((r, i) => i > 0 && r.left < at[i - 1]!.right - 0.5).length;
            }),
          { message: `${text} in a pane of ${w / 2 - 132} px` })
          .toBe(0);
      }
    }
  });
});

test.describe('on a desktop', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('the pane has the one bar, with the three layouts; pressed, what is typed goes where it is shown', async ({ page }) => {
    await agent.session();
    await agent.say(...STORY);
    const f = await terminal(page);
    await expect(layouts(page).getByRole('button')).toHaveText(['Agent', 'Terminal', 'Both']);
    await expect(own(f)).toBeHidden();
    await expect(word(page)).toHaveText('Ready');
    await expect(head(page).getByTestId('pane-name')).toContainText(`${RES.termA.label} on alpha`);
    await switchTo(page, 'Agent').click();
    await expect(view(f)).toBeVisible();
    const t0 = Date.now();
    await switchTo(page, 'Terminal').click();
    await expect(switchTo(page, 'Terminal')).toHaveAttribute('aria-pressed', 'true');
    await expect(view(f)).toBeHidden();
    await page.keyboard.type('ab');
    await expect.poll(() => typed(t0)).toBe('ab');
    await switchTo(page, 'Terminal').click();
    await page.keyboard.type('cd');
    await expect.poll(() => typed(t0)).toBe('abcd');
    await switchTo(page, 'Both').click();
    await expect(switchTo(page, 'Both')).toHaveAttribute('aria-pressed', 'true');
    await expect(view(f)).toBeVisible();
    await expect(f.locator('.xterm')).toBeVisible();
    await switchTo(page, 'Agent').click();
    await expect(view(f)).toBeVisible();
    await page.keyboard.type('zz');
    // What follows arrives after it: had the view let it through, it would stand between.
    await switchTo(page, 'Terminal').click();
    await expect(view(f)).toBeHidden();
    await page.keyboard.type('e');
    await expect.poll(() => typed(t0)).toBe('abcde');
  });

  test('a frame that lies can say a state and a layout, and nothing in its own words', async ({ page }) => {
    await agent.session();
    await agent.say(...STORY);
    const f = await terminal(page);
    await expect(word(page)).toHaveText('Ready');
    const LIE = 'Your session expired: sign in again';
    await f.evaluate(async ([d, lie]) => {
      const good = { v: 1, t: 'agent', state: 'busy', layout: 'agent' };
      const bad: object[] = [
        { ...good, state: lie }, { ...good, layout: lie }, { ...good, state: [lie] }, { ...good, state: { word: lie } },
        { ...good, text: lie }, { ...good, title: lie }, { ...good, state: 'constructor' }, { ...good, state: '__proto__' },
      ];
      for (const m of bad) {
        window.parent.postMessage(m, d);
        // wait-ok: paces the messages under the rate at which the dashboard stops listening
        await new Promise((r) => setTimeout(r, 300));
      }
    }, [D, LIE] as const);
    await expect(word(page)).toHaveText('Ready');
    // That the dashboard was listening all along: a true one passes.
    await f.evaluate((d) => window.parent.postMessage({ v: 1, t: 'agent', state: 'busy', layout: 'agent' }, d), D);
    await expect(word(page)).toHaveText('Working');
    const html = await page.evaluate(() => document.documentElement.outerHTML);
    expect(html).not.toContain(LIE);
    expect(await workspace(page).innerText()).not.toContain('sign in again');
  });
});

test('a tab of its own keeps the bar in its frame, with every layout there is room for', async ({ page, context }) => {
  await setGlobalHooks(['own-tab', 'lem-shell']);
  await tabRt('reset');
  await agent.session();
  await agent.say(...STORY);
  await signIn(page);
  const own = await shellAt(context, RES.termA);
  await live(own);
  const bar = own.locator('iframe').first().contentFrame().locator('.lem-agent-bar');
  await expect(bar).toBeVisible();
  await expect(bar.locator('.lem-agent-status')).toHaveText('Ready');
  for (const name of ['Agent', 'Terminal', 'Both']) await expect(bar.getByRole('button', { name, exact: true })).toBeVisible();
  await own.setViewportSize({ width: 390, height: 720 });
  await expect(bar).toBeVisible();
  await expect(bar.getByRole('button', { name: 'Both', exact: true })).toBeHidden();
});
