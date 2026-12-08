// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The tab shell's build (ADR-0014 §3.3): its own entry (tab.html), served
// on t hosts under /__lem/tab/ from dist/__lem/tab, which the dashboard's
// build runs when it is done (vite.config.ts tabShell). Plugins, aliases and
// the CSP-driven build settings are vite.config.ts's, merged.
//
//   pnpm exec vite build --config vite.tab.config.ts

import { fileURLToPath } from 'node:url';
import { mergeConfig, type Plugin } from 'vite';
import base from './vite.config.ts';

const here = (p: string): string => fileURLToPath(new URL(p, import.meta.url));

/**
 * OT-14, checked at build: the shell never asks to read the clipboard
 * (ADR-0014 §3.3; clipboard-read=() in its Permissions-Policy says the same
 * at run time). A bundle that names a clipboard read, or a paste command,
 * fails the build.
 */
export const CLIPBOARD_READ = /clipboard\s*\.\s*read|\breadText\b|execCommand\s*\(\s*["'`]paste/;

function noClipboardRead(): Plugin {
  return {
    name: 'lem-tab-no-clipboard-read',
    apply: 'build',
    generateBundle(_, bundle) {
      for (const f of Object.values(bundle))
        if (f.type === 'chunk' && CLIPBOARD_READ.test(f.code))
          this.error(`${f.fileName} reads the clipboard: the tab shell never does (ADR-0014 §3.3)`);
    },
  };
}

export default mergeConfig(base, {
  base: '/__lem/tab/',
  // public/ is the dashboard's: nothing of it belongs to the shell.
  publicDir: false,
  plugins: [noClipboardRead()],
  build: {
    outDir: 'dist/__lem/tab',
    emptyOutDir: true,
    rollupOptions: { input: here('./tab.html') },
  },
});
