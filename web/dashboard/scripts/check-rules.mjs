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

// The dashboard rules, as a check. From web/dashboard:
//
//   node scripts/check-rules.mjs --self-test   each check fails on a planted tree
//   node scripts/check-rules.mjs               this tree; after `vite build`, also dist
//
//   1. css: no hand-written CSS. The only stylesheets are the Tailwind
//      entries (CSS_ENTRIES): theme.css (Tailwind and the brand tokens; the
//      tab shell's) and index.css (the dashboards', on theme.css).
//   2. disable: `any` and the `!` non-null assertion are ESLint errors
//      (eslint.config.js); a comment that turns either off, or turns off
//      every rule, says why after ` -- `.
//   3. tsc: every tsc in package.json's scripts and the Dockerfile is
//      `tsc -b` (the solution-style tsconfig.json makes a bare `tsc` check
//      no file and pass).
//   4. origins: no built asset (dist) references an external origin.
//      The allowed strings load nothing: XML namespaces,
//      React's error-message links, Tailwind's licence comment, and the
//      `https://a${core}` template that builds app origins.
//   5. testonly: no file but a test-only one imports a test-only file
//      (TEST_ONLY: the *.test.ts(x) files and the src/test-*.ts(x) helpers),
//      and no source outside them globs or builds an import path at run
//      time, which could reach one. So no build reaches them: CI plans the
//      dashboard check alone for a change to them (scripts/ci-paths.sh),
//      and a build that could import one would be skipping the suites that
//      test what it ships.
//
// Plain Node, no dependencies.

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, normalize, relative } from 'node:path';

const CSS_ENTRIES = ['src/index.css', 'src/theme.css'];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'dist-admin', '.git']);
const ORIGINS_ALLOWED = new Set(['www.w3.org', 'react.dev', 'tailwindcss.com', 'a']);
const OFF_RULES = ['@typescript-eslint/no-explicit-any', '@typescript-eslint/no-non-null-assertion'];

// Keep in step with DASH_TEST_ONLY in scripts/ci-paths.sh.
const TEST_ONLY = /^src\/(?:[^/]+\/)*[^/]+\.test\.tsx?$|^src\/test-[^/]+\.tsx?$/;

function walk(dir, root = dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (!SKIP_DIRS.has(name)) walk(p, root, out);
    } else out.push(relative(root, p));
  }
  return out;
}

export function checkCss(root) {
  const failures = [];
  for (const f of walk(root)) {
    if (!/\.(css|scss|sass|less|styl)$/.test(f)) continue;
    if (!CSS_ENTRIES.includes(f))
      failures.push(`${f}: hand-written CSS; style with Tailwind and src/components/ui`);
  }
  return failures;
}

export function checkDisables(root) {
  const failures = [];
  for (const f of walk(root)) {
    if (!/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(f) || f.startsWith('scripts/')) continue;
    const lines = readFileSync(join(root, f), 'utf8').split('\n');
    lines.forEach((line, i) => {
      const m = /(?:\/\/|\/\*)\s*eslint-disable(?:-next-line|-line)?\b(.*)$/.exec(line);
      if (!m) return;
      const body = (m[1] ?? '').replace(/\*\/.*$/, '');
      const [rules = '', reason = ''] = body.split(/\s--\s/);
      const named = rules.trim();
      const offending = named === '' || OFF_RULES.some((r) => named.includes(r));
      if (offending && reason.trim() === '')
        failures.push(`${f}:${i + 1}: an eslint-disable of ${named || 'every rule'} says why after " -- "`);
    });
  }
  return failures;
}

export function checkTsc(root) {
  const failures = [];
  const pkgPath = join(root, 'package.json');
  if (existsSync(pkgPath)) {
    const scripts = JSON.parse(readFileSync(pkgPath, 'utf8')).scripts ?? {};
    for (const [name, cmd] of Object.entries(scripts))
      for (const m of String(cmd).matchAll(/\btsc\b([^&|;]*)/g))
        if (!/(^|\s)(-b|--build)(\s|$)/.test(m[1] ?? ''))
          failures.push(`package.json scripts.${name}: "${cmd}" runs tsc without -b`);
  }
  const dockerfile = join(root, 'Dockerfile');
  const lines = existsSync(dockerfile) ? readFileSync(dockerfile, 'utf8').split('\n') : [];
  lines.forEach((line, i) => {
    if (/^\s*#/.test(line)) return;
    for (const m of line.matchAll(/\btsc\b([^&|;"]*)/g))
      if (!/(^|\s)(-b|--build)(\s|$)/.test(m[1] ?? ''))
        failures.push(`Dockerfile:${i + 1}: runs tsc without -b`);
  });
  return failures;
}

export function checkOrigins(root) {
  const failures = [];
  const dist = join(root, 'dist');
  for (const f of walk(dist)) {
    const text = readFileSync(join(dist, f), 'latin1');
    for (const m of text.matchAll(/https?:\/\/([a-zA-Z0-9.-]+)/g))
      if (!ORIGINS_ALLOWED.has(m[1] ?? '')) failures.push(`dist/${f} references ${m[0]}`);
  }
  return failures;
}

// The path, from the dashboard's root, that specifier `spec` in file `f`
// names, or '' for a package (none of which is under src).
function target(f, spec) {
  const s = spec.replace(/[?#].*$/, '');
  if (s.startsWith('@/')) return normalize(`src/${s.slice(2)}`);
  if (s.startsWith('/')) return normalize(s.slice(1));
  if (s.startsWith('.')) return normalize(join(dirname(f), s));
  return '';
}

// Whether `p`, with or without its extension, is a test-only file.
function testOnly(p) {
  const stem = p.replace(/\.[cm]?[jt]sx?$/, '');
  return ['.ts', '.tsx'].some((ext) => TEST_ONLY.test(stem + ext));
}

export function checkTestOnly(root) {
  const failures = [];
  const specs = /\b(?:from|import|require|URL)\s*\(?\s*(['"`])([^'"`]+)\1/g;
  for (const f of walk(root)) {
    if (!/\.(ts|tsx|js|jsx|mjs|cjs|html)$/.test(f) || f.startsWith('scripts/') || TEST_ONLY.test(f)) continue;
    const text = readFileSync(join(root, f), 'utf8');
    for (const m of text.matchAll(specs)) {
      const t = target(f, m[2] ?? '');
      if (t !== '' && testOnly(t)) failures.push(`${f} imports ${m[2]}, a test-only file`);
    }
    for (const m of text.matchAll(/<script\b[^>]*\bsrc\s*=\s*(['"])([^'"]+)\1/g)) {
      const t = target(f, m[2] ?? '');
      if (t !== '' && testOnly(t)) failures.push(`${f} loads ${m[2]}, a test-only file`);
    }
    if (f.startsWith('src/') && /import\.meta\.glob|\bimport\s*\(\s*(?!['"])/.test(text))
      failures.push(`${f} globs or builds an import path, which could reach a test-only file`);
  }
  return failures;
}

const CHECKS = {
  css: checkCss,
  disable: checkDisables,
  tsc: checkTsc,
  origins: checkOrigins,
  testonly: checkTestOnly,
};

function run(root) {
  const failures = Object.entries(CHECKS).flatMap(([name, fn]) => fn(root).map((f) => `${name}: ${f}`));
  if (failures.length > 0) {
    console.error('check-rules: FAIL');
    for (const f of failures) console.error(`  ${f}`);
    process.exit(1);
  }
  const dist = existsSync(join(root, 'dist')) ? '' : ' (no dist: origins not checked)';
  console.log(`check-rules: ok (css, disable, tsc, origins, testonly)${dist}`);
}

// Each check passes on a clean planted tree and fails on its planted defect.
function selfTest() {
  const plant = (files) => {
    const root = mkdtempSync(join(tmpdir(), 'check-rules-'));
    for (const [p, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, p)), { recursive: true });
      writeFileSync(join(root, p), text);
    }
    return root;
  };
  const clean = {
    'src/index.css': "@import 'tailwindcss';\n",
    'src/theme.css': "@import 'tailwindcss';\n",
    'src/a.ts': [
      '// eslint-disable-next-line react-hooks/exhaustive-deps',
      '// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the library types it so',
      '/* eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- set two lines up */',
      '',
    ].join('\n'),
    'package.json': JSON.stringify({ scripts: { build: 'tsc -b && vite build', c: 'tsc --build' } }),
    Dockerfile:
      'CMD ["sh", "-c", "pnpm exec tsc -b --noEmit; pnpm exec eslint ."]\n# tsc --noEmit in a comment\n',
    'dist/index.js': 'x="http://www.w3.org/2000/svg";y=`https://a${core}`;z="https://react.dev/errors/1"',
    'index.html': '<script type="module" src="/src/main.tsx"></script>\n',
    'src/main.tsx': "import { a } from '@/lib/a';\nimport('./lazy');\n",
    'src/lib/a.ts': "export { b } from './b';\n",
    'src/lib/a.test.ts': "import { r } from '@/test-utils';\nimport.meta.glob('/src/**');\n",
    'src/test-utils.tsx': "import { a } from '@/lib/a';\nimport { f } from './test-fake';\n",
  };
  const cases = [
    ['css', { 'src/extra.css': '.x { color: red }\n' }],
    ['css', { 'src/components/ui/x.scss': '.x {}\n' }],
    ['disable', { 'src/b.ts': '// eslint-disable-next-line @typescript-eslint/no-explicit-any\n' }],
    ['disable', { 'src/b.tsx': '  /* eslint-disable @typescript-eslint/no-non-null-assertion */\n' }],
    ['disable', { 'src/b.ts': '/* eslint-disable */\n' }],
    ['disable', { 'src/b.ts': '// eslint-disable-line @typescript-eslint/no-explicit-any --\n' }],
    ['tsc', { 'package.json': JSON.stringify({ scripts: { 'type-check': 'tsc --noEmit' } }) }],
    ['tsc', { Dockerfile: 'CMD ["sh", "-c", "pnpm exec tsc --noEmit; pnpm exec eslint ."]\n' }],
    ['origins', { 'dist/assets/x.js': 'fetch("https://cdn.example.com/x.js")' }],
    ['origins', { 'dist/index.html': '<link href="http://fonts.googleapis.com/css">' }],
    ['testonly', { 'src/lib/b.ts': "import { render } from '@/test-utils';\n" }],
    ['testonly', { 'src/lib/b.ts': "import { x } from '../test-workspace.tsx';\n" }],
    ['testonly', { 'src/lib/b.ts': "export * from './a.test';\n" }],
    ['testonly', { 'src/lib/b.ts': "import type { X } from '@/components/x/y.test.tsx';\n" }],
    ['testonly', { 'src/lib/b.ts': "await import('@/test-sharing');\n" }],
    ['testonly', { 'vite.config.ts': "import { f } from './src/test-layout.ts';\n" }],
    ['testonly', { 'tab.html': '<script type="module" src="/src/test-utils.tsx"></script>\n' }],
    ['testonly', { 'src/lib/b.ts': "const all = import.meta.glob('/src/**/*.tsx');\n" }],
    ['testonly', { 'src/lib/b.ts': 'const m = await import(`./pages/${name}.tsx`);\n' }],
  ];
  const failed = [];
  const root = plant(clean);
  for (const [name, fn] of Object.entries(CHECKS)) {
    const got = fn(root);
    if (got.length > 0) failed.push(`${name} fails on the clean tree: ${got.join('; ')}`);
  }
  rmSync(root, { recursive: true });
  for (const [name, defect] of cases) {
    const r = plant({ ...clean, ...defect });
    const fn = CHECKS[name];
    if (!fn || fn(r).length === 0) failed.push(`${name} passes ${JSON.stringify(defect)}`);
    rmSync(r, { recursive: true });
  }
  if (failed.length > 0) {
    console.error('check-rules --self-test: FAIL');
    for (const f of failed) console.error(`  ${f}`);
    process.exit(1);
  }
  console.log(`check-rules --self-test: ok (${cases.length} planted defects caught, the clean tree passes)`);
}

if (process.argv.includes('--self-test')) selfTest();
else run(process.cwd());
