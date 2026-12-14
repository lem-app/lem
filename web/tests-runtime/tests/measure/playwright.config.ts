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

// Runs only inside the runtime harness's Playwright image, under
// measure/entry.sh. Not part of the merge gate.

import { defineConfig, devices } from '@playwright/test';

// Firefox's shipped Standard mode (Total Cookie Protection), not the
// automation profile's default.
export const firefoxPrefs = {
  'dom.serviceWorkers.testing.enabled': true,
  'network.cookie.cookieBehavior': 5,
};

// Playwright disables ThirdPartyStoragePartitioning, which Chrome ships on.
// Chromium keeps only the last --disable-features, so this repeats
// Playwright's list without that feature.
const chromiumArgs = [
  '--disable-features=AvoidUnnecessaryBeforeUnloadCheckSync,DestroyProfileOnBrowserClose,HttpsUpgrades,' +
    'HttpsFirstBalancedModeAutoEnable,LensOverlay,MediaRouter,PaintHolding,AvoidCorsURLLoaderRestartOnRedirect,' +
    'TcpPortRandomizationWin,OptimizationHints,NetworkTimeServiceQuerying,AimEnabled,PreconnectToSearch',
  '--enable-features=ThirdPartyStoragePartitioning,CDPScreenshotNewSurface,SkipListAccountsWithoutGaiaCookies',
];

export default defineConfig({
  testDir: '.',
  testMatch: /\.measure\.ts$/,
  outputDir: '../results/measure-artifacts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 240_000,
  expect: { timeout: 15_000 },
  forbidOnly: true,
  reporter: [['list'], ['json', { outputFile: '../results/measure.json' }]],
  use: { trace: 'retain-on-failure', actionTimeout: 15_000, navigationTimeout: 30_000 },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'], launchOptions: { args: chromiumArgs } } },
    {
      name: 'firefox',
      // Playwright's Firefox cannot be made to trust the run's CA.
      use: { ...devices['Desktop Firefox'], ignoreHTTPSErrors: true, launchOptions: { firefoxUserPrefs: firefoxPrefs } },
    },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
});
