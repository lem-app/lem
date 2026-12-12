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

// Runs only inside the Playwright container of web/tests-runtime/compose.yaml
// (scripts/runtime-e2e.sh): the specs need its DNS, CA and fakes.

import { defineConfig, devices } from '@playwright/test';

const chromiumArgs = [
  // Host candidates as addresses, not mDNS names: the fake host and the
  // browser share one Docker network, and the direct path should not depend
  // on multicast there.
  '--disable-features=WebRtcHideLocalIpsWithMdns',
];

// Firefox and WebKit run the baseline and the focus guard by default (what a
// frame can do with the keys differs per engine), and WebKit the touch
// paste, a tap on a pane, the key bar, the page's layout and an app's first load too
// (Safari's are the cases they serve); RT_ALL_ENGINES=1 runs every spec on
// them.
const otherEngines = process.env.RT_ALL_ENGINES === '1' ? /\.spec\.ts$/ : /(baseline|focus-guard)\.spec\.ts$/;
const webkitSpecs =
  process.env.RT_ALL_ENGINES === '1' ? /\.spec\.ts$/ : /(baseline|touch-paste|touch-keys|keybar|layout|first-load|focus-guard)\.spec\.ts$/;

export default defineConfig({
  testDir: './specs',
  outputDir: './results/artifacts',
  globalSetup: './lib/global-setup.ts',
  // Serial: the specs read the fakes' shared logs and set their hooks. The
  // parallel run is sharding (scripts/runtime-e2e.sh: RT_SHARD across CI's
  // runners, RT_SPLIT within one), each runner against fakes of its own.
  fullyParallel: false,
  workers: 1,
  // One retry in CI, none locally nor in a mutation run (RT_MUTATE: the
  // mutated spec is meant to fail, and a retry would only double its time).
  // lib/retry-reporter.ts fails the run when any attempt fails on a
  // `[secure]` assertion, and lists every test that passed only on retry.
  retries: process.env.CI && !process.env.RT_MUTATE ? 1 : 0,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  forbidOnly: true,
  reporter: [['list'], ['json', { outputFile: './results/results.json' }], ['./lib/retry-reporter.ts']],
  use: {
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'], launchOptions: { args: chromiumArgs } } },
    {
      name: 'firefox',
      testMatch: otherEngines,
      use: {
        ...devices['Desktop Firefox'],
        // As in e2e/: Playwright's Firefox cannot be made to trust the run's
        // CA, so it runs with certificate errors overridden and service
        // workers allowed despite them.
        ignoreHTTPSErrors: true,
        launchOptions: {
          firefoxUserPrefs: { 'dom.serviceWorkers.testing.enabled': true, 'media.peerconnection.ice.obfuscate_host_addresses': false },
        },
      },
    },
    { name: 'webkit', testMatch: webkitSpecs, use: { ...devices['Desktop Safari'] } },
  ],
});
