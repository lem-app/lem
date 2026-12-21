// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The measurements of scripts/term-bench.sh and scripts/open-bench.sh, which
// names the one it runs. A configuration of their own, so no lane of the
// suites ever runs them: they measure and assert nothing about Lem.

import { defineConfig } from '@playwright/test';
import suites from '../playwright.config.ts';

// The browser the suites run, launched as they launch it, so a figure is of
// the Chromium the suites prove things about.
const chromium = suites.projects?.find((p) => p.name === 'chromium');
if (chromium === undefined) throw new Error("the suites' configuration has no chromium project");

export default defineConfig({
  testDir: '.',
  testMatch: /(term|open)\.bench\.ts$/,
  outputDir: '../results/artifacts',
  globalSetup: '../lib/global-setup.ts',
  workers: 1,
  retries: 0,
  // One test holds every section; a section that fails is reported and the next one runs.
  timeout: 4 * 3600_000,
  reporter: [['list']],
  use: { ...chromium.use, viewport: { width: 1440, height: 900 }, trace: 'off', actionTimeout: 15_000, navigationTimeout: 30_000 },
  projects: [{ name: 'chromium' }],
});
