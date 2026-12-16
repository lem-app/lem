// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What a terminal shows, whoever draws it: xterm.js, or the rows of the row stream (term.js's
// switch, RT_TERM_ROWS=on). A spec says what it checks through these, not whose element it is.

import type { Frame } from '@playwright/test';

/** The grid's element: the rows where they are drawn, else xterm.js's screen. */
export const GRID = '.lem-rows, .xterm:not(:has(.lem-rows)) .xterm-screen';

/** The rows are drawn in place of xterm.js's screen in this run. */
export const ROWS_ON = (process.env.RT_TERM_ROWS || process.env.E2E_TERM_ROWS || '') === 'on';

export interface Shown {
  by: 'rows' | 'xterm';
  box: { left: number; top: number; width: number; height: number };
  cols: number;
  rows: number;
  lines: string[];
  cursor: { x: number; y: number };
  screen: string;
}

/** What the terminal in f shows now (lib/term-hook.ts). */
export function shown(f: Frame): Promise<Shown> {
  return f.evaluate(() => (window as unknown as { __lemT: { screen(): Shown } }).__lemT.screen());
}
