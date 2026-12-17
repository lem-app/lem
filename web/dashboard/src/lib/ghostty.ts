// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A Ghostty theme or config file, pasted: its colours, font, size and cursor are read, every
// other line passed over. Ghostty writes a colour as #rrggbb or rrggbb; a named colour is passed
// over too.

export const FONT_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._+-]{0,63}$/;

export interface GhosttyRead {
  bg?: string;
  fg?: string;
  cursor?: string;
  sel?: string;
  // Only the 16 read: the rest of the theme's palette keeps its own.
  ansi: Map<number, string>;
  font?: string;
  size?: number;
  shape?: 'block' | 'bar' | 'underline';
}

function colour(v: string): string | null {
  const m = /^#?([0-9a-fA-F]{6})$/.exec(v);
  return m?.[1] === undefined ? null : `#${m[1].toLowerCase()}`;
}

function unquote(v: string): string {
  return v.length >= 2 && v.startsWith('"') && v.endsWith('"') ? v.slice(1, -1) : v;
}

const SHAPES: Record<string, GhosttyRead['shape']> = {
  block: 'block',
  block_hollow: 'block',
  bar: 'bar',
  underline: 'underline',
};

export function readGhostty(text: string): GhosttyRead {
  const out: GhosttyRead = { ansi: new Map() };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    const value = unquote(line.slice(eq + 1).trim());
    switch (key) {
      case 'background':
      case 'foreground':
      case 'cursor-color':
      case 'selection-background': {
        const c = colour(value);
        if (c === null) break;
        if (key === 'background') out.bg = c;
        else if (key === 'foreground') out.fg = c;
        else if (key === 'cursor-color') out.cursor = c;
        else out.sel = c;
        break;
      }
      case 'palette': {
        const m = /^(\d{1,3})\s*=\s*(\S+)$/.exec(value);
        const c = m?.[2] === undefined ? null : colour(m[2]);
        const n = m === null ? -1 : Number(m[1]);
        if (c !== null && n >= 0 && n < 16) out.ansi.set(n, c);
        break;
      }
      case 'font-family':
        // The first is the font; later ones are Ghostty's fallbacks.
        if (out.font === undefined && FONT_NAME.test(value)) out.font = value;
        break;
      case 'font-size': {
        const n = Number(value);
        if (/^\d+(\.\d+)?$/.test(value) && n >= 6 && n <= 28) out.size = Math.round(n);
        break;
      }
      case 'cursor-style': {
        if (Object.hasOwn(SHAPES, value)) out.shape = SHAPES[value];
        break;
      }
    }
  }
  return out;
}

export function readNothing(r: GhosttyRead): boolean {
  return (
    r.ansi.size === 0 && [r.bg, r.fg, r.cursor, r.sel, r.font, r.size, r.shape].every((v) => v === undefined)
  );
}
