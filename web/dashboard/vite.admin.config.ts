// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The admin dashboard's build: its own entry (admin.html),
// served at /admin/ from dist-admin, never part of the user dashboard's
// dist. Plugins, aliases and the CSP-driven build settings (no inlined
// assets, no preload polyfill) are vite.config.ts's, merged.
//
//   pnpm exec vite build --config vite.admin.config.ts

import { fileURLToPath } from 'node:url';
import { mergeConfig } from 'vite';
import base from './vite.config.ts';

const here = (p: string): string => fileURLToPath(new URL(p, import.meta.url));

export default mergeConfig(base, {
  base: '/admin/',
  // public/, if any, holds the user dashboard's own files: none belongs in
  // the admin bundle.
  publicDir: false,
  build: {
    outDir: 'dist-admin',
    emptyOutDir: true,
    rollupOptions: { input: here('./admin.html') },
  },
});
