// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

// Plants for meta/run.sh. Run only by meta/playwright.config.ts, never by
// the suite.

import { test, expect } from '@playwright/test';
import { NOT_SETTLED, test as ft } from '../lib/fixtures.ts';

// Fails its first attempt and passes its retry.
test('plant: flake', async ({}, info) => {
  expect(info.retry, 'the first attempt fails').toBe(1);
});

// Fails every attempt.
test('plant: broken', async ({}, info) => {
  expect(info.retry, 'no attempt passes').toBe(-1);
});

// Passes its first attempt.
test('plant: steady', async () => {
  expect(1).toBe(1);
});

// The suite's test (lib/fixtures.ts) fails a test whose page logged
// NotSettled, as the dashboard's release build does;
// another console error fails nothing.
ft('plant: not settled', async ({ page }) => {
  await page.evaluate((m) => console.error(`${m}: normalise's second pass changed the layout`), NOT_SETTLED);
});

ft('plant: another console error', async ({ page }) => {
  await page.evaluate(() => console.error('Error: something else'));
});
