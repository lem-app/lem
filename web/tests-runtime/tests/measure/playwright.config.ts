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

// ADR-0014 step 0 (docs/adr/0014-measurements.md): browser measurements for
// the own-tab layout, on Chromium, Firefox and WebKit. Runs only inside the
// runtime harness's Playwright image, under measure/entry.sh (no network,
// its own certificate and names): scripts/own-tab-measure.sh. Not part of
// the merge gate.

import { defineConfig, devices } from '@playwright/test';

// What Firefox ships as its Standard mode (Total Cookie Protection), set
// explicitly rather than trusting the automation profile's default; and,
// as in the harness, service workers despite the certificate override.
export const firefoxPrefs = {
  'dom.serviceWorkers.testing.enabled': true,
  'network.cookie.cookieBehavior': 5,
};

// Playwright launches Chromium with ThirdPartyStoragePartitioning disabled
// (its chromiumSwitches.ts, playwright#32230), which Chrome ships enabled
// since 115: a cross-site frame's storage is then not partitioned at all.
// Chromium keeps the last --disable-features it is given, so this repeats
// Playwright 1.65's list without that one feature, and enables it.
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
      // As in e2e/: Playwright's Firefox cannot be made to trust the run's CA.
      use: { ...devices['Desktop Firefox'], ignoreHTTPSErrors: true, launchOptions: { firefoxUserPrefs: firefoxPrefs } },
    },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
});
