// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// On a phone the pane's own bar shows the coding agent's state and the switch, and the frame
// leaves its bar out: always one of the two, and neither gives the terminal the keys.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, activateFrame, hostLog, paneHead, splitOpen } from '../lib/rt.ts';
import { STORY, agent, state, terminal, view } from '../lib/agent.ts';

test.beforeEach(async () => {
  await agent.on();
  await agent.can('send', 'queue', 'interrupt');
});
test.afterEach(() => agent.off());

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

/** How much of the name is in sight: 'none', 'enough' (six characters or all of it) or 'cut'. */
const name = (page: Page) =>
  head(page).getByTestId('pane-brief').evaluate((e) => {
    const r = e.getBoundingClientRect();
    const box = e.parentElement!.getBoundingClientRect();
    if (r.top >= box.bottom - 1) return 'none';
    // Its first characters as wide as they are drawn, whatever room they were given.
    const least = document.createRange();
    least.selectNodeContents(e.firstElementChild!);
    return Math.min(r.right, box.right) - r.left >= least.getBoundingClientRect().width - 0.5 ? 'enough' : 'cut';
  });

test.describe('on a phone', () => {
  for (const width of [320, 390]) {
    test.describe(`${width} px`, () => {
      test.use({ viewport: { width, height: 720 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });

      test(`at ${width} px the pane's bar has the state and the switch, on one row`, async ({ page }) => {
        const f = await opened(page);
        await expect(layouts(page)).toBeVisible();
        await expect(own(f)).toBeHidden();
        await expect(layouts(page).getByRole('button', { name: 'Agent' })).toHaveAttribute('aria-pressed', 'true');
        await expect(word(page)).toHaveText('Ready');
        expect(await name(page)).toBe('enough');
        await agent.say(state('waiting', { waiting_for: 'dialog' }));
        await expect(word(page)).toHaveText('Needs you');
        await expect(word(page)).toBeInViewport();
        expect(await name(page)).toBe('enough');
        await expect(head(page).getByTestId('pane-name')).toHaveAccessibleName(`${RES.termA.label} on alpha`);
        // The state is words beside the switch and no part of it.
        await expect(layouts(page).getByRole('button')).toHaveText(['Agent', 'Terminal']);
        expect(await word(page).evaluate((e) => e.closest('button, a, [role="group"][aria-label="Layout"]') === null)).toBe(true);
        const boxes = await Promise.all([
          word(page), ...(await layouts(page).getByRole('button').all()), head(page).getByRole('button', { name: /^More/ }),
        ].map(async (l) => (await l.boundingBox())!));
        for (let i = 1; i < boxes.length; i++) expect(boxes[i]!.x, 'two controls overlap').toBeGreaterThanOrEqual(boxes[i - 1]!.x + boxes[i - 1]!.width - 0.5);
        expect(boxes.at(-1)!.x + boxes.at(-1)!.width).toBeLessThanOrEqual(width);
        expect((await head(page).boundingBox())!.height).toBeLessThanOrEqual(34);

        // A longer one, of which less than six characters would fit, is left out whole.
        await head(page).getByRole('button', { name: /^More/ }).tap();
        await page.getByRole('menuitem', { name: 'Rename…' }).tap();
        const dialog = page.getByRole('dialog', { name: 'Rename terminal' });
        await dialog.getByRole('textbox').fill('WWWWWW logs');
        await dialog.getByRole('button', { name: 'Save' }).tap();
        await expect(head(page).getByTestId('pane-name')).toHaveAccessibleName('WWWWWW logs on alpha');
        await expect.poll(() => name(page)).toBe(width === 320 ? 'none' : 'enough');
        await expect(word(page)).toBeInViewport();
        await agent.say(state('idle'));
        await expect(word(page)).toHaveText('Ready');
        await expect.poll(() => name(page)).not.toBe('cut');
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
      await layouts(page).getByRole('button', { name: 'Terminal' }).tap();
      await expect(layouts(page).getByRole('button', { name: 'Terminal' })).toHaveAttribute('aria-pressed', 'true');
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

    test('Terminal pressed again in the pane\'s bar leaves the keys with who types there', async ({ page }) => {
      const f = await opened(page);
      await layouts(page).getByRole('button', { name: 'Terminal' }).tap();
      await f.locator('.xterm').tap();
      const t0 = Date.now();
      await page.keyboard.type('ab');
      await expect.poll(() => typed(t0)).toBe('ab');
      await layouts(page).getByRole('button', { name: 'Terminal' }).tap();
      await page.keyboard.type('cd');
      await expect.poll(() => typed(t0)).toBe('abcd');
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
          if (window !== window.top) return;
          window.addEventListener('message', (e) => {
            if ((e.data as { t?: string } | null)?.t === 'agent') e.stopImmediatePropagation();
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
      await expect.poll(bars).toEqual([0, 1]);
      await page.setViewportSize({ width: 390, height: 720 });
      await expect.poll(bars).toEqual([1, 0]);
      await layouts(page).getByRole('button', { name: 'Terminal' }).tap();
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

test('on a desktop the frame keeps its bar', async ({ page }) => {
  await agent.session();
  await agent.say(...STORY);
  const f = await terminal(page);
  await expect(own(f)).toBeVisible();
  await expect(layouts(page)).toHaveCount(0);
  await expect(head(page).getByTestId('pane-name')).toContainText(`${RES.termA.label} on alpha`);
});
