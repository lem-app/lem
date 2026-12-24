// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Removing a machine with a sign-in that is not recent: through the sign-in and back, in a real
// browser against the fake control plane, whose machines stay: only the removal's answer is replaced.

import { expect, test } from '../lib/fixtures.ts';
import { D, RES, signIn } from '../lib/rt.ts';

const ALPHA = RES.termA.machine;
const WIDTHS = [320, 390, 1280];

test('Remove without a recent sign-in signs in again, then asks once more before removing', async ({ page, browserName }) => {
  const answers: number[] = [];
  await page.route(`${D}/v1/machines/*/revoke`, async (r) => {
    const me = (await (await page.request.get(`${D}/v1/me`)).json()) as { step_up_fresh: boolean };
    answers.push(me.step_up_fresh ? 204 : 401);
    if (me.step_up_fresh) return r.fulfill({ status: 204 });
    return r.fulfill({
      status: 401,
      contentType: 'application/problem+json',
      body: JSON.stringify({ type: 'about:blank', title: 'Recent sign-in required', status: 401, code: 'reauth_required' }),
    });
  });
  await signIn(page);
  await page.goto(`${D}/auth/login?as=u1&stale=1&return_to=${encodeURIComponent(`/machines/${ALPHA}`)}`);
  const dialog = page.getByRole('alertdialog', { name: 'Remove alpha' });
  const remove = dialog.getByRole('button', { name: 'Remove alpha' });
  await page.getByRole('button', { name: 'Remove machine' }).click();
  const back = page.waitForRequest((r) => r.url().startsWith(`${D}/auth/step-up`));
  await remove.click();
  expect(new URL((await back).url()).searchParams.get('return_to')).toBe(`/machines/${ALPHA}?remove=machine`);

  await expect(page).toHaveURL(`${D}/machines/${ALPHA}`);
  await expect(dialog).toBeVisible();
  expect(answers, 'removed by the return alone').toEqual([401]);
  if (process.env.RT_SCREENS === '1' && browserName === 'chromium')
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 800 });
      await page.screenshot({ path: `./results/screens/remove-machine-back-${width}.png` });
    }
  await remove.click();
  await expect(page).toHaveURL(`${D}/machines`);
  expect(answers).toEqual([401, 204]);
});
