// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Screenshots for design review, not a test: scripts/preview.sh screens-agent-box. The message
// box in its states, on a desktop and on a phone with the keyboard up, light and dark.

import { expect, test } from '../lib/fixtures.ts';
import { BUSY, CHOICES, IDLE, SESSION, mountBox } from '../lib/agent-box.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');

const OUT = './results/screens/preview';
const LOOKS = { dark: ['#e6e6e6', '#161616'], light: ['#1f2328', '#ffffff'] };
const SIZES = [['desktop', 900, 560, false], ['phone', 390, 400, true], ['narrow', 320, 300, true]] as const;

for (const [look, colours] of Object.entries(LOOKS)) {
  for (const [size, width, height, phone] of SIZES) {
    test(`the message box, ${size}, ${look}`, async ({ browser }) => {
      const c = await browser.newContext({
        viewport: { width, height }, isMobile: phone, hasTouch: phone, ignoreHTTPSErrors: true, deviceScaleFactor: 2,
        colorScheme: look as 'dark' | 'light',
      });
      const page = await c.newPage();
      const shot = (name: string) => page.screenshot({ path: `${OUT}/agent-box-${size}-${look}-${name}.png` });
      // The model is chosen here; no permission mode is offered to be set.
      const b = await mountBox(page, { look: colours, choices: { models: CHOICES.models, modes: [] } });
      await shot('empty');
      await b.field.click();
      await b.field.fill('Run the login test again.\nThen show me the diff.');
      await b.update({ state: { ...BUSY, queue: [{ id: 'q1', text: 'And update the changelog when the tests pass, with a line on the fix' }] } });
      await shot('working');
      await b.field.fill('Deploy to staging');
      await page.getByRole('button', { name: 'Queue', exact: true }).click();
      await b.answer({ ok: false, code: 'unknown' });
      await expect(page.locator('.lem-box-state', { hasText: 'May not have been sent' })).toBeVisible();
      await shot('unknown');
      await page.getByRole('button', { name: 'Dismiss' }).click();
      await b.field.focus();
      await page.keyboard.type('/c');
      await expect(b.list).toBeVisible();
      await shot('commands');
      await page.keyboard.press('Escape');
      await b.update({ can: ['send'], state: IDLE, session: { ...SESSION, id: 'home' } });
      await b.field.fill('Fix the login test');
      await page.getByRole('button', { name: 'Send', exact: true }).click();
      await b.answer({ ok: false, code: 'unsupported' });
      await expect(page.locator('.lem-box-note', { hasText: 'send the first message in the terminal' })).toBeVisible();
      await shot('first');
      await c.close();
    });
  }
}
