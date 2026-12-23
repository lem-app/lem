// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Screenshots for design review, not a test: scripts/preview.sh screens-agent-panel. The panel of what
// the agent changed, on a phone and a desktop, in a dark and a light look.

import type { Frame } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, activateFrame, drawn, hostFile, paneItem, signIn } from '../lib/rt.ts';
import { SESSION, agent, layoutButton, result, says, showBoth, state, terminal, tool, user, type Event } from '../lib/agent.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');

const HERE = { ...SESSION, cwd: `${SESSION.cwd}/web` };
const OUT = './results/screens/preview';
const WIDTHS = (process.env.RT_PREVIEW_WIDTHS || '390,1280').split(',').map(Number);

test.beforeEach(async () => {
  await agent.on();
  await agent.can('send', 'queue', 'interrupt', 'decide');
});
test.afterEach(() => agent.off());

const change = (id: string, path: string, start: number, lines: string[]): Event[] => [
  tool(id, 'Edit', { file_path: `${HERE.cwd}/${path}`, old_string: 'a', new_string: 'b' }),
  result(id, 'ok', { patch: [{ oldStart: start, oldLines: 1, newStart: start, newLines: 1, lines }] }),
];
const some = (mark: string, n: number) => Array.from({ length: n }, (_, i) => `${mark}  step(${i});`);
const WORK = [
  user('u1', 'The login test fails about one run in ten. Find out why and fix it.'),
  ...['a', 'b', 'c', 'd'].flatMap((n) => [tool(`r${n}`, 'Read', { file_path: `${HERE.cwd}/tests/${n}.ts` }), result(`r${n}`, 'x')]),
  says('a1', "The test presses `Sign in` and then waits a fixed 200 ms. On a slow run the session cookie is not there yet. I'll wait for the response instead."),
  // wait-ok: the text of a change, nothing waits.
  ...change('e1', 'tests/login.spec.ts', 21, [" test('signs in', async ({ page }) => {", "   await page.goto('/login');", "-  await page.click('#sign-in');", '-  await page.waitForTimeout(200);', "+  const done = page.waitForResponse('/session');", "+  await page.click('#sign-in');", '+  await done;', "   await expect(page).toHaveURL('/home');", ' });']),
  ...change('e2', 'tests/helpers/session.ts', 4, [...some('-', 12), ...some('+', 31)]),
  ...change('e3', 'tests/logout.spec.ts', 9, [...some('-', 4), ...some('+', 8)]),
  tool('b1', 'Bash', { command: 'npm test' }), result('b1', '48 passed'),
  says('a2', 'The wait is now at `tests/login.spec.ts:23`, and all 48 pass. The times of 50 runs are in `tests/timings.csv`, and what is left to do in `docs/plan.md`.'),
  state('idle'),
];

// wait-ok: the text of a file, nothing waits.
const LOGIN = `import { expect, test } from '@playwright/test';
import { signIn } from './helpers/session';

test.beforeEach(async ({ page }) => {
  await page.goto('/');
});

test('shows the form', async ({ page }) => {
  await page.goto('/login');
  await expect(page.locator('form')).toBeVisible();
  await expect(page.locator('#sign-in')).toBeEnabled();
});

test('refuses a wrong password', async ({ page }) => {
  await page.goto('/login');
  await page.fill('#password', 'wrong');
  await page.click('#sign-in');
  await expect(page.locator('[role=alert]')).toBeVisible();
});

test('signs in', async ({ page }) => {
  await page.goto('/login');
  const done = page.waitForResponse('/session');
  await page.click('#sign-in');
  await done;
  await expect(page).toHaveURL('/home');
});

test('stays signed in', async ({ page }) => {
  await signIn(page);
  await page.reload();
  await expect(page).toHaveURL('/home');
});
`;
const TIMES = `Test,Runs,Failed,Median\n${['shows the form', 'refuses a wrong password', 'signs in', 'stays signed in', 'signs out'].map((n, i) => `${n},50,0,${310 + i * 47} ms`).join('\n')}\n`;
const PLAN = '# What is left\n\nThe sign-in tests wait for the response now. Two things are still to do:\n\n1. Use `signIn` in **every** test that needs a session.\n2. Take the fixed waits out of `tests/upload.spec.ts`.\n\n> Nothing here blocks the release.\n\n```sh\nnpm test -- --repeat-each 50\n```\n';

for (const w of WIDTHS) {
  const phone = w < 600;
  for (const theme of ['dark', 'light'] as const) {
    test.describe(`the panel, ${w} px, ${theme}`, () => {
      test.use({ viewport: { width: w, height: phone ? 780 : 800 }, deviceScaleFactor: 2, hasTouch: phone, isMobile: phone, colorScheme: theme });
      test(`the panel at ${w} px, ${theme}`, async ({ page }) => {
        const shot = async (name: string) => {
          await drawn(page);
          await page.screenshot({ path: `${OUT}/panel-${w}-${theme}-${name}.png` });
        };
        const panel = (f: Frame) => f.locator('.lem-agent-panel');
        const press = (f: Frame, name: string | RegExp) => f.getByRole('button', { name, exact: typeof name === 'string' })[phone ? 'tap' : 'click']();
        await hostFile('web/tests/login.spec.ts', LOGIN);
        await hostFile('web/tests/timings.csv', TIMES);
        await hostFile('web/docs/plan.md', PLAN);
        for (const name of ['public/index.html', 'src/app.tsx', 'tests/helpers/session.ts', 'tests/home.png', 'tests/logout.spec.ts', 'tests/signup.spec.ts', 'package.json', 'playwright.config.ts', 'README.md', 'tsconfig.json', '.env']) await hostFile(`web/${name}`, '');
        await signIn(page);
        await page.evaluate((t) => localStorage.setItem('lem.terminal.look.v1', JSON.stringify({ theme: t === 'light' ? 'lem-light' : 'lem-dark', agent: { theme: t === 'light' ? 'app' : 'terminal', size: 14, mono: false } })), theme);
        await agent.session(HERE);
        await agent.say(user('u0', 'What does this project do?'), says('a0', 'It is the web shop: a React front end in `src`, with its end-to-end tests in `tests`.'), state('idle'));
        const f = await terminal(page);
        await activateFrame(page, f, { tap: phone });
        if (!phone) await layoutButton(f, 'Agent').click();
        await paneItem(page, RES.termA, 'Files');
        await expect(panel(f).getByRole('treeitem')).toHaveCount(8);
        await shot('none');
        await press(f, 'Edited in this session');
        await expect(panel(f)).toContainText('Nothing edited yet');
        await shot('empty');
        await press(f, 'Close files');

        await agent.session({ ...HERE, id: 'f3ffd625-0000-4000-8000-000000000001' });
        await agent.say(...WORK);
        await expect(f.locator('.lem-agent-end-said')).toHaveText('3 files changed+42−18');
        await press(f, /^Edited 3 files/);
        await shot('row');
        await press(f, 'Review');
        await expect(panel(f).locator('.lem-agent-panel-file')).toHaveCount(3);
        await shot('edits');
        await paneItem(page, RES.termA, 'Files');
        await expect(panel(f)).toContainText('Edited in this session');
        await shot('session');
        await press(f, 'Close files');
        await press(f, 'tests/login.spec.ts');
        await expect(panel(f).getByRole('heading')).toHaveText('tests/login.spec.ts');
        await shot('diff');
        const line = (text: string) => panel(f).getByRole('option').filter({ hasText: text })[phone ? 'tap' : 'click']();
        await line('const done');
        await shot('comment');
        await line('await done;');
        await shot('lines');
        await press(f, 'Back to Edited in this reply');
        await shot('back');
        await press(f, 'Open tests/login.spec.ts');
        await expect(panel(f).locator('.lem-viewer-text')).toContainText('stays signed in');
        await press(f, 'Close files');
        await shot('talk');
        await paneItem(page, RES.termA, 'Files');
        await press(f, 'Back to Edited in this reply');
        await press(f, 'All files');
        const node = (name: string) => panel(f).getByRole('treeitem').filter({ hasText: name })[phone ? 'tap' : 'click']();
        await node('tests');
        await expect(panel(f).getByRole('treeitem')).toHaveCount(14);
        await shot('files');
        await node('login.spec.ts');
        await expect(panel(f).locator('.lem-viewer-text')).toContainText('stays signed in');
        await press(f, 'Back to All files');
        await shot('files-back');
        await press(f, 'Close files');
        const path = (text: string) => f.getByRole('link', { name: text, exact: true })[phone ? 'tap' : 'click']();
        await path('tests/login.spec.ts:23');
        await expect(panel(f).locator('.lem-viewer-text')).toContainText('stays signed in');
        await shot('file');
        const at = async (n: number) => {
          const b = (await panel(f).locator('.lem-viewer-nums').boundingBox())!;
          const [x, y] = [b.x + 120, b.y + 8 + ((b.height - 16) / 33) * (n - 0.5)];
          await (phone ? page.touchscreen.tap(x, y) : page.mouse.click(x, y));
        };
        await f.locator('.lem-box-field').fill('');
        await at(23);
        await at(25);
        await shot('file-lines');
        await f.locator('.lem-box-field').fill('');
        await panel(f).getByRole('heading').getByRole('button')[phone ? 'tap' : 'click']();
        await expect(panel(f).getByRole('menuitem')).toHaveCount(3);
        await shot('menu');
        await page.keyboard.press('Escape');
        await press(f, 'Close files');
        await path('tests/timings.csv');
        await expect(panel(f).getByRole('table')).toBeVisible();
        await shot('table');
        await press(f, 'Close files');
        await path('docs/plan.md');
        await expect(panel(f).getByRole('heading', { name: 'What is left' })).toBeVisible();
        await shot('document');
        await agent.say(tool('b2', 'Bash', { command: 'npm run migrate -- --env staging' }),
          { kind: 'approval', id: 'p', at: 1, tool: 'b2', name: 'Bash', input: { command: 'npm run migrate -- --env staging' }, reason: '', state: 'open', choices: ['allow', 'deny'] }, state('waiting', { waiting_for: 'permission' }));
        await expect(f.locator('.lem-agent-decide')).toBeVisible();
        await shot('asked');
        if (phone) return;
        await agent.say({ kind: 'approval', id: 'p', at: 1, tool: 'b2', name: 'Bash', input: {}, reason: '', state: 'denied', choices: [] }, result('b2', '', { state: 'refused' }), state('idle'));
        await showBoth(f);
        await shot('both');
        await layoutButton(f, 'Agent').click();
        await page.setViewportSize({ width: 860, height: 700 });
        await shot('covers');
      });
    });
  }
}
