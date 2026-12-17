// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Well-known terminal fonts, offered where this device has them. A font is taken as installed
// when text in it measures otherwise than in the generic family it would fall back to.

export const KNOWN_FONTS = [
  'Berkeley Mono',
  'Cascadia Code',
  'Cascadia Mono',
  'Commit Mono',
  'Consolas',
  'DejaVu Sans Mono',
  'Fira Code',
  'Fira Mono',
  'FiraCode Nerd Font',
  'Geist Mono',
  'Hack',
  'Hack Nerd Font',
  'IBM Plex Mono',
  'Inconsolata',
  'Iosevka',
  'JetBrains Mono',
  'JetBrainsMono Nerd Font',
  'Liberation Mono',
  'Menlo',
  'MesloLGS NF',
  'Monaco',
  'Monaspace Neon',
  'Noto Sans Mono',
  'Roboto Mono',
  'SF Mono',
  'Source Code Pro',
  'Ubuntu Mono',
  'Victor Mono',
] as const;

let found: string[] | null = null;

export function installedFonts(): string[] {
  if (found !== null) return found;
  let ctx: CanvasRenderingContext2D | null = null;
  try {
    ctx = document.createElement('canvas').getContext('2d');
  } catch {
    ctx = null;
  }
  if (ctx === null) return [];
  const sample = 'mmmmmmmmmwwwwwwwlli10OQ@#';
  const width = (font: string) => {
    ctx.font = font;
    return ctx.measureText(sample).width;
  };
  const bases = ['monospace', 'serif', 'sans-serif'].map((b) => [b, width(`72px ${b}`)] as const);
  found = KNOWN_FONTS.filter((name) => bases.some(([b, w]) => width(`72px "${name}", ${b}`) !== w));
  return found;
}
