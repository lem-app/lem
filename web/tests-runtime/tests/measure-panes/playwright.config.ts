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

// ADR-0015 step 0 (docs/adr/0015-measurements.md): workspaces-and-panes
// measurements on Chromium, Firefox and WebKit. Runs only inside its own
// container, under measure-panes/entry.sh (the fake CP and fake host in
// the same container, no network out): scripts/panes-measure.sh. Not
// part of the merge gate. Headed under Xvfb unless PANES_HEADLESS=1.

import { defineConfig, devices } from '@playwright/test';

// As measure/playwright.config.ts: Chromium with third-party storage
// partitioning on, as Chrome ships it (Playwright turns it off), and, as
// the runtime harness, host candidates as addresses (WebRtcHideLocalIpsWithMdns
// off). Chromium keeps the last --disable-features it is given, so this
// repeats Playwright 1.65's list with those two changes.
const chromiumArgs = [
  '--disable-features=AvoidUnnecessaryBeforeUnloadCheckSync,DestroyProfileOnBrowserClose,HttpsUpgrades,' +
    'HttpsFirstBalancedModeAutoEnable,LensOverlay,MediaRouter,PaintHolding,AvoidCorsURLLoaderRestartOnRedirect,' +
    'TcpPortRandomizationWin,OptimizationHints,NetworkTimeServiceQuerying,AimEnabled,PreconnectToSearch,WebRtcHideLocalIpsWithMdns',
  '--enable-features=ThirdPartyStoragePartitioning,CDPScreenshotNewSurface,SkipListAccountsWithoutGaiaCookies',
];

const firefoxUserPrefs = {
  'dom.serviceWorkers.testing.enabled': true,
  'network.cookie.cookieBehavior': 5,
  'media.peerconnection.ice.obfuscate_host_addresses': false,
};

const headless = process.env.PANES_HEADLESS === '1';
const viewport = { width: 1920, height: 1080 };

export default defineConfig({
  testDir: '.',
  testMatch: /\.panes\.ts$/,
  outputDir: '../results/panes-artifacts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 600_000,
  expect: { timeout: 15_000 },
  forbidOnly: true,
  reporter: [['list'], ['json', { outputFile: '../results/panes-measure.json' }]],
  use: { trace: 'off', actionTimeout: 15_000, navigationTimeout: 30_000, headless },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'], viewport, headless, launchOptions: { args: chromiumArgs } } },
    {
      name: 'firefox',
      // As the runtime harness: Playwright's Firefox cannot trust the run's CA.
      use: { ...devices['Desktop Firefox'], viewport, headless, ignoreHTTPSErrors: true, launchOptions: { firefoxUserPrefs } },
    },
    { name: 'webkit', use: { ...devices['Desktop Safari'], viewport, headless } },
  ],
});
