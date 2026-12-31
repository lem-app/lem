// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The dashboard rules, as a check. From web/dashboard:
//
//   node scripts/check-rules.mjs --self-test   each check fails on a planted tree
//   node scripts/check-rules.mjs               this tree; after `vite build`, also dist
//
//   1. css: no hand-written CSS. The only stylesheets are the Tailwind
//      entries (CSS_ENTRIES): theme.css (Tailwind and the design system's
//      theme; the tab shell's) and index.css (the dashboards', on theme.css),
//      and the design system's own.
//   2. disable: `any` and the `!` non-null assertion are ESLint errors
//      (eslint.config.js); a comment that turns either off, or turns off
//      every rule, says why after ` -- `. The design system's too.
//   3. tsc: every tsc in package.json's scripts and the Dockerfile is
//      `tsc -b` (the solution-style tsconfig.json makes a bare `tsc` check
//      no file and pass).
//   4. origins: no built asset (dist) references an external origin.
//      The allowed strings load nothing: XML namespaces,
//      React's error-message links, Tailwind's licence comment, the
//      `https://a${core}` template that builds app origins, and
//      http://localhost, the device's own address that a localhost link in a
//      terminal opens on when the user asks for it there. One more, in one
//      form only: the pattern, its dots escaped, that says a browser's push
//      endpoint is at https://web.push.apple.com (PUSH_ENDPOINT). The page
//      never connects there, and its content security policy forbids it: the
//      pattern is compared with the address the browser's own push
//      subscription gives. The same address written as a URL is refused, and
//      so is the pattern of any other host.
//   5. testonly: no build reaches a test-only file (TEST_ONLY: the
//      *.test.ts(x) files and the src/test-*.ts(x) helpers, and the design
//      system's tests and catalog). CI plans the
//      dashboard check alone for a change to them (scripts/ci-table.txt), so
//      a build that read one would ship what no other suite tested. No other
//      file of the dashboard (its configs, entries and scripts included),
//      of web/tests-runtime or of e2e imports one; no CSS imports one; each
//      Tailwind entry excludes them from its sources (TAILWIND_NOT), or a
//      class named only in a test would reach the shipped CSS; no source
//      globs or builds an import path, and no vite config lists a
//      directory, either of which could reach one; nothing under src or the
//      design system's react is a symbolic link, which could make one of them another file.
//   6. notices: each built bundle (the dashboard's and the tab shell's in
//      dist, the admin dashboard's in dist-admin where it is built) carries
//      the licence notices of the React packages in it (NOTICES): no other
//      file we ship does, and a bundler may drop comments by default.
//   7. copies: what is written out where the design system's stylesheets do not
//      reach is still the design system's: each document's theme-color, the
//      Agent view's light look (agent.css), and the colours and the logo of the
//      control plane's sign-in pages (outcome.go).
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

const SKIP_DIRS = new Set(['node_modules', 'dist', 'dist-admin', '.git']);
const ORIGINS_ALLOWED = new Set(['www.w3.org', 'react.dev', 'tailwindcss.com', 'a', 'localhost']);
// The terminal's page (dist/__lem/term) names a program's loopback address and its own tab's origin.
const ORIGINS_TERM = new Set(['127.0.0.1', 't']);
// The push service's origin as a pattern writes it, each dot behind the
// backslashes of however many string literals it sits in, up to its path.
const PUSH_ENDPOINT = /https:\/\/web\\+\.push\\+\.apple\\+\.com\//g;
const NOTICES = ['react', 'react-jsx-runtime', 'react-dom', 'react-dom-client', 'scheduler'];
const DOCUMENTS = ['index.html', 'tab.html', 'admin.html'];
const DESIGN = '../design-system';
const CSS_ENTRIES = [
  'src/index.css',
  'src/theme.css',
  ...['tokens.css', 'theme.css', 'fonts.css', 'catalog/catalog.css'].map((f) => `${DESIGN}/${f}`),
];
const AGENT_CSS = '../../internal/control/web/agent.css';
const AGENT_LIGHT = {
  '--ag-bg': '--color-background',
  '--ag-fg': '--color-foreground',
  '--ag-mute': '--color-muted-foreground',
  '--ag-edge': '--color-border',
  '--ag-fill': '--color-subtle',
  '--ag-control': '--color-input',
  '--ag-lift': '--color-surface',
};
const SIGN_IN = '../../internal/cp/auth/outcome.go';
const OFF_RULES = ['@typescript-eslint/no-explicit-any', '@typescript-eslint/no-non-null-assertion'];

// The same pattern as class dashboard-test in scripts/ci-table.txt, from the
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

const withDesign = (root) => [...walk(root), ...walk(join(root, DESIGN)).map((f) => `${DESIGN}/${f}`)];

export function checkCss(root) {
  const failures = [];
  for (const f of withDesign(root)) {
    if (!/\.(css|scss|sass|less|styl)$/.test(f)) continue;
    if (!CSS_ENTRIES.includes(f))
      failures.push(`${f}: hand-written CSS; style with Tailwind and @lem/design-system`);
  }
  return failures;
}

export function checkDisables(root) {
  const failures = [];
  for (const f of withDesign(root)) {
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
    const text = readFileSync(join(dist, f), 'latin1').replace(PUSH_ENDPOINT, '');
    const allowed = f.startsWith('__lem/term/') ? ORIGINS_ALLOWED.union(ORIGINS_TERM) : ORIGINS_ALLOWED;
    for (const m of text.matchAll(/https?:\/\/([a-zA-Z0-9.-]+)/g))
      if (!allowed.has(m[1] ?? '')) failures.push(`dist/${f} references ${m[0]}`);
  }
  return failures;
}

export function checkNotices(root) {
  const failures = [];
  const tab = 'dist/__lem/tab';
  const bundles = [];
  if (existsSync(join(root, 'dist'))) bundles.push('dist', tab);
  if (existsSync(join(root, 'dist-admin'))) bundles.push('dist-admin');
  for (const b of bundles) {
    const js = walk(join(root, b))
      .filter((f) => f.endsWith('.js') && !(b === 'dist' && f.startsWith('__lem/tab/')))
      .map((f) => readFileSync(join(root, b, f), 'utf8'))
      .join('\n');
    const comments = js.match(/\/\*[\s\S]*?\*\//g) ?? [];
    for (const n of NOTICES)
      if (
        !comments.some(
          (c) => c.includes('@license') && c.includes(` ${n}.production.js\n`) && c.includes('Copyright'),
        )
      )
        failures.push(`${b} has lost the licence notice of ${n}`);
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
  if (/^\.\.\/design-system\/(test|catalog)\//.test(p)) return true;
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
  for (const dir of ['src', `${DESIGN}/react`]) {
    for (const l of links(join(root, dir))) failures.push(`${dir}/${l} is a symbolic link`);
    for (const f of walk(join(root, dir)).map((name) => `${dir}/${name}`))
      if (
        !TEST_ONLY.test(f) &&
        /\.(ts|tsx|js|jsx|mjs|cjs|html)$/.test(f) &&
        /import\.meta\.glob|\bimport\s*\(\s*(?!['"])/.test(readFileSync(join(root, f), 'utf8'))
      )
        failures.push(`${f} globs or builds an import path, which could reach a test-only file`);
  }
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

export function checkCopies(root) {
  const failures = [];
  const read = (f) => readFileSync(join(root, f), 'utf8');
  const tokens = Object.fromEntries(
    [...read(`${DESIGN}/tokens.css`).matchAll(/^ *(--[\w-]+): (.+);$/gm)].map((m) => [m[1], m[2]]),
  );
  const hold = (f, what, got, token) => {
    if (got === undefined || got !== tokens[token])
      failures.push(`${f}: ${what} is ${got}, and ${token} of the design system is ${tokens[token]}`);
  };
  for (const f of DOCUMENTS)
    hold(f, 'theme-color', /name="theme-color" content="([^"]+)"/.exec(read(f))?.[1], '--color-background');

  const agent = read(AGENT_CSS);
  const light = /\[data-agent-look="light"\] \{([^}]*)\}/.exec(agent)?.[1] ?? '';
  for (const [name, token] of Object.entries(AGENT_LIGHT))
    hold(AGENT_CSS, name, new RegExp(`${name}: ([^;]+);`).exec(light)?.[1], token);
  hold(
    AGENT_CSS,
    '--card-fill',
    /="light"\] \.lem-agent-decide \{ --card-fill: ([^;]+);/.exec(agent)?.[1],
    '--color-subtle',
  );
  hold(AGENT_CSS, '--ag-ring', /--ag-ring: (#[^;]+);/.exec(agent)?.[1], '--color-ring');
  hold(AGENT_CSS, '--ag-font', /--ag-font: ('[^;]+);/.exec(agent)?.[1], '--font-sans');
  hold(
    AGENT_CSS,
    '--ag-mono',
    /--ag-mono: var\(--lem-agent-code, (ui-[^;]+)\);/.exec(agent)?.[1],
    '--font-mono',
  );

  const page = read(SIGN_IN);
  hold(
    SIGN_IN,
    "the page's background",
    /body\{[^}]*background:([^;]+);/.exec(page)?.[1],
    '--color-background',
  );
  const colours = new Set(Object.values(tokens));
  for (const [colour] of page.matchAll(
    /#[0-9a-f]{3,8}\b|\b(rgb|hsl|hwb|lab|lch|oklab|oklch|color)\([^)]*\)/gi,
  ))
    if (!colours.has(colour.length === 4 ? colour.replace(/[0-9a-f]/gi, '$&$&') : colour))
      failures.push(`${SIGN_IN}: ${colour} is no colour of the design system, as tokens.css writes it`);
  const shapes = (svg) => [...svg.matchAll(/points="([^"]+)"/g)].map((m) => m[1]).join();
  if (shapes(page) === '' || shapes(page) !== shapes(read(`${DESIGN}/brand/lem-black.svg`)))
    failures.push(`${SIGN_IN}: its logo is not brand/lem-black.svg of the design system`);
  return failures;
}

const CHECKS = {
  css: checkCss,
  disable: checkDisables,
  tsc: checkTsc,
  origins: checkOrigins,
  testonly: checkTestOnly,
  notices: checkNotices,
  copies: checkCopies,
};

function run(root) {
  const failures = Object.entries(CHECKS).flatMap(([name, fn]) => fn(root).map((f) => `${name}: ${f}`));
  if (failures.length > 0) {
    console.error('check-rules: FAIL');
    for (const f of failures) console.error(`  ${f}`);
    process.exit(1);
  }
  const dist = existsSync(join(root, 'dist')) ? '' : ' (no dist: origins and notices not checked)';
  const gone = OUTSIDE.filter((d) => !existsSync(join(root, d)));
  const outside = gone.length === 0 ? '' : ` (no ${gone.join(', ')}: not checked for test imports)`;
  console.log(`check-rules: ok (css, disable, tsc, origins, testonly, notices, copies)${dist}${outside}`);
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
  const notices = NOTICES.map(
    (n) => `/**\n * @license React\n * ${n}.production.js\n *\n * Copyright (c) Meta\n */\n`,
  );
  const themeColor = '<meta name="theme-color" content="#fcfbf7" />\n';
  const design = { ...Object.fromEntries(Object.values(AGENT_LIGHT).map((t, i) => [t, `#00000${i}`])) };
  design['--color-background'] = '#fcfbf7';
  design['--color-surface'] = '#ffffff';
  design['--color-ring'] = '#ff4900';
  design['--font-sans'] = "'Instrument Sans', sans-serif";
  design['--font-mono'] = 'ui-monospace, monospace';
  const tokens = Object.entries(design)
    .map(([k, v]) => `  ${k}: ${v};\n`)
    .join('');
  const agent =
    `body { --ag-ring: ${design['--color-ring']}; --ag-font: ${design['--font-sans']}; ` +
    `--ag-mono: var(--lem-agent-code, ${design['--font-mono']}); }\n` +
    `body[data-agent-look="light"] { ${Object.entries(AGENT_LIGHT)
      .map(([k, t]) => `${k}: ${design[t]};`)
      .join(' ')} }\n` +
    `body[data-agent-look="light"] .lem-agent-decide { --card-fill: ${design['--color-subtle']}; }\n`;
  const logo = '<svg><polygon points="0 832 512 832"/></svg>\n';
  const signIn = `const css = \`body{background:#fcfbf7;color:#fff}\`\nconst logo = \`${logo}\`\n`;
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
    'dist/assets/index.js': notices.join('x();\n'),
    'dist/__lem/tab/assets/tab.js': notices.join('x();\n'),
    'dist-admin/assets/admin.js': notices.join('x();\n'),
    'dist/__lem/term/term.js': 'a=`http://127.0.0.1${port}`;b=`https://t${core}`',
    'dist/index.js':
      'x="http://www.w3.org/2000/svg";y=`https://a${core}`;z="https://react.dev/errors/1";' +
      'p="^https://web\\\\.push\\\\.apple\\\\.com/[a-z]+$";q=/^https:\\/\\/web\\.push\\.apple\\.com\\//',
    'index.html': `${themeColor}<script type="module" src="/src/main.tsx"></script>\n`,
    'tab.html': themeColor,
    'admin.html': themeColor,
    [`${DESIGN}/tokens.css`]: tokens,
    [`${DESIGN}/brand/lem-black.svg`]: logo,
    [AGENT_CSS]: agent,
    [SIGN_IN]: signIn,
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
    ['css', { [`${DESIGN}/react/x.css`]: '.x {}\n' }],
    ['disable', { 'src/b.ts': '// eslint-disable-next-line @typescript-eslint/no-explicit-any\n' }],
    ['disable', { [`${DESIGN}/react/b.tsx`]: '/* eslint-disable */\n' }],
    ['disable', { 'src/b.tsx': '  /* eslint-disable @typescript-eslint/no-non-null-assertion */\n' }],
    ['disable', { 'src/b.ts': '/* eslint-disable */\n' }],
    ['disable', { 'src/b.ts': '// eslint-disable-line @typescript-eslint/no-explicit-any --\n' }],
    ['tsc', { 'package.json': JSON.stringify({ scripts: { 'type-check': 'tsc --noEmit' } }) }],
    ['tsc', { Dockerfile: 'CMD ["sh", "-c", "pnpm exec tsc --noEmit; pnpm exec eslint ."]\n' }],
    ['origins', { 'dist/assets/x.js': 'fetch("https://cdn.example.com/x.js")' }],
    ['origins', { 'dist/assets/x.js': 'a=`http://127.0.0.1${port}`' }],
    ['origins', { 'dist/__lem/term/term.js': 'import("https://cdn.example.com/x.js")' }],
    ['origins', { 'dist/index.html': '<link href="http://fonts.googleapis.com/css">' }],
    // The push service's address as a URL the page could use is no pattern.
    ['origins', { 'dist/assets/x.js': 'fetch("https://web.push.apple.com/abc")' }],
    // Any other push host, written the same way, and a host that only begins like the one.
    ['origins', { 'dist/assets/x.js': 'p="^https://fcm\\\\.googleapis\\\\.com/"' }],
    ['origins', { 'dist/assets/x.js': 'p="^https://api\\\\.push\\\\.apple\\\\.com/"' }],
    ['origins', { 'dist/assets/x.js': 'p="^https://web\\\\.push\\\\.apple\\\\.com\\\\.evil\\\\.example/"' }],
    ['notices', { 'dist/assets/index.js': 'x();\n' }],
    ['notices', { 'dist/__lem/tab/assets/tab.js': 'x();\n' }],
    ['notices', { 'dist-admin/assets/admin.js': 'x();\n' }],
    ...notices.map((n) => ['notices', { 'dist/assets/index.js': notices.filter((m) => m !== n).join('') }]),
    ['copies', { 'tab.html': themeColor.replace('#fcfbf7', '#ffffff') }],
    ['copies', { 'admin.html': '' }],
    ['copies', { [`${DESIGN}/tokens.css`]: tokens.replace('#fcfbf7', '#fcfbf8') }],
    ['copies', { [AGENT_CSS]: agent.replace('--ag-edge: #', '--ag-edge: #1') }],
    ['copies', { [AGENT_CSS]: agent.replace('light', 'dark') }],
    ['copies', { [AGENT_CSS]: agent.replace('#ff4900', '#ff4901') }],
    ['copies', { [AGENT_CSS]: agent.replace("'Instrument Sans'", "'Inter'") }],
    ['copies', { [AGENT_CSS]: agent.replace('ui-monospace', 'ui-serif') }],
    ['copies', { [AGENT_CSS]: agent.replace('--card-fill: #', '--card-fill: #1') }],
    ['copies', { [SIGN_IN]: signIn.replace('#fcfbf7', '#fff') }],
    ['copies', { [SIGN_IN]: signIn.replace('#fff', '#eee') }],
    ['copies', { [SIGN_IN]: signIn.replace('#fff', '#FFE') }],
    ['copies', { [SIGN_IN]: signIn.replace('#fff', 'rgb(1,2,3)') }],
    [
      'copies',
      {
        [SIGN_IN]: signIn.replace('points', 'd'),
        [`${DESIGN}/brand/lem-black.svg`]: logo.replace('points', 'd'),
      },
    ],
    ['copies', { [SIGN_IN]: signIn.replace('512', '513') }],
    ['testonly', { 'src/lib/b.ts': "import { render } from '@/test-utils';\n" }],
    ['testonly', { 'src/lib/b.ts': "import { x } from '../test-workspace.tsx';\n" }],
    ['testonly', { 'src/lib/b.ts': "import { x } from '../../../design-system/test/x';\n" }],
    ['testonly', { 'src/lib/b.ts': "export * from './a.test';\n" }],
    ['testonly', { 'src/lib/b.ts': "import type { X } from '@/components/x/y.test.tsx';\n" }],
    ['testonly', { 'src/lib/b.ts': "await import('@/test-sharing');\n" }],
    ['testonly', { 'vite.config.ts': "import { f } from './src/test-layout.ts';\n" }],
    ['testonly', { 'tab.html': '<script type="module" src="/src/test-utils.tsx"></script>\n' }],
    ['testonly', { 'src/lib/b.ts': "const all = import.meta.glob('/src/**/*.tsx');\n" }],
    ['testonly', { 'src/lib/b.ts': 'const m = await import(`./pages/${name}.tsx`);\n' }],
    ['testonly', { [`${DESIGN}/react/kbd.tsx`]: "const all = import.meta.glob('../test/*.tsx');\n" }],
    ['testonly', { [`${DESIGN}/react/kbd.tsx`]: 'const m = await import(`../test/${name}.tsx`);\n' }],
    ['testonly', { [`${DESIGN}/react/kbd.tsx`]: { link: '../test/menu.test.tsx' } }],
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
