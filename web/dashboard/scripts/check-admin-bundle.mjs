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

// The two bundles stay apart (ADR-0012 §4): the user dashboard (dist), which
// every visitor loads, carries nothing of the admin dashboard, and the admin
// bundle (dist-admin) exists and loads nothing from another origin. Run
// after both builds, from web/dashboard:
//
//   node scripts/check-admin-bundle.mjs
//
// Plain Node, no dependencies.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const root = process.cwd();
const failures = [];

function files(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...files(p));
    else out.push(p);
  }
  return out;
}

const TEXT = /\.(html|js|mjs|css|json|map|txt|svg|webmanifest)$/;

// 1. The user dashboard names nothing of the admin dashboard.
const dist = join(root, 'dist');
if (!existsSync(dist)) failures.push('dist/ is missing: run `vite build` first');
else
  for (const f of files(dist)) {
    if (!TEXT.test(f)) continue;
    const text = readFileSync(f, 'utf8');
    for (const needle of ['/admin/api', 'admin.html', 'Lem admin'])
      if (text.includes(needle)) failures.push(`${relative(root, f)} contains "${needle}"`);
  }

// 2. The admin bundle exists and loads nothing from another origin.
const distAdmin = join(root, 'dist-admin');
if (!existsSync(join(distAdmin, 'admin.html')))
  failures.push('dist-admin/admin.html is missing: run `vite build --config vite.admin.config.ts`');
if (existsSync(distAdmin))
  for (const f of files(distAdmin)) {
    if (!TEXT.test(f)) continue;
    // License comments name https URLs; they load nothing.
    const text = readFileSync(f, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/<!--[\s\S]*?-->/g, '');
    const refs = [
      ...text.matchAll(/\b(?:src|href)\s*=\s*["']?\s*(https?:\/\/[^"'\s>]+)/gi),
      ...text.matchAll(/url\(\s*["']?(https?:\/\/[^"')\s]+)/gi),
    ];
    for (const m of refs) {
      const url = m[1] ?? '';
      // An SVG namespace is a name, not a load.
      if (url.startsWith('http://www.w3.org/')) continue;
      failures.push(`${relative(root, f)} references ${url}`);
    }
  }

if (failures.length > 0) {
  console.error('check-admin-bundle: FAIL');
  for (const f of failures) console.error(`  ${f}`);
  process.exit(1);
}
console.log(
  'check-admin-bundle: ok (dist carries no admin code; dist-admin loads nothing from another origin)',
);
