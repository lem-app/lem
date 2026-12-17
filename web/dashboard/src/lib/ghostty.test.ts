// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { describe, expect, it } from 'vitest';
import { readGhostty, readNothing } from './ghostty';

describe('readGhostty', () => {
  it('reads a theme file as Ghostty writes it, with or without #', () => {
    const r = readGhostty(
      [
        'palette = 0=#45475a',
        'palette = 1=#F38BA8',
        'palette = 15=#bac2de',
        'background = 1e1e2e',
        'foreground = cdd6f4',
        'cursor-color = f5e0dc',
        'cursor-text = 11111b',
        'selection-background = 353749',
        'selection-foreground = cdd6f4',
        'split-divider-color = 313244',
      ].join('\n'),
    );
    expect(r.bg).toBe('#1e1e2e');
    expect(r.fg).toBe('#cdd6f4');
    expect(r.cursor).toBe('#f5e0dc');
    expect(r.sel).toBe('#353749');
    expect([...r.ansi]).toEqual([
      [0, '#45475a'],
      [1, '#f38ba8'],
      [15, '#bac2de'],
    ]);
  });

  it('reads the font, its size and the cursor from a config, and passes over the rest', () => {
    const r = readGhostty(
      [
        '# my config',
        'theme = catppuccin-mocha',
        'font-family = "JetBrains Mono"',
        'font-family = Symbols Nerd Font',
        'font-size = 13.5',
        'cursor-style = block_hollow',
        'cursor-style-blink = true',
        'window-padding-x = 8',
        'keybind = ctrl+a=reload_config',
      ].join('\r\n'),
    );
    expect(r.font).toBe('JetBrains Mono');
    expect(r.size).toBe(14);
    expect(r.shape).toBe('block');
    expect(r.ansi.size).toBe(0);
    expect(r.bg).toBeUndefined();
  });

  it('passes over what it cannot take: named colours, the palette past 15, bad sizes and names', () => {
    const r = readGhostty(
      [
        'background = red',
        'foreground = #fff',
        'palette = 16=#ffffff',
        'palette = 200=#ffffff',
        'palette = 3=rgb(1,2,3)',
        'font-size = 99',
        'font-family = x"; } body { color: red',
        'cursor-style = constructor',
        'cursor-style = __proto__',
        'no equals sign here',
      ].join('\n'),
    );
    expect(readNothing(r)).toBe(true);
  });

  it('takes the first font it can use', () => {
    expect(readGhostty('font-family = Bad;Name\nfont-family = Fira Code').font).toBe('Fira Code');
  });

  it('a cursor shape it knows', () => {
    expect(readGhostty('cursor-style = bar').shape).toBe('bar');
    expect(readGhostty('cursor-style = underline').shape).toBe('underline');
  });
});
