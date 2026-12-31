// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Screenshots for design review, not a test: scripts/preview.sh screens-agent-names. OpenCode and Pi
// in the Agent view: at rest, asking what the page carries, and asking what only the terminal shows.

import { expect, test } from '../lib/fixtures.ts';
import { RES, activateFrame, drawn, hostPrint, setGlobalHooks, signIn } from '../lib/rt.ts';
import { SESSION, STORY, agent, layoutButton, state, terminal, units } from '../lib/agent.ts';
import { live, shellAt, tabRt } from '../lib/tab-shell.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');

const OUT = './results/screens/preview';
const WIDTHS = (process.env.RT_PREVIEW_WIDTHS || '320,390,1280').split(',').map(Number);
const AGENTS = {
  opencode: {
    state: { model: 'anthropic/claude-opus-5-5', mode: 'Build', context: { used: 76000, max: 200000 } },
    models: [{ name: 'anthropic/claude-opus-5-5', label: 'Claude Opus 5.5' }],
    modes: ['Build', 'Plan'].map((name) => ({ name, label: name })),
    question: { question: 'Which database should the tests use?', header: 'Database', multi: false, only: true, options: [{ label: 'SQLite', description: 'In memory, fastest' }, { label: 'Postgres', description: 'As in production' }] },
    dialog: ' How many workers?\r\n\r\n > ',
  },
  pi: {
    state: { model: 'claude-opus-5-5', context: { used: 76000, max: 200000 } },
    models: [{ name: 'claude-opus-5-5', label: 'Claude Opus 5.5' }],
    modes: [],
    question: { question: '⚠️ Dangerous command\nrm -rf build\n\nAllow?', header: '', multi: false, only: true, options: [{ label: 'Yes', description: '' }, { label: 'No', description: '' }] },
    dialog: ' Name the branch\r\n\r\n > ',
  },
};

test.beforeEach(async () => {
  await agent.on();
  await agent.can('send', 'queue', 'interrupt', 'decide', 'set');
});
test.afterEach(async () => {
  await setGlobalHooks([]);
  await agent.off();
});

for (const [id, look] of Object.entries(AGENTS)) {
  const begin = async () => {
    await agent.session({ ...SESSION, agent: id });
    await agent.say(...STORY, { kind: 'choices', models: look.models, modes: look.modes }, state('idle', look.state));
  };
  for (const w of WIDTHS) {
    const phone = w < 600;
    for (const theme of ['dark', 'light'] as const) {
      test.describe(`${id}, ${w} px, ${theme}`, () => {
        test.use({ viewport: { width: w, height: phone ? 720 : 800 }, deviceScaleFactor: 2, hasTouch: phone, isMobile: phone, colorScheme: theme });
        test(`${id} at ${w} px, ${theme}`, async ({ page }) => {
          const shot = async (name: string) => {
            await drawn(page);
            await page.screenshot({ path: `${OUT}/names-${id}-${w}-${theme}-${name}.png` });
          };
          await page.addInitScript((t) => localStorage.setItem('lem.terminal.look.v1', JSON.stringify({ theme: `lem-${t}`, agent: { theme: t === 'light' ? 'app' : 'terminal' } })), theme);
          await begin();
          const f = await terminal(page);
          await activateFrame(page, f, { tap: phone });
          if (!phone) await layoutButton(f, 'Agent').click();
          await expect(units(f).last()).toContainText('The login test passes');
          await shot('rest');
          const question = { kind: 'question', id: 'q1', at: 1, tool: '', questions: [look.question] };
          await agent.say({ ...question, state: 'open' }, state('waiting', { ...look.state, waiting_for: 'input' }));
          await expect(f.locator('.lem-agent-option').last()).toBeEnabled();
          await shot('question');
          await agent.say({ ...question, state: 'gone' }, state('waiting', { ...look.state, waiting_for: 'dialog' }));
          await hostPrint(RES.termA, `\r\n${look.dialog}`);
          await expect(f.locator('.lem-agent-ask')).toBeVisible();
          await page.waitForTimeout(600); // wait-ok: screenshots only
          await shot('asking');
        });
      });
    }
    test(`${id} in a tab of its own at ${w} px`, async ({ page, context }) => {
      await setGlobalHooks(['own-tab', 'lem-shell']);
      await tabRt('reset');
      await begin();
      await signIn(page);
      const own = await shellAt(context, RES.termA);
      await live(own);
      await own.setViewportSize({ width: w, height: phone ? 720 : 800 });
      const f = own.locator('iframe').first().contentFrame();
      await own.getByTestId('tab-bar').getByRole('button', { name: 'Agent', exact: true }).click();
      await expect(f.locator('.lem-agent-units')).toContainText('The login test passes');
      await own.waitForTimeout(400); // wait-ok: screenshots only
      await own.screenshot({ path: `${OUT}/names-${id}-${w}-own-tab.png` });
    });
  }
}
