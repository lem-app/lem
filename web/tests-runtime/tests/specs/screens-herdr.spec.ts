// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Not a test: screenshots for review, run by scripts/preview.sh screens-herdr. A herdr of three
// sessions in one terminal: the choice in Settings, the list in each mode, and one opened that has
// not the focus.

import { STORY, agent, herdr, says, state, user, view } from '../lib/agent.ts';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, drawn, go, hostEveryPane, hostSessions, resourceFrame, setHooks, signIn, type HostSession } from '../lib/rt.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');
test.describe.configure({ timeout: 240_000 });

const OUT = './results/screens/preview';
const KEYS = ['a', 'b', 'c'].map((c) => c.repeat(16)) as [string, string, string];
const row = (title: string, folder: string, is: HostSession['state'], min: number): HostSession => ({ terminal: RES.termA.id, title, folder, state: is, since: Date.now() - min * 60_000 });

test.afterEach(async () => {
  await agent.off();
  await hostSessions(RES.termA, 'refuse');
  await hostSessions(RES.termB, 'refuse');
});

for (const [at, width, height] of [
  ['desktop', 1280, 800],
  ['phone', 390, 844],
] as const) {
  test(`herdr sessions on a ${at}`, async ({ page }) => {
    await agent.on();
    await herdr.begin([
      { key: KEYS[0], id: 's1', story: [user('u1', 'Add CSV export'), says('a1', 'The export writes one row an order.'), state('busy')] },
      { key: KEYS[1], id: 's2', story: STORY },
      { key: KEYS[2], id: 's3', story: [user('u1', 'Upgrade the linter'), says('a1', 'Done.'), state('idle')] },
    ]);
    const rows = [row('Add CSV export', '/home/u/shop', 'working', 12), row('Fix the flaky login test', '/home/u/web', 'idle', 2), row('Upgrade the linter', '/home/u/tools', 'idle', 1500)];
    await hostSessions(RES.termA, rows.slice(0, 1));
    await hostEveryPane(RES.termA, rows.map((r, i) => ({ ...r, session: KEYS[i] ?? '', terminals: [RES.termA.id] })));
    await hostSessions(RES.termB, []);
    await hostEveryPane(RES.termB, []);
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const shoot = async (name: string) => {
      await drawn(page);
      await page.screenshot({ path: `${OUT}/herdr-${name}-${at}.png` });
    };
    const list = page.getByRole('main').getByRole('list', { name: 'Sessions' }).getByRole('button');
    await signIn(page);
    await setHooks(page, ['agent-view']);
    await page.goto(D);
    await expect(list).toHaveCount(3);
    await shoot('list-every-pane');

    await list.filter({ hasText: 'Fix the flaky login test' }).click();
    const f = await resourceFrame(page, RES.termA);
    await expect(view(f).getByText('The login test passes').first()).toBeVisible({ timeout: 30_000 });
    await shoot('opened-not-focused');

    await go(page, '/settings/appearance');
    const choice = page.getByRole('combobox', { name: 'herdr sessions' });
    await choice.scrollIntoViewIfNeeded();
    await shoot('settings');
    await choice.selectOption('Focused pane');
    await go(page, '/');
    await expect(list).toHaveCount(1);
    await shoot('list-focused-pane');
  });
}
