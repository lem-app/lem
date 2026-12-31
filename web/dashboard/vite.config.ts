// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';
import { buildTermPage } from './term-page.ts';

const here = (p: string): string => fileURLToPath(new URL(p, import.meta.url));

/**
 * Phosphor ships each icon's six weights in one Map (dist/defs/<Name>.es.js),
 * so a bundled icon carries all six. The dashboard draws two (the design system's
 * react/icons.tsx; eslint refuses any other weight), so the build keeps only those: about
 * two thirds of the icons' bytes. A file not of the expected shape fails the
 * build rather than ship an icon with a weight missing. Build only: the dev
 * server and Vitest use the package as published.
 */
const ICON_WEIGHTS = ['bold', 'regular'];
function phosphorWeights(keep: readonly string[]): Plugin {
  const all = ['bold', 'duotone', 'fill', 'light', 'regular', 'thin'];
  const entry = /\n {2}\[\n {4}"(\w+)",\n/g;
  return {
    name: 'lem-phosphor-weights',
    apply: 'build',
    transform(code, id) {
      if (!/\/@phosphor-icons\/react\/dist\/defs\/\w+\.es\.js$/.test(id)) return null;
      const starts = [...code.matchAll(entry)].map((m) => ({ at: m.index, weight: m[1] }));
      const end = code.indexOf('\n]);', starts.at(-1)?.at ?? 0);
      if (starts.map((s) => s.weight).join() !== all.join() || end < 0)
        throw new Error(`lem-phosphor-weights: ${id} is not of the expected shape`);
      let out = code.slice(0, starts[0]?.at);
      starts.forEach((s, i) => {
        if (keep.includes(s.weight)) out += code.slice(s.at, starts[i + 1]?.at ?? end);
      });
      return { code: out + code.slice(end), map: null };
    },
  };
}

/**
 * The tab shell is a second build of this source, its own
 * entry (tab.html) with base /__lem/tab/ into dist/__lem/tab: the control
 * plane serves a t host that directory and nothing else of the dashboard.
 * The dashboard's own build (base /) runs it once it is written, so every
 * `vite build` of the dashboard (CI, the images, the harnesses) makes both;
 * the admin build (base /admin/) and the shell's own do not
 * (vite.tab.config.ts).
 */
function tabShell(): Plugin {
  let base = '/';
  return {
    name: 'lem-tab-shell',
    apply: 'build',
    configResolved(c) {
      base = c.base;
    },
    async closeBundle() {
      if (base !== '/') return;
      const { build } = await import('vite');
      await build({ configFile: here('./vite.tab.config.ts') });
    },
  };
}

/** The terminal's page (term-page.ts), made by the dashboard's own build as the tab shell is. */
function termPage(): Plugin {
  let base = '/';
  return {
    name: 'lem-term-page',
    apply: 'build',
    configResolved(c) {
      base = c.base;
    },
    async closeBundle() {
      if (base === '/') await buildTermPage();
    },
  };
}

// The dashboard imports the browser protocol modules and the wire schema
// from the repository as they are (internal/control/web, internal/protocol/
// wire): nothing is re-implemented here.
export default defineConfig({
  plugins: [react(), tailwindcss(), phosphorWeights(ICON_WEIGHTS), tabShell(), termPage()],
  resolve: {
    alias: {
      '@lem/runtime': here('../../internal/control/web'),
      '@lem/schema': here('../../internal/protocol/wire/schema.json'),
      '@': here('./src'),
    },
  },
  server: { fs: { allow: [here('../..')] } },
  build: {
    // No inline scripts or styles, so the dashboard runs under
    // script-src 'self'; style-src 'self'.
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
    // The licence notices of what is bundled ship in the bundle: no other file carries them.
    rolldownOptions: { output: { comments: { legal: true } } },
  },
  test: {
    environment: 'jsdom',
    // The icon package's index loads thousands of modules, which every test
    // file that draws an icon would load one by one, seconds a file: bundled
    // once for the run, they load as one.
    deps: { optimizer: { client: { enabled: true, include: ['@phosphor-icons/react'] } } },
    globals: true,
    include: ['src/**/*.test.{ts,tsx}'],
    // Node 25 and later define their own globalThis.localStorage (undefined
    // without --localstorage-file), which shadows jsdom's. The tests use
    // jsdom's, so the workers run without Node's Web Storage.
    execArgv: ['--no-experimental-webstorage'],
    // One worker a core is no faster past 32, and a few runs at once on a large
    // machine then starve each other until tests that wait for nothing run into
    // the time limit.
    maxWorkers: Math.min(32, Math.max(1, availableParallelism() - 1)),
  },
});
