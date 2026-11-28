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
// scripts/e2e.sh): the specs need its DNS, its CA and the /logs volume.
// scripts/e2e.sh runs the projects in phases: enroll, then the browsers,
// then (after the protocol suite) revoke, which removes a machine.

import { defineConfig, devices } from '@playwright/test';

const chromiumArgs = [
  // Host candidates as addresses, not mDNS names: on one Docker network the
  // direct path should not depend on multicast.
  '--disable-features=WebRtcHideLocalIpsWithMdns',
];
const firefoxPrefs = {
  'dom.serviceWorkers.testing.enabled': true,
  'media.peerconnection.ice.obfuscate_host_addresses': false,
};

export default defineConfig({
  testDir: './specs',
  outputDir: './results/artifacts',
  globalSetup: './lib/global-setup.ts',
  // Serial: the specs share two machines and restart containers.
  fullyParallel: false,
  workers: 1,
  // The ratchet needs a deterministic answer: a retry would turn a flaky
  // security assertion into a pass.
  retries: 0,
  timeout: 120_000,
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
    { name: 'enroll', testMatch: /enroll\.spec\.ts$/, use: { ...devices['Desktop Chrome'], launchOptions: { args: chromiumArgs } } },
    {
      name: 'chromium',
      testMatch: /(baseline|hostile|signout|long)\.spec\.ts$/,
      use: { ...devices['Desktop Chrome'], launchOptions: { args: chromiumArgs } },
    },
    {
      name: 'firefox',
      testMatch: /(baseline|hostile|signout|long)\.spec\.ts$/,
      use: {
        ...devices['Desktop Firefox'],
        // Playwright's Firefox cannot be made to trust the run's CA (a fresh
        // profile per launch, the enterprise policy ignored), so it runs
        // with certificate errors overridden and service workers allowed
        // despite them.
        ignoreHTTPSErrors: true,
        launchOptions: { firefoxUserPrefs: firefoxPrefs },
      },
    },
    { name: 'webkit', testMatch: /(baseline|hostile|signout|long)\.spec\.ts$/, use: { ...devices['Desktop Safari'] } },
    { name: 'revoke', testMatch: /revoke\.spec\.ts$/, use: { ...devices['Desktop Chrome'], launchOptions: { args: chromiumArgs } } },
  ],
});
