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

// Chromium as Chrome ships it, for the storage it partitions: Playwright
// launches it with ThirdPartyStoragePartitioning disabled (its
// chromiumSwitches.ts, playwright#32230), which Chrome has enabled since
// 115, so a cross-site frame's storage would not be partitioned at all and
// the frames' cross-site layout (the Workspace's frames under the
// dashboard, a tab's under its own t host) would not be what browsers do
// (docs/adr/0014-measurements.md, "Elsewhere"). Chromium keeps the last
// --disable-features it is given, so this repeats Playwright 1.65's list
// without that one feature, and enables it (as measure/playwright.config.ts
// in web/tests-runtime). Plus: host candidates as addresses, not mDNS
// names: on one Docker network the direct path should not depend on
// multicast.
const chromiumArgs = [
  '--disable-features=AvoidUnnecessaryBeforeUnloadCheckSync,DestroyProfileOnBrowserClose,HttpsUpgrades,' +
    'HttpsFirstBalancedModeAutoEnable,LensOverlay,MediaRouter,PaintHolding,AvoidCorsURLLoaderRestartOnRedirect,' +
    'TcpPortRandomizationWin,OptimizationHints,NetworkTimeServiceQuerying,AimEnabled,PreconnectToSearch,' +
    'WebRtcHideLocalIpsWithMdns',
  '--enable-features=ThirdPartyStoragePartitioning,CDPScreenshotNewSurface,SkipListAccountsWithoutGaiaCookies',
];
const firefoxPrefs = {
  'dom.serviceWorkers.testing.enabled': true,
  // What Firefox ships as its Standard mode (Total Cookie Protection), set
  // rather than left to the automation profile's default.
  'network.cookie.cookieBehavior': 5,
  'media.peerconnection.ice.obfuscate_host_addresses': false,
  // Firefox's own error pages link to support.mozilla.org, and Firefox
  // resolves such links ahead of a click: the probe's egress check saw the
  // lookups. Nothing in Lem asked for them; the browser's speculation goes.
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
  // Serial: the specs share the machines and restart containers.
  fullyParallel: false,
  workers: 1,
  // One retry in CI, so a single flake does not cost a 25-minute rerun; none
  // locally. A retry never turns a flaky security assertion into a pass:
  // lib/retry-reporter.ts fails the run when any attempt fails on a
  // `[secure]` assertion, and lists every test that passed only on retry.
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
      // mobile: touch is driven through CDP, so Chromium only. admin: the
      // operator's dashboard (ADR-0012), one browser's look is enough.
      testMatch: /(baseline|hostile|signout|signin|signup|long|restart|relay|nat|workspace|mobile|admin|sharing|sharing-apps|frame-site|own-tabs)\.spec\.ts$/,
      use: { ...devices['Desktop Chrome'], launchOptions: { args: chromiumArgs } },
    },
    {
      name: 'firefox',
      testMatch: /(baseline|hostile|signout|signin|signup|long|restart|relay|nat|workspace|frame-site|sharing-apps|own-tabs)\.spec\.ts$/,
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
    { name: 'webkit', testMatch: /(baseline|hostile|signout|signin|signup|long|restart|relay|nat|workspace|frame-site|sharing-apps|own-tabs)\.spec\.ts$/, use: { ...devices['Desktop Safari'] } },
    // The samesite lane (scripts/e2e.sh): against a control plane whose
    // frames are same-site with the dashboard (control-samesite.json:
    // production's layout until the frames' move, and the self-host
    // minimum): the frames' site checks (terminals and the owner's own apps
    // still work, the residuals are as stated), and the storage and framing
    // (hostile) and sign-out clearing (signout) suites, whose storage paths
    // differ by layout; and sharing-apps, for its gate (no app is shared
    // there, ADR-0013 §7.1).
    { name: 'samesite', testMatch: /(frame-site|hostile|signout|sharing-apps|own-tabs)\.spec\.ts$/, use: { ...devices['Desktop Chrome'], launchOptions: { args: chromiumArgs } } },
    { name: 'revoke', testMatch: /revoke\.spec\.ts$/, use: { ...devices['Desktop Chrome'], launchOptions: { args: chromiumArgs } } },
    // The cut lane (scripts/e2e.sh): machine c's media path cut at its
    // router, and the ICE restart that brings it back (ADR-0017), on a
    // topology of its own, so that its relay allocations never meet the
    // relay specs' accounting.
    { name: 'cut', testMatch: /(^|\/)cut\.spec\.ts$/, use: { ...devices['Desktop Chrome'], launchOptions: { args: chromiumArgs } } },
  ],
});
