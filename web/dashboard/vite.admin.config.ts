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

// The admin dashboard's build (ADR-0012 §4): its own entry (admin.html),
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
  // public/ holds the user dashboard's own files (the tab shell's
  // document): none belongs in the admin bundle.
  publicDir: false,
  build: {
    outDir: 'dist-admin',
    emptyOutDir: true,
    rollupOptions: { input: here('./admin.html') },
  },
});
