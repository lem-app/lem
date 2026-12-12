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

// Removes each control in mutations.json in turn and runs the vitest files
// that guard it: every run must FAIL, on a [secure] test. Prints one line per
// mutation and exits non-zero if any mutation survived, or was not applied
// (BROKEN: a find no longer matches exactly once, no such mutation, or an
// empty list: never a pass over nothing). Each file is restored
// after its run. Run inside the dashboard check image, from web/dashboard
// (scripts/dashboard-mutations.sh does):
//
//   node scripts/mutations.mjs [name ...]
//
// Plain Node, no dependencies.

import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const all = JSON.parse(readFileSync('mutations.json', 'utf8'));
const names = process.argv.slice(2).length > 0 ? process.argv.slice(2) : Object.keys(all);
// Never a pass over nothing: an empty list fails.
if (names.length === 0) {
  console.log('BROKEN   no mutations in mutations.json');
  process.exit(1);
}

let bad = 0;
for (const name of names) {
  const m = all[name];
  if (m === undefined) {
    console.log(`BROKEN   ${name}  (no such mutation)`);
    bad = 1;
    continue;
  }
  const before = readFileSync(m.file, 'utf8');
  let after = before;
  let applied = true;
  for (const { find, replace } of m.edits) {
    if (after.split(find).length !== 2) applied = false;
    else after = after.replace(find, () => replace);
  }
  if (!applied) {
    console.log(`BROKEN   ${name}  (a find in ${m.file} does not match exactly once)`);
    bad = 1;
    continue;
  }
  writeFileSync(m.file, after);
  try {
    const r = spawnSync('pnpm', ['exec', 'vitest', 'run', ...m.tests], { encoding: 'utf8' });
    const out = `${r.stdout}${r.stderr}`;
    if (r.status !== 0 && /FAIL .*\[secure\]/.test(out))
      console.log(`killed   ${name}  (${m.tests.join(', ')})`);
    else {
      console.log(`SURVIVED ${name}  (${m.tests.join(', ')}) rc=${r.status}`);
      bad = 1;
    }
  } finally {
    writeFileSync(m.file, before);
  }
}
process.exit(bad);
