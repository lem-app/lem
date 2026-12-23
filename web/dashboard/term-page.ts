// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The terminal page's modules (internal/control/web) as few files, into dist/__lem/term, which the
// control plane serves at the page's hashed path (internal/cp/serve). A pane is a frame of its own,
// so each module a request of its own was a request a pane, against the terminator's limit an
// address. The sources stay modules, which the tests load as they are; nothing is minified, so what
// is served can be read beside them.

import { fileURLToPath } from 'node:url';
import { build } from 'rolldown';

const here = (p: string): string => fileURLToPath(new URL(p, import.meta.url));
const source = (name: string): string => here(`../../internal/control/web/${name}`);

/** Each page's module, and what it loads later by import(): a file each. */
const PAGES = {
  'term.js': [
    'agent-ask.js',
    'agent-sessions.js',
    'agent-start.js',
    'agent-view.js',
    'markdown.js',
    'open-stream.js',
    'svg.js',
    'term-rows.js',
  ],
  'machine.js': [],
};

export async function buildTermPage(): Promise<void> {
  for (const [page, later] of Object.entries(PAGES)) {
    const { output } = await build({
      input: source(page),
      // The server fills its placeholders in: built in, a comparison with one could be decided here.
      external: [/\/lem-config\.js$/],
      preserveEntrySignatures: false,
      treeshake: false,
      output: {
        dir: here('./dist/__lem/term'),
        entryFileNames: '[name].js',
        chunkFileNames: '[name].js',
        minify: false,
        banner: '// SPDX-License-Identifier: AGPL-3.0-or-later\n// Copyright (c) 2025 Lem',
      },
    });
    const made = output.map((f) => f.fileName).sort();
    const meant = [page, ...later].sort();
    if (made.join() !== meant.join())
      throw new Error(
        `term-page: ${page} built as ${made.join(', ')}, not ${meant.join(', ')}: every file is a request a pane. ` +
          `Name a new import() in PAGES (web/dashboard/term-page.ts); a module two files share belongs in one of them.`,
      );
  }
}
