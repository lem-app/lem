// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Plants for meta/run.sh. Run only by meta/playwright.config.ts, never by
// the suite.

import { writeFileSync } from 'node:fs';
import { test, expect } from '@playwright/test';
import { NOT_SETTLED, test as ft } from '../lib/fixtures.ts';
import { ASKED_AGAIN } from '../lib/retry-reporter.ts';

test('plant: flake', async ({}, info) => {
  const f = info.outputPath('evidence.txt');
  writeFileSync(f, `attempt ${info.retry}`);
  await info.attach('evidence', { path: f });
  expect(info.retry, 'the first attempt fails').toBe(1);
});

test('plant: broken', async ({}, info) => {
  expect(info.retry, 'no attempt passes').toBe(-1);
});

test('plant: navigation', async ({}, info) => {
  info.annotations.push({ type: ASKED_AGAIN, description: 'answered, never committed' });
});

test('plant: steady', async () => {
  expect(1).toBe(1);
});

// The suite's test fails a test whose page logged NotSettled, as the release build logs it;
// another console error fails nothing.
ft('plant: not settled', async ({ page }) => {
  await page.evaluate((m) => console.error(`${m}: normalise's second pass changed the layout`), NOT_SETTLED);
});

ft('plant: another console error', async ({ page }) => {
  await page.evaluate(() => console.error('Error: something else'));
});
