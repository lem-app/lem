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

// Planted flakes for meta/run.sh: each fails its first attempt and passes
// its retry. Run only by meta/playwright.config.ts, never by the suite.

import { test, expect } from '@playwright/test';
import { SECURE } from '../lib/rt.ts';
import { NOT_SETTLED, test as ft } from '../lib/fixtures.ts';

test('plant: flake', async ({}, info) => {
  expect(info.retry, 'the first attempt fails').toBe(1);
});

test('plant: secure flake', async ({}, info) => {
  expect(info.retry, `${SECURE} the first attempt fails`).toBe(1);
});

// The suite's test (lib/fixtures.ts) fails a test whose page logged
// NotSettled, as the dashboard's release build does (review of #302, S3-7);
// another console error fails nothing.
ft('plant: not settled', async ({ page }) => {
  await page.evaluate((m) => console.error(`${m}: normalise's second pass changed the layout`), NOT_SETTLED);
});

ft('plant: another console error', async ({ page }) => {
  await page.evaluate(() => console.error('Error: something else'));
});
