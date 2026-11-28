// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

const here = (p: string): string => fileURLToPath(new URL(p, import.meta.url));

// The dashboard imports the browser protocol modules and the wire schema
// from the repository as they are (internal/control/web, internal/protocol/
// wire): nothing is re-implemented here.
export default defineConfig({
  plugins: [react(), tailwindcss()],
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
  },
});
