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

// Runs only inside the Playwright container of e2e/compose.yaml (see
// scripts/e2e.sh): the tests need its DNS, its CA and the /logs volume.

import { defineConfig, devices } from '@playwright/test';

const browserSpecs = /(baseline|isolation|security)\.spec\.ts$/;

export default defineConfig({
  testDir: './specs',
  outputDir: './results/artifacts',
  globalSetup: './lib/global-setup.ts',
  fullyParallel: true,
  workers: 8,
  // The ratchet needs a deterministic answer: a retry would turn a flaky
  // security assertion into a pass.
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  forbidOnly: true,
  reporter: [
    ['list'],
    ['json', { outputFile: './results/results.json' }],
    ['html', { outputFolder: './results/html', open: 'never' }],
    ['./lib/ratchet-reporter.ts'],
  ],
  use: {
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
  },
  projects: [
    // Signaling-level tests: Node only, no browser.
    { name: 'protocol', testMatch: /signaling\.spec\.ts$/ },
    { name: 'chromium', testMatch: browserSpecs, use: { ...devices['Desktop Chrome'] } },
    {
      name: 'firefox',
      testMatch: /baseline\.spec\.ts$/,
      use: {
        ...devices['Desktop Firefox'],
        // Playwright's Firefox ignores the enterprise policy that would
        // install the run's CA, and makes a fresh profile per launch, so it
        // cannot be made to trust it. It runs with certificate errors
        // overridden instead, and service workers allowed despite them. The
        // TLS-dependent security tests run in Chromium, which trusts the CA.
        ignoreHTTPSErrors: true,
        launchOptions: { firefoxUserPrefs: { 'dom.serviceWorkers.testing.enabled': true } },
      },
    },
    { name: 'webkit', testMatch: /baseline\.spec\.ts$/, use: { ...devices['Desktop Safari'] } },
    // Reads what every other project left in the DNS log, so it runs last.
    {
      name: 'egress',
      testMatch: /egress\.spec\.ts$/,
      dependencies: ['protocol', 'chromium', 'firefox', 'webkit'],
    },
  ],
});
