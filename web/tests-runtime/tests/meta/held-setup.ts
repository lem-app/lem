// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// HELD_SETUP_FAILS names the run whose setup fails, HELD_CUT the one whose report is cut off: 1 is the blocking one, 2 the
// quarantined tests'.

import { existsSync, writeFileSync } from 'node:fs';

export default async function setup(): Promise<void> {
  const run = existsSync('results/setup-ran') ? '2' : '1';
  writeFileSync('results/setup-ran', '');
  if (process.env.HELD_SETUP_FAILS === run) throw new Error('planted: the setup fails');
  if (process.env.HELD_CUT === run) process.on('exit', () => writeFileSync('results/results.json', '{"suites": [{"ti'));
}
