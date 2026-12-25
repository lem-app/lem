// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Screenshots for design review, not a test: scripts/preview.sh screens-agent-view. The agent
// view on phones and a desktop, in a dark and a light look.

import { expect, test } from '../lib/fixtures.ts';
import { D, activateFrame, drawn, fullScreen, hostPrint, nameOn, paneHead, phoneMore, RES, resourceFrame, signIn, splitOpen, paneMenu, menusSettled } from '../lib/rt.ts';
import { STORY, agent, edited, layoutButton, live, result, says, sent, state, terminal, tool, units, user, view, showBoth } from '../lib/agent.ts';
import { openAsViewer } from '../lib/viewer.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');

const OUT = './results/screens/preview';
const WIDTHS = (process.env.RT_PREVIEW_WIDTHS || '320,390,1280').split(',').map(Number);

test.beforeEach(async () => {
  await agent.on();
  await agent.can('send', 'queue', 'interrupt');
});
test.afterEach(() => agent.off());

for (const w of WIDTHS) {
  const phone = w < 600;
  for (const theme of ['dark', 'light']) {
    test.describe(`${w} px, ${theme}`, () => {
      test.use({ viewport: { width: w, height: phone ? 720 : 800 }, deviceScaleFactor: phone ? 2 : 1, hasTouch: phone, isMobile: phone, colorScheme: theme as 'dark' | 'light' });
      test(`the agent view at ${w} px, ${theme}`, async ({ page }) => {
        const shot = (name: string) => page.screenshot({ path: `${OUT}/agent-${w}-${theme}-${name}.png` });
        await signIn(page);
        await page.evaluate((t) => localStorage.setItem('lem.terminal.look.v1', JSON.stringify({ theme: t === 'light' ? 'lem-light' : 'lem-dark' })), theme);
        await agent.session();
        await agent.say(...STORY);
        const f = await terminal(page);
        await activateFrame(page, f, { tap: phone });
        if (!phone) {
          await shot('terminal');
          await showBoth(f);
          await expect(view(f)).toBeVisible();
          await page.waitForTimeout(400);
          await shot('both');
          await layoutButton(f, 'Agent').click();
        }
        await expect(units(f).last()).toContainText('The login test passes');
        if (phone) {
          await paneMenu(page, RES.termA);
          await shot('menu');
          await page.keyboard.press('Escape');
          await menusSettled(page);
          await activateFrame(page, f, { tap: true });
        } else {
          await fullScreen(page, RES.termA);
          await expect(page.getByTestId('full-bar')).toBeVisible();
          await drawn(page);
          await shot('full');
          await page.getByTestId('exit-full').click();
          await expect(paneHead(page, RES.termA)).toBeVisible();
        }
        await units(f).filter({ hasText: 'Edited 1 file' }).locator('.lem-agent-line').click();
        await units(f).getByRole('button', { name: 'Ran npm test -- login' }).click();
        await page.waitForTimeout(300);
        await shot('agent');
        // At work, with nothing written yet: the mark at the foot.
        await agent.say(sent('w1', 'Run the tests again'), state('busy'));
        await expect(f.locator('.lem-agent-working')).toBeVisible();
        // At the end, where the mark is: column-reverse, so the end is 0.
        await f.locator('.lem-agent-scroll').evaluate((e) => (e.scrollTop = 0));
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await drawn(page);
        await shot('working');
        await page.emulateMedia({ reducedMotion: 'no-preference' });
        await agent.say(
          { kind: 'question', id: 'q', at: 1, tool: 'x', state: 'open', questions: [{ question: 'Which database should the test use?', header: 'Database', multi: false, options: [{ label: 'SQLite', description: 'In memory, gone after each test' }, { label: 'Postgres', description: 'The one in compose.yaml' }] }] },
          { kind: 'approval', id: 'p', at: 1, tool: 'y', name: 'Bash', input: { command: 'npm test -- login --runInBand --reporter=verbose', description: 'Run the login tests' }, reason: '', state: 'open', choices: ['allow', 'deny'] },
          state('waiting', { waiting_for: 'permission' }),
        );
        await page.waitForTimeout(300);
        await shot('open');
        await units(f).first().scrollIntoViewIfNeeded();
        await agent.say(says('n1', 'One more thing.'), says('n2', 'And another.'));
        await page.waitForTimeout(300);
        await shot('scrolled');
        await agent.session();
        await agent.say(...STORY, state('waiting', { waiting_for: 'dialog' }));
        await hostPrint(RES.termA, '\r\n Do you trust the files in this folder?\r\n\r\n > 1. Yes\r\n   2. No\r\n');
        await page.waitForTimeout(900);
        await shot('asking');
      });
    });
  }
}

for (const w of WIDTHS) {
  const phone = w < 600;
  test.describe(`a guest who may type, ${w} px`, () => {
    test.use({ viewport: { width: w, height: phone ? 720 : 800 }, deviceScaleFactor: phone ? 2 : 1, hasTouch: phone, isMobile: phone });
    test(`a guest who may type at ${w} px, after a reload`, async ({ page }) => {
      await agent.session();
      await agent.say(...STORY, sent('w1', 'Run the tests again'));
      await openAsViewer(page, { typist: true });
      await page.reload();
      const f = await resourceFrame(page, RES.termA);
      await activateFrame(page, f, { tap: phone });
      if (!phone) await layoutButton(f, 'Agent').click();
      await expect(units(f).last()).toContainText('Run the tests again');
      await drawn(page);
      await page.screenshot({ path: `${OUT}/agent-${w}-guest.png` });
    });
  });
}

// At work, back at its end, and with the work opened.
const WORK = [
  user('u1', 'The login test fails about one run in ten. Find out why and fix it.'),
  ...['login.spec.ts', 'session.ts', 'login.ts', 'cookies.ts'].flatMap((n, i) => [tool(`r${i}`, 'Read', { file_path: `/home/rt/dev/api/tests/${n}` }), result(`r${i}`, 'export …')]),
  tool('g1', 'Grep', { pattern: 'pause' }), result('g1', 'login.spec.ts:24'),
  tool('g2', 'Glob', { pattern: 'tests/**/*.spec.ts' }), result('g2', '12 files'),
  says('a1', "The test presses `Sign in` and then waits a fixed 200 ms. On a slow run the session cookie is not there yet. I'll wait for the response instead."),
  ...edited('e1', 'tests/login.spec.ts', ['-  await pause(200);', '+  await signedIn;', '+  await page.reload();']),
  ...edited('e2', 'tests/helpers/session.ts', ['+export const signedIn = (p) => p.waitForResponse(LOGIN);']),
  tool('b1', 'Bash', { command: 'npm test' }), result('b1', '1 of 48 failed\n  logout.spec.ts:12', { state: 'failed' }),
  ...edited('e3', 'tests/logout.spec.ts', ['-  await pause(200);', '+  await signedIn;']),
  tool('b2', 'Bash', { command: 'npm test -- logout' }), result('b2', '6 passed'),
  tool('b3', 'Bash', { command: 'npm test' }), result('b3', '48 passed'),
  says('a2', 'One other test relied on the old delay. I gave it the same wait, and all 48 pass now.'),
];

for (const w of WIDTHS) {
  const phone = w < 600;
  for (const theme of ['dark', 'light'] as const) {
    test.describe(`quiet work, ${w} px, ${theme}`, () => {
      test.use({ viewport: { width: w, height: phone ? 780 : 800 }, deviceScaleFactor: 2, hasTouch: phone, isMobile: phone, colorScheme: theme });
      test(`quiet work at ${w} px, ${theme}`, async ({ page }) => {
        const shot = async (name: string) => {
          await drawn(page);
          await page.screenshot({ path: `${OUT}/quiet-${w}-${theme}-${name}.png` });
        };
        await signIn(page);
        await page.evaluate((t) => localStorage.setItem('lem.terminal.look.v1', JSON.stringify({ theme: t === 'light' ? 'lem-light' : 'lem-dark' })), theme);
        await agent.session();
        await agent.say(...WORK, state('idle'));
        const f = await terminal(page);
        await activateFrame(page, f, { tap: phone });
        if (!phone) await layoutButton(f, 'Agent').click();
        await expect(f.locator('.lem-agent-end-said')).toHaveText('3 files changed+4−2');
        await shot('done');
        await agent.say(user('u2', 'Good. Run it 50 times to be sure.'), tool('b4', 'Bash', { command: 'npm test -- --repeat 50' }, { at: Date.now() - 42_000 }), state('busy'));
        await page.reload();
        const g = await terminal(page);
        await expect(live(g)).toContainText('Running npm test -- --repeat 50');
        await shot('working');
        await units(g).filter({ hasText: 'Edited 3 files' }).getByRole('button').first().click();
        await units(g).getByRole('button', { name: 'npm test Failed' }).click();
        await shot('open');
      });
    });
  }
}

for (const w of WIDTHS) {
  const phone = w < 600;
  for (const theme of ['dark', 'light'] as const) {
    test.describe(`come back, ${w} px, ${theme}`, () => {
      test.use({ viewport: { width: w, height: phone ? 780 : 800 }, deviceScaleFactor: 2, hasTouch: phone, isMobile: phone, colorScheme: theme });
      test(`come back at ${w} px, ${theme}`, async ({ page }) => {
        const seen = WORK.findIndex((e) => e['id'] === 'a1') + 1;
        await signIn(page);
        await page.evaluate((t) => localStorage.setItem('lem.terminal.look.v1', JSON.stringify({ theme: t === 'light' ? 'lem-light' : 'lem-dark', agent: { theme: t === 'light' ? 'app' : 'terminal' } })), theme);
        await agent.can('send', 'queue', 'interrupt');
        await agent.session();
        await agent.say(...WORK.slice(0, seen));
        const f = await terminal(page);
        await activateFrame(page, f, { tap: phone });
        if (!phone) await layoutButton(f, 'Agent').click();
        await expect(units(f).last()).toContainText('The test presses');
        await f.locator('.lem-box-field').fill('Then run it 50 times, and');
        const from = page.url();
        await page.goto('about:blank');
        await agent.say(...WORK.slice(seen), state('idle'));
        await page.goto(from);
        const g = await terminal(page);
        await expect(g.getByRole('separator', { name: 'New' })).toBeVisible();
        await expect(g.locator('.lem-box-field')).toHaveValue('Then run it 50 times, and');
        await drawn(page);
        await page.screenshot({ path: `${OUT}/back-${w}-${theme}.png` });
      });
    });
  }
}

test.describe('the header row without an agent', () => {
  for (const w of WIDTHS) {
    test(`a terminal and an app at ${w} px, and the menu`, async ({ page }) => {
      const phone = w < 600;
      const shot = (name: string) => page.screenshot({ path: `${OUT}/header-${w}-${name}.png` });
      await page.setViewportSize({ width: 1280, height: 800 });
      await agent.session();
      await agent.say(...STORY);
      const f = await terminal(page);
      await splitOpen(page, RES.termA, RES.termB);
      const other = await resourceFrame(page, RES.termB);
      await other.evaluate((d) => {
        window.parent.postMessage({ v: 1, t: 'title', s: 'vim notes.md' }, d);
        window.parent.postMessage({ v: 1, t: 'status', s: 'working' }, d);
      }, D);
      await splitOpen(page, RES.termB, RES.a1, { how: 'Split down' });
      await agent.say(state('waiting', { waiting_for: 'permission' }));
      await f.evaluate((d) => window.parent.postMessage({ v: 1, t: 'title', s: 'Fix the flaky login test' }, d), D);
      await page.setViewportSize({ width: w, height: phone ? 720 : 800 });
      await page.waitForTimeout(600); // wait-ok: screenshots only
      if (!phone) {
        await shot('panes');
        await paneMenu(page, RES.termA);
        await page.waitForTimeout(300); // wait-ok: screenshots only
        await shot('menu');
        await page.keyboard.press('Escape');
        await menusSettled(page);
        await paneHead(page, RES.termA).getByRole('button', { name: 'Zoom' }).click();
        await page.waitForTimeout(500); // wait-ok: screenshots only
        await shot('zoomed');
        return;
      }
      await shot('app');
      await phoneMore(page).click();
      await page.waitForTimeout(300); // wait-ok: screenshots only
      await shot('menu');
      await page.getByRole('menuitem', { name: 'Workspaces' }).click();
      await page.waitForTimeout(300); // wait-ok: screenshots only
      await shot('menu-workspaces');
      await page.keyboard.press('Escape');
      await page.keyboard.press('Escape');
      await page.waitForTimeout(500); // wait-ok: screenshots only
      for (const [r, name] of [[RES.termB, 'terminal'], [RES.termA, 'agent']] as const) {
        await phoneMore(page).click();
        await page.getByRole('menuitem', { name: new RegExp(`^${nameOn(r)}`) }).click();
        await expect(paneHead(page, r)).toBeVisible();
        await page.waitForTimeout(600); // wait-ok: screenshots only
        await shot(name);
      }
    });
  }
});

const TALK = [
  user('u1', 'Why does the login test fail about one run in ten?'),
  says('a1', "The test reads the page before the session cookie is written. Wait for the response instead:\n\n```ts\nconst signedIn = page.waitForResponse(LOGIN);\nawait page.getByRole('button', { name: 'Sign in' }).click();\nawait signedIn;\n```\n\nThe same wait belongs in `logout.spec.ts`."),
  user('u2', 'Do that in both.'),
  ...edited('e1', 'tests/login.spec.ts', ['-  await pause(200);', '+  await signedIn;']),
  says('a2', 'Both tests wait for the response now, and all 48 pass.'),
];

for (const w of WIDTHS) {
  const phone = w < 600;
  // Dark is the terminal's look: the view has none of its own.
  for (const [theme, look] of [['light', {}], ['dark', { theme: 'lem-dark', agent: { theme: 'terminal', size: 14, mono: false } }]] as const) {
    test.describe(`copy, ${w} px, ${theme}`, () => {
      test.use({ viewport: { width: w, height: phone ? 780 : 800 }, deviceScaleFactor: 2, hasTouch: phone, isMobile: phone });
      // A page each: after a screenshot Chromium may send the pointer's moves in a frame elsewhere.
      for (const name of phone ? ['rest', 'pressed'] : ['rest', 'message', 'code', 'pressed', 'code-pressed']) {
        test(`copy at ${w} px, ${theme}, ${name}`, async ({ page }) => {
          await signIn(page);
          await page.evaluate((kept) => localStorage.setItem('lem.terminal.look.v1', kept), JSON.stringify(look));
          await agent.session();
          await agent.say(...TALK, state('idle'));
          const f = await terminal(page);
          await activateFrame(page, f, { tap: phone });
          if (!phone) await layoutButton(f, 'Agent').click();
          await expect(units(f).last()).toContainText('all 48 pass');
          const answer = units(f).nth(1);
          const over = answer.locator(name.startsWith('code') ? '.lem-md-code' : ':scope');
          const copy = over.locator('> .lem-agent-copy');
          if (name === 'rest') await page.mouse.move(0, 0);
          else if (!phone) await over.hover();
          await drawn(page);
          if (name.endsWith('pressed')) {
            await (phone ? copy.tap() : copy.click());
            await expect(copy).toHaveAccessibleName('Copied');
          }
          await page.screenshot({ path: `${OUT}/copy-${w}-${theme}-${name}.png` });
        });
      }
    });
  }
}

for (const w of (process.env.RT_PREVIEW_WIDTHS || '768,1280').split(',').map(Number).filter((n) => n >= 768)) {
  for (const guest of [false, true]) {
    test(`full screen, More open, ${guest ? 'a guest' : 'the owner'}, ${w} px`, async ({ page }) => {
      await page.setViewportSize({ width: w, height: 800 });
      await agent.session();
      await agent.say(...STORY);
      if (guest) await openAsViewer(page, { typist: true });
      const f = guest ? await resourceFrame(page, RES.termA) : await terminal(page);
      await activateFrame(page, f);
      await fullScreen(page, RES.termA);
      await page.getByTestId('full-more').click();
      await expect(page.getByRole('menuitem', { name: 'Show both' })).toBeVisible();
      await drawn(page);
      await page.screenshot({ path: `${OUT}/full-more-${guest ? 'guest' : 'owner'}-${w}.png` });
    });
  }
}
