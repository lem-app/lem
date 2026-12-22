// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Screenshots for design review, not a test: scripts/preview.sh screens-agent-panel. The panel of what
// the agent changed, on a phone and a desktop, in a dark and a light look.

import type { Frame } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, activateFrame, drawn, paneItem, signIn } from '../lib/rt.ts';
import { SESSION, agent, layoutButton, result, says, showBoth, state, terminal, tool, user, type Event } from '../lib/agent.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');

const OUT = './results/screens/preview';
const WIDTHS = (process.env.RT_PREVIEW_WIDTHS || '390,1280').split(',').map(Number);

test.beforeEach(async () => {
  await agent.on();
  await agent.can('send', 'queue', 'interrupt', 'decide');
});
test.afterEach(() => agent.off());

const change = (id: string, path: string, start: number, lines: string[]): Event[] => [
  tool(id, 'Edit', { file_path: `${SESSION.cwd}/${path}`, old_string: 'a', new_string: 'b' }),
  result(id, 'ok', { patch: [{ oldStart: start, oldLines: 1, newStart: start, newLines: 1, lines }] }),
];
const some = (mark: string, n: number) => Array.from({ length: n }, (_, i) => `${mark}  step(${i});`);
const WORK = [
  user('u1', 'The login test fails about one run in ten. Find out why and fix it.'),
  ...['a', 'b', 'c', 'd'].flatMap((n) => [tool(`r${n}`, 'Read', { file_path: `${SESSION.cwd}/tests/${n}.ts` }), result(`r${n}`, 'x')]),
  says('a1', "The test presses `Sign in` and then waits a fixed 200 ms. On a slow run the session cookie is not there yet. I'll wait for the response instead."),
  // wait-ok: the text of a change, nothing waits.
  ...change('e1', 'tests/login.spec.ts', 21, [" test('signs in', async ({ page }) => {", "   await page.goto('/login');", "-  await page.click('#sign-in');", '-  await page.waitForTimeout(200);', "+  const done = page.waitForResponse('/session');", "+  await page.click('#sign-in');", '+  await done;', "   await expect(page).toHaveURL('/home');", ' });']),
  ...change('e2', 'tests/helpers/session.ts', 4, [...some('-', 12), ...some('+', 31)]),
  ...change('e3', 'tests/logout.spec.ts', 9, [...some('-', 4), ...some('+', 8)]),
  tool('b1', 'Bash', { command: 'npm test' }), result('b1', '48 passed'),
  says('a2', 'The wait is now in the test itself, and all 48 pass.'),
  state('idle'),
];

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
        await signIn(page);
        await page.evaluate((t) => localStorage.setItem('lem.terminal.look.v1', JSON.stringify({ theme: t === 'light' ? 'lem-light' : 'lem-dark', agent: { theme: t === 'light' ? 'app' : 'terminal', size: 14, mono: false } })), theme);
        await agent.session();
        await agent.say(user('u0', 'What does this project do?'), says('a0', 'It is the web shop: a React front end in `src`, with its end-to-end tests in `tests`.'), state('idle'));
        const f = await terminal(page);
        await activateFrame(page, f, { tap: phone });
        if (!phone) await layoutButton(f, 'Agent').click();
        await paneItem(page, RES.termA, 'Files');
        await expect(panel(f)).toContainText('Nothing edited yet');
        await shot('empty');
        await press(f, 'Close files');

        await agent.session({ ...SESSION, id: 'f3ffd625-0000-4000-8000-000000000001' });
        await agent.say(...WORK);
        await expect(f.locator('.lem-agent-end-said')).toHaveText('3 files changed+42−18');
        await press(f, /^Edited 3 files/);
        await shot('row');
        await press(f, 'Review');
        await expect(panel(f).locator('.lem-agent-panel-file')).toHaveCount(3);
        await shot('edits');
        await paneItem(page, RES.termA, 'Files');
        await expect(panel(f).getByRole('heading')).toContainText('Edited in this session');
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
