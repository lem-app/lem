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
//   5. testonly: no build reaches a test-only file (TEST_ONLY: the
//      *.test.ts(x) files and the src/test-*.ts(x) helpers). CI plans the
//      dashboard check alone for a change to them (scripts/ci-paths.sh), so
//      a build that read one would ship what no other suite tested. No other
//      file of the dashboard (its configs, entries and scripts included),
//      of web/tests-runtime or of e2e imports one; no CSS imports one; each
//      Tailwind entry excludes them from its sources (TAILWIND_NOT), or a
//      class named only in a test would reach the shipped CSS; no source
//      globs or builds an import path, and no vite config lists a
//      directory, either of which could reach one; nothing under src is a
//      symbolic link, which could make one of them another file.
//
// Plain Node, no dependencies.

import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, normalize, relative } from 'node:path';

const CSS_ENTRIES = ['src/index.css', 'src/theme.css'];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'dist-admin', '.git']);
const ORIGINS_ALLOWED = new Set(['www.w3.org', 'react.dev', 'tailwindcss.com', 'a']);
const OFF_RULES = ['@typescript-eslint/no-explicit-any', '@typescript-eslint/no-non-null-assertion'];

// The same pattern as DASH_TEST_ONLY in scripts/ci-paths.sh, from the
// dashboard's root: written as a POSIX ERE (which JavaScript reads the same)
// so that scripts/test/harness/13-ci-paths.sh can compare the two.
const TEST_ONLY_ERE = '^src/(([^/]+/)*[^/]+\\.test\\.tsx?|test-[^/]+\\.tsx?)$';
const TEST_ONLY = new RegExp(TEST_ONLY_ERE);
// TEST_ONLY as Tailwind source globs, from an entry in src/.
const TAILWIND_NOT = ['./**/*.test.ts', './**/*.test.tsx', './test-*.ts', './test-*.tsx'];
// The trees beside the dashboard whose code must not import its tests.
const OUTSIDE = ['../tests-runtime', '../../e2e'];

function walk(dir, root = dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    // A symbolic link is not followed (testonly refuses one under src).
    const st = lstatSync(p);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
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

function isFile(p) {
  return existsSync(p) && lstatSync(p).isFile();
}

// Every path under dir that is a symbolic link, from dir; never followed.
function links(dir, out = [], at = dir) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = lstatSync(p);
    if (st.isSymbolicLink()) out.push(relative(at, p));
    else if (st.isDirectory()) links(p, out, at);
  }
  return out;
}

export function checkTestOnly(root) {
  const failures = [];
  const specs = /\b(?:from|import|require|URL)\s*\(?\s*(['"`])([^'"`]+)\1/g;
  const cssRefs = /@(import|plugin|config|reference|source)\s+(?!not\s)(['"])([^'"]+)\2/g;
  const lists = /\breaddir|\bglob(Sync)?\s*\(|fast-glob|tinyglobby|import\.meta\.glob/;
  for (const f of walk(root)) {
    // This file's own planted defects (selfTest) are strings, not imports.
    if (f === 'scripts/check-rules.mjs' || TEST_ONLY.test(f)) continue;
    const text = readFileSync(join(root, f), 'utf8');
    if (f.endsWith('.css')) {
      for (const m of text.matchAll(cssRefs)) {
        const t = target(f, m[3] ?? '');
        if (t !== '' && testOnly(t)) failures.push(`${f}: @${m[1]} of ${m[3]}, a test-only file`);
      }
      // Any form that brings Tailwind in (the package, or a part of it).
      if (/tailwindcss/.test(text.replace(/\/\*[\s\S]*?\*\//g, ''))) {
        if (dirname(f) !== 'src') failures.push(`${f}: a Tailwind entry outside src/ (TAILWIND_NOT's base)`);
        for (const g of TAILWIND_NOT)
          if (!new RegExp(`@source\\s+not\\s+(['"])${g.replace(/[.*]/g, '\\$&')}\\1\\s*;`).test(text))
            failures.push(`${f}: no \`@source not '${g}';\`: a class named only in a test would ship`);
      }
      continue;
    }
    if (!/\.(ts|tsx|js|jsx|mjs|cjs|html)$/.test(f)) continue;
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
    // A vite config, and the local modules it imports.
    if (/^vite[^/]*\.config\.[cm]?[jt]s$/.test(f))
      for (const g of [f, ...[...text.matchAll(specs)].map((m) => target(f, m[2] ?? ''))]) {
        if (g === '' || g.startsWith('..')) continue;
        const file = ['', '.ts', '.js', '.mjs', '.mts'].map((e) => g + e).find((c) => isFile(join(root, c)));
        if (file && lists.test(readFileSync(join(root, file), 'utf8')))
          failures.push(
            `${file} (${f}) lists a directory or globs, which could make a test-only file an input`,
          );
      }
  }
  for (const l of links(join(root, 'src'))) failures.push(`src/${l} is a symbolic link`);
  for (const dir of OUTSIDE)
    for (const f of walk(join(root, dir))) {
      if (!/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(f)) continue;
      for (const m of readFileSync(join(root, dir, f), 'utf8').matchAll(specs)) {
        const at = (m[2] ?? '').indexOf('dashboard/src/');
        if (at >= 0 && testOnly(m[2].slice(at + 'dashboard/'.length)))
          failures.push(`${join(dir, f)} imports ${m[2]}, a test-only file of the dashboard`);
      }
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
  const gone = OUTSIDE.filter((d) => !existsSync(join(root, d)));
  const outside = gone.length === 0 ? '' : ` (no ${gone.join(', ')}: not checked for test imports)`;
  console.log(`check-rules: ok (css, disable, tsc, origins, testonly)${dist}${outside}`);
}

// Each check passes on a clean planted tree and fails on its planted defect.
function selfTest() {
  // A repository in a temporary directory: the dashboard at web/dashboard,
  // the root the paths below start from. A { link } value is a symbolic link.
  const plant = (files) => {
    const root = join(mkdtempSync(join(tmpdir(), 'check-rules-')), 'web', 'dashboard');
    for (const [p, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, p)), { recursive: true });
      if (typeof text === 'string') writeFileSync(join(root, p), text);
      else symlinkSync(text.link, join(root, p));
    }
    return root;
  };
  const unplant = (root) => rmSync(join(root, '..', '..'), { recursive: true });
  const theme = [
    "@import 'tailwindcss';",
    ...TAILWIND_NOT.map((g) => `@source not '${g}';`),
    "@source '../../../internal/control/web';",
    '',
  ].join('\n');
  const clean = {
    'src/index.css': "@import './theme.css';\n",
    'src/theme.css': theme,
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
    'vite.config.ts': 'const here = (p) => fileURLToPath(new URL(p, import.meta.url));\n',
    'scripts/build.mjs': "import { x } from '../src/lib/a.ts';\n",
    '../tests-runtime/tests/lib/rt.ts': "import { a } from '../../../dashboard/src/lib/a';\n",
    '../../e2e/tests/lib/lem.ts': '// the dashboard (web/dashboard/src/test-utils.tsx) does the same\n',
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
    ['testonly', { 'src/theme.css': theme.replace("@source not './test-*.tsx';", '') }],
    ['testonly', { 'src/theme.css': theme.replace("@source not './**/*.test.ts';", '') }],
    ['testonly', { 'src/theme.css': theme.replace(/@source not .*\n/g, '') }],
    ['testonly', { 'src/lib/x.css': theme }],
    ['testonly', { 'src/index.css': "@import './theme.css';\n@plugin './test-plugin.ts';\n" }],
    ['testonly', { 'src/index.css': "@import './theme.css';\n@source './lib/a.test.tsx';\n" }],
    ['testonly', { 'scripts/build.mjs': "import { x } from '../src/test-utils.tsx';\n" }],
    ['testonly', { 'vite.config.ts': "const input = readdirSync('src').map((f) => `src/${f}`);\n" }],
    ['testonly', { 'vite.tab.config.ts': "const input = globSync('src/**/*.tsx');\n" }],
    [
      'testonly',
      {
        'vite.config.ts': "import { inputs } from './build/inputs';\n",
        'build/inputs.ts': "export const inputs = readdirSync('src');\n",
      },
    ],
    ['testonly', { 'src/theme.css': "@import 'tailwindcss/utilities';\n" }],
    ['testonly', { 'src/theme.css': '@import "tailwindcss" source(none);\n' }],
    ['testonly', { 'src/index.css': "@reference 'tailwindcss';\n" }],
    ['testonly', { 'src/lib/c.ts': { link: '../test-utils.tsx' } }],
    ['testonly', { 'src/pages': { link: '..' } }],
    [
      'testonly',
      { '../tests-runtime/tests/lib/rt.ts': "import { f } from '../../../dashboard/src/test-ui';\n" },
    ],
    [
      'testonly',
      { '../../e2e/tests/lib/lem.ts': "import { m } from '../../../web/dashboard/src/x.test';\n" },
    ],
  ];
  const failed = [];
  const root = plant(clean);
  for (const [name, fn] of Object.entries(CHECKS)) {
    const got = fn(root);
    if (got.length > 0) failed.push(`${name} fails on the clean tree: ${got.join('; ')}`);
  }
  unplant(root);
  for (const [name, defect] of cases) {
    const r = plant({ ...clean, ...defect });
    const fn = CHECKS[name];
    if (!fn || fn(r).length === 0) failed.push(`${name} passes ${JSON.stringify(defect)}`);
    unplant(r);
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
