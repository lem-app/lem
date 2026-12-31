// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What a terminal shows, whoever draws it: xterm.js, or the rows of the row stream (term.js's
// switch, RT_TERM_ROWS=on). A spec says what it checks through these, not whose element it is.

import type { Frame, Page } from '@playwright/test';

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

export type Colours = Record<string, string[]>;
export type Box = { x: number; y: number; width: number; height: number };

/** The colours on the screen in each part of clip, which are CSS pixels from its top left; an edge
 * between two device pixels takes the one outside the grid. */
export async function coloursIn(page: Page, clip: Box, parts: Record<string, Box>): Promise<Colours> {
  const png = (await page.screenshot({ clip, scale: 'device' })).toString('base64');
  return page.evaluate(
    async ({ png, parts, width }) => {
      const img = await createImageBitmap(new Blob([Uint8Array.from(atob(png), (c) => c.charCodeAt(0))]));
      const at = new OffscreenCanvas(img.width, img.height).getContext('2d') as OffscreenCanvasRenderingContext2D;
      at.drawImage(img, 0, 0);
      const k = img.width / width;
      const out: Record<string, string[]> = {};
      for (const [name, b] of Object.entries(parts)) {
        const x = Math.ceil(b.x * k), y = Math.ceil(b.y * k);
        const d = at.getImageData(x, y, Math.floor((b.x + b.width) * k) - x, Math.floor((b.y + b.height) * k) - y).data;
        const seen = new Set<string>();
        for (let i = 0; i < d.length; i += 4) seen.add(`#${[0, 1, 2].map((j) => (d[i + j] as number).toString(16).padStart(2, '0')).join('')}`);
        out[name] = [...seen].sort();
      }
      return out;
    },
    { png, parts, width: clip.width },
  );
}
