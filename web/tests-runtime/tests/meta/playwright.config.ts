// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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
