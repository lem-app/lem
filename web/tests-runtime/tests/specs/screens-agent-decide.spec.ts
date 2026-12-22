// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Screenshots for design review, not a test: scripts/preview.sh screens-agent-decide. What the
// agent asks, laid on the message box, on a desktop and on a phone.

import { expect, test } from '../lib/fixtures.ts';
import { activateFrame, drawn } from '../lib/rt.ts';
import { agent, layoutButton, state, terminal, user, view, type Event } from '../lib/agent.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');
test.beforeEach(() => agent.on());
test.afterEach(() => agent.off());

const OUT = './results/screens/preview';
const SIZES = [['desktop', 1280, 800, false], ['phone', 390, 844, true], ['small', 320, 640, true], ['terminal-look', 390, 844, true]] as const;
const QUESTIONS: Event = {
  kind: 'question', id: 'q2', at: 1, tool: 't5', state: 'open', questions: [
    { question: 'Which database should the tests use?', header: 'Database', multi: false, options: [{ label: 'SQLite', description: 'In memory, fastest' }, { label: 'Postgres', description: '' }] },
    { question: 'Which suites?', header: '', multi: true, options: [{ label: 'Unit', description: '' }, { label: 'End to end', description: 'Slow' }] },
  ],
};
// The one that is pressed comes first: once Playwright has taken a picture of the page, a press in the
// frame can land elsewhere in its Chromium.
const CARDS: [string, Event][] = [
  ['questions-chosen', { ...QUESTIONS, id: 'q0' }],
  ['command', { kind: 'approval', id: 'p1', at: 1, tool: 't1', name: 'Bash', input: { command: 'npm run build && npm test -- --coverage', description: 'Build and test' }, reason: '', state: 'open', choices: ['allow', 'deny'] }],
  ['long', { kind: 'approval', id: 'p2', at: 1, tool: 't2', name: 'Bash', input: { command: Array.from({ length: 60 }, (_, i) => `rm -rf build/part-${i}`).join('\n') }, reason: '', state: 'open', choices: ['allow', 'deny'] }],
  ['plan', { kind: 'approval', id: 'p3', at: 1, tool: 't3', name: 'ExitPlanMode', input: { plan: '# Fix the flaky test\n1. Wait for the session write\n2. Read the redirect after it' }, plan: '# Fix the flaky test\n1. Wait for the session write\n2. Read the redirect after it', reason: '', state: 'open', choices: ['allow', 'deny'] }],
  ['question', { kind: 'question', id: 'q1', at: 1, tool: 't4', state: 'open', questions: [{ question: 'Which database should the tests use?', header: 'Database', multi: false, options: [{ label: 'SQLite', description: 'In memory, fastest' }, { label: 'Postgres', description: 'As in production' }] }] }],
  ['questions', QUESTIONS],
];

// What each card says that the one before it does not.
const WORDS: Record<string, string> = { command: 'coverage', long: 'part-59', plan: 'Fix the flaky test', 'questions-chosen': 'Which suites?', question: 'As in production', questions: 'Which suites?' };

for (const [size, width, height, phone] of SIZES) {
  test.describe(size, () => {
    test.use({ viewport: { width, height }, isMobile: phone, hasTouch: phone, deviceScaleFactor: 2 });

    test(`what the agent asks, ${size}`, async ({ page }) => {
      if (size === 'terminal-look') await page.addInitScript(() => localStorage.setItem('lem.terminal.look.v1', JSON.stringify({ theme: 'lem-dark', agent: { theme: 'terminal', size: 14, mono: false } })));
      await agent.can('send', 'queue', 'interrupt', 'decide');
      await agent.session();
      await agent.say(user('u1', 'Fix the flaky login test'), state('busy'));
      const f = await terminal(page);
      if (!phone) {
        await activateFrame(page, f);
        await layoutButton(f, 'Agent').click();
      }
      await expect(view(f)).toBeVisible();
      let last: Event | null = null;
      for (const [name, card] of CARDS) {
        await agent.say(...(last ? [{ ...last, state: 'gone' }] : []), card, state('waiting', { waiting_for: 'permission' }));
        // This card, not the one before it, once it takes a press.
        await expect(f.locator('.lem-agent-decide')).toContainText(WORDS[name]!);
        await expect(f.locator('.lem-agent-decide button').first()).toBeEnabled();
        const shot = (what: string) => page.screenshot({ path: `${OUT}/agent-decide-${size}-${what}.png` });
        if (name === 'questions-chosen') {
          await f.locator('.lem-agent-option').first().click();
          await expect(f.locator('.lem-agent-option').first()).toHaveAttribute('aria-pressed', 'true');
        }
        await shot(name);
        const field = f.locator('.lem-agent-box textarea');
        if (name === 'plan' || name === 'question') {
          await field.fill('Keep the old helper for one release');
          await shot(`${name}-words`);
          await field.fill('');
        }
        if (name === 'question' && phone) {
          // As much as a keyboard leaves.
          await page.setViewportSize({ width, height: Math.round(height * 0.6) });
          await drawn(page);
          await shot('question-keyboard');
          await page.setViewportSize({ width, height });
        }
        last = card;
      }
    });
  });
}
