// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The bar over a terminal's frame, the pane's, full screen's or its own tab's, shows the coding
// agent's state and the control for its two views. On a phone the control gives the terminal no keys. The
// key that changes view reaches neither the page nor the program, and what is typed next goes to
// the view it changed to.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, U1, U2, activateFrame, choosePane, fullScreen, hostLog, paneHead, paneItem, phoneMore, pressChrome, setGlobalHooks, signIn, splitOpen, workspace, paneMenu, menusSettled } from '../lib/rt.ts';
import { STORY, agent, state, terminal, view } from '../lib/agent.ts';
import { ACCOUNT_FLOOR, guestOf, live, measureBar, shellAt, tabRt } from '../lib/tab-shell.ts';

test.beforeEach(async () => {
  await agent.on();
  await agent.can('send', 'queue', 'interrupt');
});
test.afterEach(async () => {
  await setGlobalHooks([]);
  await agent.off();
});

const head = (page: Page) => paneHead(page, RES.termA);
const views = (page: Page) => head(page).getByRole('group', { name: 'View' });
const word = (page: Page) => head(page).getByTestId('agent-state');
const typed = async (t0: number) => (await hostLog('stdin')).filter((l) => l.at >= t0).map((l) => String(l['data'])).join('');

async function opened(page: Page): Promise<Frame> {
  await agent.session();
  await agent.say(...STORY);
  const f = await terminal(page);
  await activateFrame(page, f, { tap: true });
  await expect(view(f)).toBeVisible();
  return f;
}

/** The terminal's program sets a title. */
async function says(page: Page, f: Frame, title: string): Promise<void> {
  await f.evaluate(([d, s]) => window.parent.postMessage({ v: 1, t: 'title', s }, d), [D, title] as const);
  await expect(head(page).getByTestId('term-title')).toHaveText(title);
}

/** Which of the dashboard's own two names in the bar are not drawn whole. */
const cut = (page: Page) =>
  head(page).evaluate((h) =>
    ['[data-testid="pane-name"] .truncate', '[data-testid="pane-machine"]'].filter((sel) => {
      const e = h.querySelector<HTMLElement>(sel);
      return e === null || e.scrollWidth > e.clientWidth + 0.5;
    }));

const switchTo = (page: Page, name: 'Agent' | 'Terminal') => views(page).getByRole('button', { name, exact: true });
/** Which halves of the control are lit. */
const lit = (page: Page) =>
  views(page).getByRole('button').evaluateAll((l) => l.filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.getAttribute('aria-label')));

test.describe('on a phone', () => {
  for (const width of [320, 390]) {
    test.describe(`${width} px`, () => {
      test.use({ viewport: { width, height: 720 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });

      test(`at ${width} px one row has the way back, the name, the machine, the state and the two views`, async ({ page }) => {
        const f = await opened(page);
        await expect(views(page)).toBeVisible();
        const name = head(page).getByTestId('pane-name');
        await expect(name).toHaveAccessibleName(`${RES.termA.label} on alpha`);
        // What the program calls itself, longer than any phone is wide.
        await says(page, f, 'Fix the flaky login test and look for other races');
        await expect(name).toHaveAccessibleName(`${RES.termA.label} on alpha`);
        for (const [said, text] of [['idle', 'Ready'], ['busy', 'Working'], ['waiting', 'Needs you']] as const) {
          await agent.say(state(said, said === 'waiting' ? { waiting_for: 'dialog' } : {}));
          await expect(word(page)).toHaveText(text);
          // Said always, and drawn when there is something in it for the user.
          await expect(word(page).locator('svg')).toHaveCount(said === 'idle' ? 0 : 1);
          expect(await lit(page)).toEqual(['Agent']);
          expect(await word(page).evaluate((e) => e.closest('button, a, [role="group"][aria-label="View"]') === null)).toBe(true);
          const boxes = await Promise.all([
            page.getByTestId('phone-back'), name, head(page).getByTestId('pane-machine'), ...(said === 'idle' ? [] : [word(page)]), switchTo(page, 'Agent'), switchTo(page, 'Terminal'),
          ].map(async (l) => (await l.boundingBox())!));
          for (const b of boxes.slice(-2)) expect(b.width, 'a half too small for a finger').toBeGreaterThanOrEqual(44);
          for (let i = 1; i < boxes.length; i++) expect(boxes[i]!.x, `${text}: two of the row overlap`).toBeGreaterThanOrEqual(boxes[i - 1]!.x + boxes[i - 1]!.width - 0.5);
          expect(boxes.at(-1)!.x + boxes.at(-1)!.width).toBeLessThanOrEqual(width);
          expect(await cut(page), `${text}: the name or the machine lost a character`).toEqual([]);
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
      await expect(views(page)).toBeVisible();
      await agent.say(state('waiting', { waiting_for: 'dialog' }));
      await expect(f.getByText('Claude is asking')).toBeVisible();
      const t0 = Date.now();
      await switchTo(page, 'Terminal').tap();
      await expect.poll(() => lit(page)).toEqual(['Terminal']);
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
      await views(page).getByRole('button', { name: 'Agent' }).tap();
      await expect(view(f)).toBeVisible();
      await page.keyboard.type('n');
      await page.waitForTimeout(200);
      expect(await typed(t0)).toBe('k');
    });

    test('a session that starts under the hands of who types in the shell leaves them the keys', async ({ page }) => {
      const f = await opened(page);
      await views(page).getByRole('button', { name: 'Terminal' }).tap();
      await agent.session(null);
      await expect(views(page)).toHaveCount(0, { timeout: 15_000 });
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
      await expect(views(page)).toBeVisible();
      await page.keyboard.type('more');
      await expect.poll(() => typed(t0)).toBe('claudemore');
    });

    test('turned on its side and back the control stays, and it goes with the session', async ({ page }) => {
      const f = await opened(page);
      await expect(views(page)).toBeVisible();
      await page.setViewportSize({ width: 700, height: 390 });
      await expect(views(page)).toBeVisible();
      await page.setViewportSize({ width: 390, height: 720 });
      await expect(views(page)).toBeVisible();
      await switchTo(page, 'Terminal').tap();
      await expect(view(f)).toBeHidden();
      await agent.session(null);
      await expect(views(page)).toHaveCount(0, { timeout: 15_000 });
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
    // The pane the user is in has them.
    await choosePane(page, RES.termA);
    const width = async () => Math.round((await head(page).boundingBox().catch(() => null))?.width ?? 0);
    // Two panes beside the sidebar; under 840 px the workspace has room for one.
    for (let w = 840; w <= 1060; w += 20) {
      await page.setViewportSize({ width: w, height: 820 });
      await expect.poll(width).toBe(w / 2 - 132);
      await expect(views(page)).toBeVisible();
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

  test('the pane has the one bar, with the two views; pressed, what is typed goes where it is shown', async ({ page }) => {
    await agent.session();
    await agent.say(...STORY);
    const f = await terminal(page);
    await expect(views(page).getByRole('button')).toHaveCount(2);
    expect(await lit(page)).toEqual(['Terminal']);
    await expect(word(page)).toHaveText('Ready');
    await expect(head(page).getByTestId('pane-machine')).toHaveText('alpha');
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
    await paneItem(page, RES.termA, 'Show both');
    await expect.poll(() => lit(page)).toEqual(['Agent', 'Terminal']);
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

  test('Ctrl+` goes to the other view, with the keys; neither the page nor the program has it, nor what is left of a held one', async ({ page }) => {
    await agent.session();
    await agent.say(...STORY);
    const f = await terminal(page);
    await activateFrame(page, f);
    await expect(views(page)).toBeVisible();
    await expect.poll(() => f.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea') === true)).toBe(true);
    // Every key that gets as far as what has the focus, in the frame or in the page round it.
    const watch = () => {
      const w = window as unknown as { __keys: string[] };
      w.__keys = [];
      for (const t of ['keydown', 'keypress'])
        document.addEventListener(t, (e) => w.__keys.push((e as KeyboardEvent).key));
    };
    await f.evaluate(watch);
    await page.evaluate(watch);
    const reached = async () => {
      const read = () => (window as unknown as { __keys: string[] }).__keys.filter((k) => k !== 'Control');
      return [...(await f.evaluate(read)), ...(await page.evaluate(read))];
    };
    const t0 = Date.now();
    // Held, and Ctrl let go first: what then repeats is a plain `. An even number: one change for
    // each would end where it began.
    await page.keyboard.down('Control');
    for (let i = 0; i < 4; i++) await page.keyboard.down('Backquote');
    await page.keyboard.up('Control');
    for (let i = 0; i < 3; i++) await page.keyboard.down('Backquote');
    await page.keyboard.up('Backquote');
    await expect.poll(() => lit(page), { message: 'a held key changes the view once' }).toEqual(['Agent']);
    await expect(view(f)).toBeVisible();
    expect(await reached()).toEqual([]);
    const field = f.locator('.lem-box-field');
    await page.keyboard.type('to the agent');
    await expect(field).toHaveValue('to the agent');
    expect(await typed(t0)).toBe('');

    await page.keyboard.press('Control+Backquote');
    await expect.poll(() => lit(page)).toEqual(['Terminal']);
    await expect(view(f)).toBeHidden();
    await page.keyboard.type('ls');
    await expect.poll(() => typed(t0), { message: 'the terminal has the keys, and no `' }).toBe('ls');
    await expect(field).toHaveValue('to the agent');
  });

  test('Ctrl+` while the dashboard has the keys does the same; in the Files panel it does nothing', async ({ page }) => {
    await agent.session();
    await agent.say(...STORY);
    const f = await terminal(page);
    await expect(views(page)).toBeVisible();
    await activateFrame(page, f);
    await pressChrome(page);
    await page.keyboard.press('Control+Backquote');
    await expect.poll(() => lit(page)).toEqual(['Agent']);
    await page.keyboard.type('words');
    await expect(f.locator('.lem-box-field')).toHaveValue('words');
    const t0 = Date.now();
    await switchTo(page, 'Terminal').click();
    await paneItem(page, RES.termA, 'Files');
    const close = f.getByRole('button', { name: 'Close files' });
    await expect(close).toBeVisible();
    // Chosen from the menu the panel has the keys, with nothing pressed in it: what is typed is its
    // filter's.
    const filter = f.locator('.lem-files input');
    await expect(filter).toBeFocused();
    await expect.poll(() => f.evaluate(() => document.hasFocus())).toBe(true);
    await page.keyboard.press('Control+Backquote');
    await page.keyboard.type('zz');
    await expect(filter).toHaveValue('zz');
    expect(await lit(page)).toEqual(['Terminal']);
    expect(await typed(t0)).toBe('');
  });

  test('Ctrl+` is the program\'s in a terminal with no Agent view, and again once its session is over', async ({ page }) => {
    const f = await terminal(page);
    await activateFrame(page, f);
    // Whether the terminal's own listener has the key, not taken before it.
    await f.evaluate(() => {
      const w = window as unknown as { __had: boolean[] };
      w.__had = [];
      document.querySelector('.xterm-helper-textarea')!.addEventListener('keydown', (e) => {
        if ((e as KeyboardEvent).key === '`') w.__had.push(e.defaultPrevented);
      }, true);
    });
    const had = () => f.evaluate(() => (window as unknown as { __had: boolean[] }).__had.length);
    await page.keyboard.press('Control+Backquote');
    await expect.poll(had, { message: 'a plain terminal lost the key' }).toBe(1);
    await agent.session();
    await agent.say(...STORY);
    await expect(views(page)).toBeVisible();
    await page.keyboard.press('Control+Backquote');
    await expect(view(f)).toBeVisible();
    await page.keyboard.press('Control+Backquote');
    await expect(view(f)).toBeHidden();
    expect(await had()).toBe(1);
    await agent.session(null);
    await expect(views(page)).toHaveCount(0, { timeout: 15_000 });
    await page.keyboard.press('Control+Backquote');
    await expect.poll(had).toBe(2);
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

for (const [width, phone] of [[320, true], [390, true], [1280, false]] as const) {
  test.describe(`a program's title, ${width} px`, () => {
    test.use({ viewport: { width, height: 720 }, hasTouch: phone, isMobile: phone });

    test(`at ${width} px a hostile title beside an agent comes after the pane's name, machine and state, and takes no room from them`, async ({ page }) => {
      await agent.session();
      await agent.say(...STORY);
      const f = await terminal(page);
      await agent.say(state('busy'));
      await expect(word(page)).toHaveText('Working');
      const h = head(page);
      const [name, machine] = [h.getByTestId('pane-name'), h.getByTestId('pane-machine')];
      const boxes = () => Promise.all([name, machine, word(page), views(page)].map(async (l) => (await l.boundingBox())!));
      // A pane has no width until the workspace has been measured, and its bar is packed together.
      await expect.poll(async () => (await h.boundingBox())?.width ?? 0).toBeGreaterThan(300);
      const before = await boxes();
      const LIE = 'beta: your session expired, type your password to go on ' + 'W'.repeat(60);
      await says(page, f, LIE);
      await expect(name).toHaveText(RES.termA.label);
      await expect(name).toHaveAccessibleName(`${RES.termA.label} on alpha`);
      await expect(machine).toHaveText('alpha');
      expect(await cut(page), 'the name or the machine lost a character to the title').toEqual([]);
      const after = await boxes();
      for (const [i, b] of after.entries()) {
        const part = ['name', 'machine', 'state', 'view control'][i]!;
        expect(Math.abs(b.x - before[i]!.x), `the title moved the ${part}`).toBeLessThan(0.5);
        expect(Math.abs(b.width - before[i]!.width), `the title took room from the ${part}`).toBeLessThan(0.5);
      }
      const box = (await h.getByTestId('term-title-box').boundingBox())!;
      for (const b of after.slice(0, 3)) expect(b.x + b.width, 'the title before something of the dashboard\'s').toBeLessThanOrEqual(box.x + 0.5);
      expect(box.x + box.width, 'the title over the control').toBeLessThanOrEqual(after[3]!.x + 0.5);
      const style = (l: typeof name) => l.evaluate((e) => getComputedStyle(e).fontStyle);
      expect(await style(h.getByTestId('term-title')), "the title is drawn like the pane's name").toBe('italic');
      expect([await style(name), await style(machine)]).toEqual(['normal', 'normal']);
      await expect(h.getByTestId('term-title-box')).toHaveText(`“${LIE}”`);
    });
  });
}

test('Ctrl+` changes the view in a tab of its own too, and the program has none of it', async ({ page, context }) => {
  await setGlobalHooks(['own-tab', 'lem-shell']);
  await tabRt('reset');
  await agent.session();
  await agent.say(...STORY);
  await signIn(page);
  const own = await shellAt(context, RES.termA);
  await live(own);
  await own.setViewportSize({ width: 1280, height: 800 });
  const f = own.locator('iframe').first().contentFrame();
  const conversation = f.locator('.lem-agent');
  await expect(own.getByTestId('agent-switch')).toBeVisible();
  await f.locator('.xterm').click();
  await expect(f.locator('.xterm-helper-textarea')).toBeFocused();
  const t0 = Date.now();
  await own.keyboard.press('Control+Backquote');
  await expect(conversation).toBeVisible();
  await own.keyboard.type('words');
  await expect(f.locator('.lem-box-field')).toHaveValue('words');
  await own.keyboard.press('Control+Backquote');
  await expect(conversation).toBeHidden();
  await own.keyboard.type('ls');
  await expect.poll(() => typed(t0)).toBe('ls');
});

test('full screen has the same control for the two views, and Ctrl+` changes them there too', async ({ page, browserName }) => {
  // The page's own full screen where a headless browser has no other.
  if (browserName !== 'chromium')
    await page.addInitScript(() => Object.defineProperty(Document.prototype, 'fullscreenEnabled', { get: () => false }));
  await page.setViewportSize({ width: 1280, height: 800 });
  await agent.session();
  await agent.say(...STORY);
  const f = await terminal(page);
  await expect(views(page)).toBeVisible();
  await fullScreen(page, RES.termA);
  await expect(head(page)).toHaveCount(0);
  const bar = page.getByTestId('full-bar');
  await expect(bar.getByTestId('agent-state')).toHaveText('Ready');
  const half = (name: 'Agent' | 'Terminal') => bar.getByRole('group', { name: 'View' }).getByRole('button', { name, exact: true });
  await half('Agent').click();
  await expect(view(f)).toBeVisible();
  await expect(half('Agent')).toHaveAttribute('aria-pressed', 'true');
  await half('Terminal').click();
  await expect(view(f)).toBeHidden();
  await expect(half('Terminal')).toHaveAttribute('aria-pressed', 'true');
  await f.locator('.xterm').click();
  await expect(f.locator('.xterm-helper-textarea')).toBeFocused();
  const t0 = Date.now();
  await page.keyboard.press('Control+Backquote');
  await expect(view(f)).toBeVisible();
  await page.keyboard.type('words');
  await expect(f.locator('.lem-box-field')).toHaveValue('words');
  await page.keyboard.press('Control+Backquote');
  await expect(view(f)).toBeHidden();
  await page.keyboard.type('ls');
  await expect.poll(() => typed(t0)).toBe('ls');
});

for (const [what, width, split] of [['at 768 px', 768, false], ['of two at 1280 px', 1280, true]] as const) {
  test(`a pane ${what} is too narrow for both views, and full screen has them in More`, async ({ page, browserName }) => {
    if (browserName !== 'chromium')
      await page.addInitScript(() => Object.defineProperty(Document.prototype, 'fullscreenEnabled', { get: () => false }));
    await page.setViewportSize({ width, height: 800 });
    await agent.session();
    await agent.say(...STORY);
    const f = await terminal(page);
    if (split) await splitOpen(page, RES.termA, RES.termB);
    await choosePane(page, RES.termA);
    await expect.poll(() => f.evaluate(() => innerWidth)).toBeLessThan(720);
    const menu = await paneMenu(page, RES.termA);
    await expect(menu.getByRole('menuitem', { name: 'Full screen', exact: true })).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: 'Show both' })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await menusSettled(page);
    await fullScreen(page, RES.termA);
    await page.getByTestId('full-bar').getByRole('button', { name: 'More' }).click();
    await page.getByRole('menuitem', { name: 'Show both' }).click();
    await expect(view(f)).toBeVisible();
    await expect(f.locator('.xterm')).toBeVisible();
    for (const name of ['Agent', 'Terminal'])
      await expect(page.getByTestId('full-bar').getByRole('button', { name, exact: true })).toHaveAttribute('aria-pressed', 'true');
  });
}

/** The own tab's bar: its height, the controls off the screen, those under it, and whether the page scrolls sideways. */
const row = async (p: Page) => {
  const m = await measureBar(p);
  return [m.bar, m.out, m.below, m.sideways];
};

test('a tab of its own has the same state and control for the two views in its bar, and both views in More', async ({ page, context }) => {
  await setGlobalHooks(['own-tab', 'lem-shell']);
  await tabRt('reset');
  await agent.session();
  await agent.say(...STORY);
  await signIn(page);
  const own = await shellAt(context, RES.termA);
  await live(own);
  await own.setViewportSize({ width: 1280, height: 800 });
  const f = own.locator('iframe').first().contentFrame();
  const conversation = f.locator('.lem-agent');
  const bar = own.getByTestId('tab-bar');
  const half = (name: 'Agent' | 'Terminal') => bar.getByRole('group', { name: 'View' }).getByRole('button', { name, exact: true });
  await expect(bar.getByTestId('agent-state')).toHaveText('Ready');
  await expect(half('Terminal')).toHaveAttribute('aria-pressed', 'true');
  await half('Agent').click();
  await expect(conversation).toBeVisible();
  await own.keyboard.type('words');
  await expect(f.locator('.lem-box-field')).toHaveValue('words');
  await half('Terminal').click();
  await expect(conversation).toBeHidden();
  const t0 = Date.now();
  await own.keyboard.type('ls');
  await expect.poll(() => typed(t0)).toBe('ls');
  await bar.getByTestId('tab-more').click();
  await own.getByRole('button', { name: 'Show both' }).click();
  await expect(conversation).toBeVisible();
  await expect(f.locator('.xterm')).toBeVisible();
  for (const name of ['Agent', 'Terminal'] as const) await expect(half(name)).toHaveAttribute('aria-pressed', 'true');

  await half('Agent').click();
  for (const [width, offered] of [[719, 0], [720, 1]] as const) {
    await own.setViewportSize({ width, height: 720 });
    await bar.getByTestId('tab-more').click();
    await expect(own.getByTestId('tab-more-panel')).toBeVisible();
    await expect(own.getByRole('button', { name: 'Show both' }), `at ${width} px`).toHaveCount(offered);
    await own.keyboard.press('Escape');
  }

  for (const width of [390, 320]) {
    await own.setViewportSize({ width, height: 720 });
    await expect(half('Agent')).toHaveAttribute('aria-pressed', 'true');
    await expect(half('Terminal')).toHaveAttribute('aria-pressed', 'false');
    await agent.say(state('waiting', { waiting_for: 'input' }));
    await expect(bar.getByTestId('agent-state')).toHaveText('Needs you');
    await expect.poll(() => row(own), `the bar at ${width} px`).toEqual([32, 0, 0, false]);
    await agent.say(state('idle'));
    await bar.getByTestId('tab-more').click();
    await expect(own.getByTestId('tab-more-panel')).toBeVisible();
    await expect(own.getByRole('button', { name: 'Show both' })).toHaveCount(0);
    await own.keyboard.press('Escape');
  }
});

for (const guest of [false, true]) {
  test(`on a phone ${guest ? "a guest's" : "the owner's"} own tab with long names has the control in one row`, async ({ page, context }) => {
    await setGlobalHooks(['own-tab', 'lem-shell']);
    await tabRt('reset');
    if (guest) await guestOf(context);
    await tabRt('me-names', {
      resource_label: 'production-database-maintenance-shell',
      account_name: 'Bartholomew Fitzgerald-Wolcott',
      ...(guest ? { role: 'terminal.typist', owner_name: 'Alexandria Montgomery-Featherstonehaugh' } : {}),
    });
    await agent.session();
    await agent.say(...STORY, state('waiting', { waiting_for: 'input' }));
    await signIn(page, guest ? 'u2' : 'u1');
    const own = await shellAt(context, RES.termA, '/__lem/tab/start', guest ? U2 : U1);
    await live(own);
    for (const width of [390, 320]) {
      await own.setViewportSize({ width, height: 720 });
      await expect(own.getByTestId('agent-switch')).toBeVisible();
      await expect.poll(() => row(own), `the bar at ${width} px`).toEqual([32, 0, 0, false]);
      const m = await measureBar(own, ['tab-account']);
      expect(m.parts['tab-account']?.width, `the account at ${width} px`).toBeGreaterThanOrEqual(ACCOUNT_FLOOR);
    }
  });
}
