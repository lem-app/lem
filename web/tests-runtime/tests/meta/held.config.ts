// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The quarantine's own test (held.test.mjs): the plants on two engines by name alone, as no plant opens a page.

import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: /held(-too)?\.spec\.ts$/,
  outputDir: '../results/artifacts',
  globalSetup: './held-setup.ts',
  workers: 1,
  retries: 1,
  reporter: [['list'], ['json', { outputFile: '../results/results.json' }], ['../lib/retry-reporter.ts']],
  projects: [{ name: 'chromium' }, { name: 'webkit' }],
});
