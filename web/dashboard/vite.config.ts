// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';

const here = (p: string): string => fileURLToPath(new URL(p, import.meta.url));

/**
 * Phosphor ships each icon's six weights in one Map (dist/defs/<Name>.es.js),
 * so a bundled icon carries all six. The dashboard draws two (src/lib/icons.tsx;
 * eslint refuses any other weight), so the build keeps only those: about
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

// The dashboard imports the browser protocol modules and the wire schema
// from the repository as they are (internal/control/web, internal/protocol/
// wire): nothing is re-implemented here.
export default defineConfig({
  plugins: [react(), tailwindcss(), phosphorWeights(ICON_WEIGHTS)],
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
    // script-src 'self'; style-src 'self' (ADR-0003 §9.2).
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
    minify: process.env.LEM_DASHBOARD_MINIFY !== '0',
  },
  test: {
    environment: 'jsdom',
    globals: true,
    include: ['src/**/*.test.{ts,tsx}'],
    // Node 25 and later define their own globalThis.localStorage (undefined
    // without --localstorage-file), which shadows jsdom's. The tests use
    // jsdom's, so the workers run without Node's Web Storage.
    poolOptions: { forks: { execArgv: ['--no-experimental-webstorage'] } },
  },
});
