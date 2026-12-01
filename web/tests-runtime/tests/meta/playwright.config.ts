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

// The retry guard's own test (meta/run.sh): planted flakes, one retry, the
// real lib/retry-reporter.ts. No browser, no topology.

import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: /plant\.spec\.ts$/,
  outputDir: '../results/meta-artifacts',
  workers: 1,
  retries: 1,
  reporter: [['list'], ['../lib/retry-reporter.ts']],
});
