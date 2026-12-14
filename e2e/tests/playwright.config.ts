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

// Runs only inside the Playwright container of e2e/compose.yaml: the specs
// need its DNS, its CA and the /logs volume. scripts/e2e.sh runs the projects
// in phases; revoke comes last because it removes a machine.

import { defineConfig, devices } from '@playwright/test';

// Playwright disables ThirdPartyStoragePartitioning, which Chrome ships on, so
// cross-site frames' storage would not be partitioned as in real browsers.
// Chromium keeps only the last --disable-features, so this repeats
// Playwright's list without that feature. Host candidates are addresses, not
// mDNS names, so the direct path does not depend on multicast.
const chromiumArgs = [
  '--disable-features=AvoidUnnecessaryBeforeUnloadCheckSync,DestroyProfileOnBrowserClose,HttpsUpgrades,' +
    'HttpsFirstBalancedModeAutoEnable,LensOverlay,MediaRouter,PaintHolding,AvoidCorsURLLoaderRestartOnRedirect,' +
    'TcpPortRandomizationWin,OptimizationHints,NetworkTimeServiceQuerying,AimEnabled,PreconnectToSearch,' +
    'WebRtcHideLocalIpsWithMdns',
  '--enable-features=ThirdPartyStoragePartitioning,CDPScreenshotNewSurface,SkipListAccountsWithoutGaiaCookies',
];
const firefoxPrefs = {
  'dom.serviceWorkers.testing.enabled': true,
  // Firefox's shipped Standard mode (Total Cookie Protection), not the
  // automation profile's default.
  'network.cookie.cookieBehavior': 5,
  'media.peerconnection.ice.obfuscate_host_addresses': false,
  // Firefox prefetches links on its own error pages, which the egress check
  // would blame on Lem.
  'network.dns.disablePrefetch': true,
  'network.dns.disablePrefetchFromHTTPS': true,
  'network.predictor.enabled': false,
  'network.prefetch-next': false,
  'network.http.speculative-parallel-limit': 0,
  'browser.places.speculativeConnect.enabled': false,
};

export default defineConfig({
  testDir: './specs',
  outputDir: './results/artifacts',
  globalSetup: './lib/global-setup.ts',
  // The specs share the machines and restart containers.
  fullyParallel: false,
  workers: 1,
  // lib/retry-reporter.ts still fails the run on a test that passed only on retry.
  retries: process.env.CI ? 1 : 0,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  forbidOnly: true,
  reporter: [
    ['list'],
    ['json', { outputFile: './results/results.json' }],
    ['html', { outputFolder: './results/html', open: 'never' }],
    ['./lib/retry-reporter.ts'],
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
      // mobile drives touch through CDP, so Chromium only.
      testMatch: /(baseline|hostile|signout|signin|signup|long|restart|relay|nat|workspace|mobile|admin|sharing|sharing-apps|frame-site|own-tabs)\.spec\.ts$/,
      use: { ...devices['Desktop Chrome'], launchOptions: { args: chromiumArgs } },
    },
    {
      name: 'firefox',
      testMatch: /(baseline|hostile|signout|signin|signup|long|restart|relay|nat|workspace|frame-site|sharing-apps|own-tabs)\.spec\.ts$/,
      use: {
        ...devices['Desktop Firefox'],
        // Playwright's Firefox cannot be made to trust the run's CA.
        ignoreHTTPSErrors: true,
        launchOptions: { firefoxUserPrefs: firefoxPrefs },
      },
    },
    { name: 'webkit', testMatch: /(baseline|hostile|signout|signin|signup|long|restart|relay|nat|workspace|frame-site|sharing-apps|own-tabs)\.spec\.ts$/, use: { ...devices['Desktop Safari'] } },
    // Frames same-site with the dashboard (the self-host minimum): the suites
    // whose storage paths or gates differ by layout.
    { name: 'samesite', testMatch: /(frame-site|hostile|signout|sharing-apps|own-tabs)\.spec\.ts$/, use: { ...devices['Desktop Chrome'], launchOptions: { args: chromiumArgs } } },
    { name: 'revoke', testMatch: /revoke\.spec\.ts$/, use: { ...devices['Desktop Chrome'], launchOptions: { args: chromiumArgs } } },
    // On a topology of its own, so its relay allocations never meet the relay
    // specs' accounting.
    { name: 'cut', testMatch: /(^|\/)cut\.spec\.ts$/, use: { ...devices['Desktop Chrome'], launchOptions: { args: chromiumArgs } } },
  ],
});
