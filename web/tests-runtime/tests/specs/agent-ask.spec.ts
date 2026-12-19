// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The question about the Claude Code plugin: chosen from a terminal pane's menu, it shows the
// file and the lines that would change, and only a person's press adds them. What the engine
// writes, and whom it answers, is tested in internal/agentsetup and internal/engine.

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { STORY, agent, layoutButton, state, terminal, view } from '../lib/agent.ts';
import { shell } from '../lib/local-link.ts';
import { addTerminals, resetTerminals, showWorkspace, storeWorkspaces } from '../lib/panes.ts';
import { HOST_API, RES, activateFrame, hostLog, paneHead, resourceFrame, signIn } from '../lib/rt.ts';
import { FOLDER, FRESH, SETTINGS, asked, box, digest, installPlan, menu, openAsk, press, removePlan, settled, setup, yes } from '../lib/setup.ts';

test.afterEach(() => setup(null));

test('the plugin is shown, added on a press and only then, and the keys go back to the terminal', async ({ page }) => {
  await setup(FRESH);
  const t0 = Date.now();
  const f = await shell(page);
  await openAsk(page, f);
  await expect(box(f).locator('.lem-ask-lines > div')).toHaveText([
    '  "extraKnownMarketplaces": {', '+   "lem": {', '+     "source": {', '+       "source": "directory",', `+       "path": "${FOLDER}"`, '+     }', '+   }', '  }',
    '  "enabledPlugins": {', '+   "lem-agent@lem": true', '  }',
  ]);
  await expect(box(f)).toContainText(`In ${SETTINGS}`);
  await expect(box(f)).toContainText(`The plugin goes into ${FOLDER}`);
  // Typing here, or a file dropped here, reaches no program.
  await page.keyboard.type('xyz');
  await f.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File(['one'], 'notes.txt'));
    for (const k of ['dragover', 'drop']) document.querySelector('.lem-ask')?.dispatchEvent(new DragEvent(k, { dataTransfer: dt, bubbles: true, cancelable: true }));
  });
  expect(await asked(t0)).toEqual(['state', 'state', 'plan-install']);
  await yes(page, f, 'Add');
  await expect(box(f)).toContainText('claude --continue');
  expect(await asked(t0)).toEqual(['state', 'state', 'plan-install', 'install a']);
  await press(f, 'Close').click();
  await expect(box(f)).toBeHidden();
  await page.keyboard.type('z');
  const typed = async () => (await hostLog('stdin')).filter((l) => l.at >= t0 && l['terminal'] === RES.termA.id).map((l) => String(l['data'])).join('');
  await expect.poll(typed).toBe('z');
  expect((await hostLog('file')).filter((l) => l.at >= t0)).toEqual([]);
});

test('Cancel and Esc write nothing', async ({ page }) => {
  await setup(FRESH);
  const f = await shell(page);
  const t0 = Date.now();
  await openAsk(page, f);
  await press(f, 'Cancel').click();
  await expect(box(f)).toBeHidden();
  await openAsk(page, f);
  await expect(press(f, 'Add')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(box(f)).toBeHidden();
  expect((await asked(t0)).filter((a) => a.startsWith('install'))).toEqual([]);
});

for (const [name, answers] of [
  ['Claude Code is not there', { state: { state: 'no_claude' } }],
  ['the engine does not offer it', null],
] as const) {
  test(`the menu has no entry where ${name}`, async ({ page }) => {
    await setup(answers);
    const t0 = Date.now();
    await shell(page);
    if (answers !== null) await expect.poll(() => asked(t0)).toEqual(['state']);
    const entry = await menu(page);
    await expect(page.getByRole('menuitem', { name: 'Files' })).toBeVisible();
    await expect(entry).toHaveCount(0);
  });
}

test('a scripted click and a key held down add nothing', async ({ page }) => {
  await setup(FRESH);
  const f = await shell(page);
  const t0 = Date.now();
  await openAsk(page, f);
  await settled(page, f, 'Add');
  await press(f, 'Add').evaluate((b: HTMLButtonElement) => {
    b.click();
    b.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    b.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  // Held since before the button had the keys: its repeats press nothing.
  await page.keyboard.down('Enter');
  await press(f, 'Add').focus();
  for (let i = 0; i < 3; i++) await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  await page.waitForTimeout(300);
  await expect(press(f, 'Add')).toBeEnabled();
  expect((await asked(t0)).filter((a) => a.startsWith('install'))).toEqual([]);
  // And let go, then pressed, it is a yes.
  await page.keyboard.press('Enter');
  await expect(box(f)).toContainText('Added. New Claude Code sessions');
});

test('presses going on from the button before count for nothing in the first half second', async ({ page }) => {
  await setup({ ...FRESH, state: { state: 'outdated' }, 'plan-install': { state: 'outdated', plan: installPlan() } });
  const f = await shell(page);
  const t0 = Date.now();
  // Where the button comes; then again, pressed there from its first moment.
  await openAsk(page, f);
  await press(f, 'Update…').click();
  const at = await press(f, 'Update').boundingBox();
  if (at === null) throw new Error('no button');
  await press(f, 'Cancel').click();
  await openAsk(page, f);
  await f.evaluate(() => {
    const w = window as unknown as { seen: { shown: number; presses: number[] } };
    w.seen = { shown: 0, presses: [] };
    const find = () => [...document.querySelectorAll('.lem-ask button')].find((b) => b.textContent === 'Update');
    new MutationObserver(() => {
      if (w.seen.shown === 0 && find() !== undefined) w.seen.shown = performance.now();
    }).observe(document.querySelector('.lem-ask') as Node, { childList: true, subtree: true });
    document.addEventListener('pointerdown', (e) => {
      if (e.target === find()) w.seen.presses.push(performance.now());
    }, true);
  });
  await press(f, 'Update…').click();
  await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
  await expect(async () => {
    await page.mouse.down();
    await page.mouse.up();
    expect((await asked(t0)).filter((a) => a.startsWith('install'))).toEqual(['install a']);
  }).toPass({ intervals: [20], timeout: 10000 });
  const { shown, presses } = await f.evaluate(() => (window as unknown as { seen: { shown: number; presses: number[] } }).seen);
  expect((presses[0] ?? Infinity) - shown, 'no press came in its first moment').toBeLessThan(450);
  expect((presses.at(-1) ?? 0) - shown, 'a press in its first moment counted').toBeGreaterThanOrEqual(495);
});

test('a press made before the question is on the screen, or while it is out of sight, is no yes', async ({ page }) => {
  await setup({ ...FRESH, state: { state: 'outdated' }, 'plan-install': { state: 'outdated', plan: installPlan() } });
  const f = await shell(page);
  const t0 = Date.now();
  const installs = async () => (await asked(t0)).filter((a) => a.startsWith('install'));
  await openAsk(page, f);
  await press(f, 'Update…').click();
  const at = await press(f, 'Update').boundingBox();
  if (at === null) throw new Error('no button');
  await press(f, 'Cancel').click();
  await openAsk(page, f);
  // The page is busy from the moment the button is there, as under much output: nothing is drawn,
  // and the press waits.
  await f.evaluate(() => {
    const w = window as unknown as { pressed: number };
    w.pressed = 0;
    document.addEventListener('click', (e) => {
      if ((e.target as Element).textContent === 'Update') w.pressed++;
    }, true);
    const seen = new MutationObserver(() => {
      if (![...document.querySelectorAll('.lem-ask button')].some((b) => b.textContent === 'Update')) return;
      seen.disconnect();
      const until = performance.now() + 1200;
      while (performance.now() < until);
    });
    seen.observe(document.querySelector('.lem-ask') as Node, { childList: true, subtree: true });
  });
  await press(f, 'Update…').click();
  await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
  // Pressed until one lands on the button: that one waited.
  await expect(async () => {
    await page.mouse.down();
    await page.mouse.up();
    expect(await f.evaluate(() => (window as unknown as { pressed: number }).pressed)).toBeGreaterThan(0);
  }).toPass({ intervals: [20], timeout: 10000 });
  await page.waitForTimeout(200);
  expect(await installs()).toEqual([]);

  const see = (state: string) =>
    f.evaluate((v) => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => v });
      document.dispatchEvent(new Event('visibilitychange'));
    }, state);
  await settled(page, f, 'Update');
  await see('hidden');
  await press(f, 'Update').click();
  await see('visible');
  await press(f, 'Update').click();
  await page.waitForTimeout(200);
  expect(await installs()).toEqual([]);
  await yes(page, f, 'Update');
  await expect(box(f)).toContainText('Updated.');
  expect(await installs()).toEqual(['install a']);
});

test('once the yes is sent the dialog stays for the answer', async ({ page }) => {
  await setup({ ...FRESH, install: { ...FRESH.install, wait: 1500 } });
  const f = await shell(page);
  await openAsk(page, f);
  await yes(page, f, 'Add');
  await expect(press(f, 'Cancel')).toBeDisabled();
  await expect(press(f, 'Add')).toBeDisabled();
  for (let i = 0; i < 3; i++) await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  await expect(box(f)).toBeVisible();
  await expect(box(f)).toContainText('Added.');
  await page.keyboard.press('Escape');
  await expect(box(f)).toBeHidden();
});

test('a connection that drops on the way says so, and shows what is there once it is back', async ({ page }) => {
  await setup({ ...FRESH, install: { ...FRESH.install, wait: 60000 } });
  const f = await shell(page);
  await openAsk(page, f);
  await yes(page, f, 'Add');
  await setup({ ...FRESH, state: { state: 'installed', wait: 1000 } });
  expect((await fetch(`${HOST_API}/restart?do=cut`)).status).toBe(204);
  await expect(box(f)).toContainText('the change may have been made', { timeout: 60000 });
  await expect(box(f)).toContainText('It is installed.', { timeout: 60000 });
  await expect(press(f, 'Close')).toBeEnabled();
});

test('the words change in one live region, which describes the dialog', async ({ page }) => {
  await setup(FRESH);
  const f = await shell(page);
  await openAsk(page, f);
  await expect(press(f, 'Add')).toBeVisible();
  const live = await box(f).getByRole('status').elementHandle();
  expect(await box(f).getAttribute('aria-describedby')).toBe(await live?.getAttribute('id'));
  await yes(page, f, 'Add');
  await expect(box(f)).toContainText('Added.');
  expect(await live?.evaluate((e) => e.isConnected && (e.textContent ?? '').startsWith('Added.'))).toBe(true);
});

for (const how of ['an answer that comes late', 'the end of the offer']) {
  test(`${how} takes no keys from another terminal`, async ({ page }) => {
    const late = how.startsWith('an answer');
    await setup({ ...FRESH, install: { ...FRESH.install, wait: late ? 1500 : 60000 } });
    await page.setViewportSize({ width: 2000, height: 1200 });
    await signIn(page, 'u1', '/workspace');
    const [termB] = await addTerminals(page, 1);
    if (termB === undefined) throw new Error('no terminal');
    try {
      await storeWorkspaces(page, [[RES.termA, termB]]);
      await page.reload();
      await showWorkspace(page, 0);
      const a = await resourceFrame(page, RES.termA);
      const b = await resourceFrame(page, termB);
      await expect(a.locator('.lem-test-rows')).toContainText('$');
      await expect(b.locator('.lem-test-rows')).toContainText('$');
      await activateFrame(page, a);
      await openAsk(page, a);
      await yes(page, a, 'Add');
      await activateFrame(page, b);
      await a.evaluate(() => {
        const w = window as unknown as { took: number };
        w.took = 0;
        window.addEventListener('focus', () => w.took++);
      });
      if (late) {
        await expect(box(a)).toContainText('Added.');
      } else {
        // Both terminals connect again, the first with nothing more to ask about.
        await setup(null);
        expect((await fetch(`${HOST_API}/restart?do=cut`)).status).toBe(204);
        await expect(box(a)).toBeHidden({ timeout: 60000 });
      }
      // Whatever takes focus late has done so by then.
      await page.waitForTimeout(300);
      expect(await a.evaluate(() => [(window as unknown as { took: number }).took, document.hasFocus()])).toEqual([0, false]);
      const t0 = Date.now();
      const typed = async () => (await hostLog('stdin')).filter((l) => l.at >= t0 && l['terminal'] === termB.id).map((l) => String(l['data'])).join('');
      await page.keyboard.type('abc');
      await expect.poll(typed).toBe('abc');
    } finally {
      await resetTerminals(page);
    }
  });
}

test('opened and closed while an agent asks in the terminal, it never gives the terminal the keys', async ({ page }) => {
  await agent.on();
  try {
    await setup(FRESH);
    const f = await shell(page);
    const t0 = Date.now();
    const typed = async () => (await hostLog('stdin')).filter((l) => l.at >= t0 && l['terminal'] === RES.termA.id).map((l) => String(l['data'])).join('');
    const inTerminal = () => f.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea') ?? false);
    const layout = () => f.evaluate(() => document.body.dataset['agent'] ?? 'none');
    const waiting = state('waiting', { waiting_for: 'permission' });
    await agent.session();
    await agent.say(...STORY);
    await layoutButton(f, 'Agent').click();
    await agent.say(waiting);
    await expect.poll(layout).toBe('asking');
    // The user's press gives the terminal the keys, and the question opens over it; behind it the
    // agent goes on and asks anew, which holds the keys again.
    await f.locator('.xterm').click();
    expect(await inTerminal()).toBe(true);
    await openAsk(page, f);
    await settled(page, f, 'Add');
    await agent.say(state('busy'));
    await expect.poll(layout).toBe('agent');
    await agent.say(waiting);
    await expect.poll(layout).toBe('asking');
    for (const leave of [() => page.keyboard.press('Escape'), () => press(f, 'Cancel').click()]) {
      await expect(press(f, 'Add')).toBeEnabled();
      await page.keyboard.type('y');
      await leave();
      await expect(box(f)).toBeHidden();
      expect(await inTerminal(), 'the terminal was given the keys').toBe(false);
      await page.keyboard.type('y');
      await page.keyboard.press('Enter');
      await openAsk(page, f);
    }
    // The dialog's own keys and presses still work, and are the dialog's.
    await yes(page, f, 'Add');
    await expect(box(f)).toContainText('Added.');
    await press(f, 'Close').click();
    await page.waitForTimeout(300);
    expect(await typed(), 'a key meant for the question answered the agent').toBe('');
    await f.locator('.xterm').click();
    await page.keyboard.type('1');
    await expect.poll(typed).toBe('1');
  } finally {
    await agent.off();
  }
});

test('settings that changed meanwhile are shown again, and need another yes', async ({ page }) => {
  await setup({
    ...FRESH,
    'plan-install': [FRESH['plan-install'], { state: 'not_installed', plan: installPlan({ target: '/home/rt/dotfiles/claude.json', digest: digest('c') }) }],
    install: [{ state: 'not_installed', error: 'changed' }, FRESH.install],
  });
  const f = await shell(page);
  const t0 = Date.now();
  await openAsk(page, f);
  await yes(page, f, 'Add');
  await expect(box(f)).toContainText('Something changed meanwhile');
  await expect(box(f)).toContainText('a link to /home/rt/dotfiles/claude.json');
  await page.waitForTimeout(600);
  expect(await asked(t0)).toEqual(['state', 'plan-install', 'install a', 'plan-install']);
  await yes(page, f, 'Add');
  await expect(box(f)).toContainText('Added. New Claude Code sessions');
  expect((await asked(t0)).at(-1)).toBe('install c');
});

test('what is there can be updated, turned on and removed, each shown first', async ({ page }) => {
  await setup({
    // The first answers the page's own ask, when the terminal opens.
    state: [{ state: 'outdated' }, { state: 'outdated' }, { state: 'broken', why: 'off' }, { state: 'installed' }],
    'plan-install': [
      { state: 'outdated', plan: installPlan({ changes: [] }) },
      { state: 'broken', why: 'off', plan: installPlan({ changes: [{ path: ['enabledPlugins', 'lem-agent@lem'], old: false, new: true }] }) },
    ],
    'plan-remove': { state: 'installed', plan: removePlan({ deletes: true }) },
    install: { state: 'installed' },
    remove: { state: 'not_installed' },
  });
  const f = await shell(page);
  await openAsk(page, f);
  await expect(box(f)).toContainText('another version of Lem Engine');
  await press(f, 'Update…').click();
  await expect(box(f)).toContainText('settings stay as they are');
  await yes(page, f, 'Update');
  await expect(box(f)).toContainText('Updated. New Claude Code sessions');
  await press(f, 'Close').click();

  await openAsk(page, f);
  await expect(box(f)).toContainText('switched off');
  await press(f, 'Turn on…').click();
  await expect(box(f).locator('.lem-ask-out')).toHaveText('-   "lem-agent@lem": false');
  await expect(box(f).locator('.lem-ask-in')).toHaveText('+   "lem-agent@lem": true');
  await press(f, 'Cancel').click();

  const t0 = Date.now();
  await openAsk(page, f);
  await press(f, 'Remove…').click();
  await expect(box(f)).toContainText('it goes too');
  await expect(box(f).locator('.lem-ask-in')).toHaveCount(0);
  await yes(page, f, 'Remove');
  await expect(box(f)).toContainText('Removed. New Claude Code sessions no longer');
  expect(await asked(t0)).toEqual(['state', 'plan-remove', 'remove b']);
});

test('a refusal is said in words, with nothing left to press but Close', async ({ page }) => {
  await setup(FRESH);
  const f = await shell(page);
  for (const [answer, words] of [
    [{ state: 'not_installed', error: 'old_claude' }, 'too old'],
    [{ state: 'broken', why: 'settings', error: 'settings_invalid' }, 'not plain JSON'],
    [{ state: 'not_installed', error: 'settings_unsafe' }, 'read-only'],
    [{ state: 'not_installed', error: 'conflict' }, 'something else called lem'],
    [{ reset: 'not_found' }, 'not available'],
    [{ state: 'not_installed', plan: installPlan({ digest: 'short' }) }, 'did not work'],
    [{ state: 'not_installed', plan: removePlan() }, 'did not work'],
  ] as const) {
    await setup({ ...FRESH, 'plan-install': answer });
    await openAsk(page, f);
    await expect(box(f)).toContainText(words);
    await expect(box(f).getByRole('button')).toHaveText(['Close']);
    await press(f, 'Close').click();
  }
});

test('paths and settings are text, whatever they hold', async ({ page }) => {
  const evil = '/home/rt/<img src=x onerror="window.hit=1">\u202e\u200b/x';
  await setup({
    ...FRESH,
    'plan-install': { state: 'not_installed', plan: installPlan({
      settings: evil, target: evil, folder: evil,
      changes: [{ path: [evil, evil], old: { [evil]: evil }, new: evil }],
    }) },
  });
  const f = await shell(page);
  await openAsk(page, f);
  await expect(box(f).locator('.lem-ask-lines')).toContainText('<img src=x');
  await expect(box(f).locator('img')).toHaveCount(0);
  expect(await f.evaluate(() => (window as unknown as { hit?: number }).hit)).toBeUndefined();
  const text = await box(f).evaluate((e) => e.textContent ?? '');
  expect(text).not.toMatch(/[\u202e\u200b]/);
  expect(text).toContain('\ufffd\ufffd/x');
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 320, height: 640 }, hasTouch: true, isMobile: true });

  test('a line that wraps goes on under its own text, clear of the marks', async ({ page }) => {
    // Spaces where the rows break, and what looks like a line of the question's own after them.
    const long = `/home/rt/${'deep/'.repeat(12)}${'x'.repeat(90)} ${'+   "lem": true '.repeat(12)}`;
    await setup({ ...FRESH, 'plan-install': { state: 'not_installed', plan: installPlan({
      changes: [
        { path: ['extraKnownMarketplaces', 'lem'], old: long, new: { source: { source: 'directory', path: long } } },
        { path: ['enabledPlugins', long], new: true },
      ],
    }) } });
    const f = await shell(page, { tap: true });
    await openAsk(page, f);
    await expect(press(f, 'Add')).toBeVisible();
    // For each line: the rows it takes, where its text begins, and where its later rows do.
    const lines = await box(f).locator('.lem-ask-lines > div').evaluateAll((rows) => rows.map((row) => {
      const text = row.firstChild as Text;
      const at = (i: number) => {
        const r = document.createRange();
        r.setStart(text, i);
        r.setEnd(text, i + 1);
        return r.getBoundingClientRect();
      };
      const first = at(0).top;
      const own = at(2 + text.data.slice(2).search(/\S/)).left;
      const later = [...text.data].map((_, i) => at(i)).filter((r) => r.width > 0 && r.top > first + 4).map((r) => r.left);
      return { wraps: later.length > 0, own, later: Math.min(...later), wide: row.scrollWidth > row.clientWidth };
    }));
    expect(lines.filter((l) => l.wraps).length).toBeGreaterThanOrEqual(3);
    for (const l of lines) {
      expect(l.wide, 'a line runs out of the box').toBe(false);
      if (l.wraps) expect(l.later, 'a wrapped line goes on left of its own text').toBeGreaterThanOrEqual(l.own - 1);
    }
  });
});

test.describe('with the switch in the pane\'s own bar', () => {
  // A phone's width and touch, without isMobile, which Firefox does not have.
  test.use({ viewport: { width: 390, height: 720 }, hasTouch: true });
  test.afterEach(() => agent.off());

  /** The agent view open on a phone, with the plugin not added yet. */
  async function begun(page: Page) {
    await setup(FRESH);
    await agent.on();
    await agent.session();
    await agent.say(...STORY);
    const f = await terminal(page);
    await activateFrame(page, f, { tap: true });
    await expect(view(f)).toBeVisible();
    const group = paneHead(page, RES.termA).getByRole('group', { name: 'Layout' });
    const t0 = Date.now();
    return {
      f,
      t0,
      group,
      layout: (name: string) => group.getByRole('button', { name }),
      typed: async () => (await hostLog('stdin')).filter((l) => l.at >= t0).map((l) => String(l['data'])).join(''),
      installs: async () => (await asked(t0)).filter((a) => a.startsWith('install')),
    };
  }

  for (const [to, from, how] of [['Terminal', 'Agent', 'Add'], ['Agent', 'Terminal', 'Cancel']] as const) {
    test(`${to} pressed there under the question gives the terminal no keys, then or at ${how}`, async ({ page }) => {
      const { f, group, layout, typed, installs } = await begun(page);
      const bars = async () => [await group.count(), (await f.locator('.lem-agent-bar').isVisible()) ? 1 : 0];
      if (from === 'Terminal') {
        await layout('Terminal').tap();
        await f.locator('.xterm').tap();
        await page.keyboard.type('k');
        await expect.poll(typed).toBe('k');
      }
      const before = await typed();

      await openAsk(page, f);
      await settled(page, f, 'Add');
      await layout(to).tap();
      await expect(layout(to)).toHaveAttribute('aria-pressed', 'true');
      await expect(box(f)).toBeVisible();
      expect(await bars()).toEqual([1, 0]);
      await page.keyboard.type('x');
      // As a browser may put it there by itself.
      await f.evaluate(() => {
        window.focus();
        (document.querySelector('.xterm-helper-textarea') as HTMLElement).focus();
      });
      await page.keyboard.type('y');
      expect(await installs()).toEqual([]);

      await press(f, how).tap();
      if (how === 'Add') {
        await expect(box(f)).toContainText('Added. New Claude Code sessions');
        await press(f, 'Close').tap();
      }
      await expect(box(f)).toBeHidden();
      await expect(view(f)).toBeVisible({ visible: to === 'Agent' });
      expect(await bars()).toEqual([1, 0]);
      await page.keyboard.type('z');
      // One that went through would be there before what is typed after a press on the grid.
      if (to === 'Agent') await layout('Terminal').tap();
      await f.locator('.xterm').tap();
      await page.keyboard.type('g');
      await expect.poll(typed).toBe(`${before}g`);
      expect(await installs()).toEqual(how === 'Add' ? ['install a'] : []);
    });
  }

  test('the agent begins to ask under the question: no key answers it before a press on the grid', async ({ page }) => {
    const { f, layout, typed, installs } = await begun(page);
    await openAsk(page, f);
    await settled(page, f, 'Add');
    await layout('Terminal').tap();
    await expect(layout('Terminal')).toHaveAttribute('aria-pressed', 'true');
    await agent.say(state('waiting', { waiting_for: 'permission' }));
    await expect(paneHead(page, RES.termA).getByTestId('agent-state')).toHaveText('Needs you');
    await page.keyboard.type('1');
    await expect(box(f)).toBeVisible();
    await press(f, 'Cancel').tap();
    await expect(box(f)).toBeHidden();
    await page.keyboard.type('2');
    await f.locator('.xterm').tap();
    await page.keyboard.type('g');
    await expect.poll(typed).toBe('g');
    expect(await installs()).toEqual([]);
  });

  test('the session ends under the question, which stays and still adds', async ({ page }) => {
    const { f, group, layout, typed, installs } = await begun(page);
    await openAsk(page, f);
    await settled(page, f, 'Add');
    await agent.session(null);
    await expect(paneHead(page, RES.termA).getByTestId('agent-state')).toHaveText('Ended');
    await page.keyboard.type('1');
    await expect(box(f)).toBeVisible();
    await press(f, 'Add').tap();
    await expect(box(f)).toContainText('Added. New Claude Code sessions');
    expect(await installs()).toEqual(['install a']);
    await press(f, 'Close').tap();
    await expect(box(f)).toBeHidden();
    // What was said can be read until Terminal is chosen, and the switch goes with it.
    await layout('Terminal').tap();
    await expect(group).toHaveCount(0);
    await f.locator('.xterm').tap();
    await page.keyboard.type('g');
    await expect.poll(typed).toBe('g');
  });
});
