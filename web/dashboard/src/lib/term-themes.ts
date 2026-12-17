// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The terminal's colour themes. Lem Dark is what the terminal page drew before themes, xterm.js's
// own colours; each other is from its authors, under the licence THIRD_PARTY_NOTICES.md records.

export interface Colours {
  bg: string;
  fg: string;
  cursor: string;
  // #rrggbb, or #rrggbbaa where the text shows through.
  sel: string;
  // Black, red, green, yellow, blue, magenta, cyan, white, then their bright ones.
  ansi: string[];
}

export interface Theme {
  id: string;
  name: string;
  light: boolean;
  colours: Colours;
}

const t = (
  id: string,
  name: string,
  light: boolean,
  bg: string,
  fg: string,
  cursor: string,
  sel: string,
  ansi: string,
) => ({
  id,
  name,
  light,
  colours: { bg, fg, cursor, sel, ansi: ansi.split(' ') },
});

export const THEMES: readonly Theme[] = [
  t(
    'lem-dark',
    'Lem Dark',
    false,
    '#000000',
    '#ffffff',
    '#ffffff',
    '#ffffff4d',
    '#2e3436 #cc0000 #4e9a06 #c4a000 #3465a4 #75507b #06989a #d3d7cf #555753 #ef2929 #8ae234 #fce94f #729fcf #ad7fa8 #34e2e2 #eeeeec',
  ),
  t(
    'lem-light',
    'Lem Light',
    true,
    '#fbfbfa',
    '#1d1f21',
    '#1d1f21',
    '#1f5fbf33',
    '#1d1f21 #c0392b #2e7d32 #8d6e00 #1f5fbf #8e44ad #00838f #8a8f98 #5c6370 #e0443a #3a9b3e #a67c00 #2f74d6 #a35bc4 #0097a7 #b8bcc4',
  ),
  t(
    'catppuccin-latte',
    'Catppuccin Latte',
    true,
    '#eff1f5',
    '#4c4f69',
    '#dc8a78',
    '#d8dae1',
    '#5c5f77 #d20f39 #40a02b #df8e1d #1e66f5 #ea76cb #179299 #acb0be #6c6f85 #de293e #49af3d #eea02d #456eff #fe85d8 #2d9fa8 #bcc0cc',
  ),
  t(
    'catppuccin-mocha',
    'Catppuccin Mocha',
    false,
    '#1e1e2e',
    '#cdd6f4',
    '#f5e0dc',
    '#353749',
    '#45475a #f38ba8 #a6e3a1 #f9e2af #89b4fa #f5c2e7 #94e2d5 #a6adc8 #585b70 #f37799 #89d88b #ebd391 #74a8fc #f2aede #6bd7ca #bac2de',
  ),
  t(
    'dracula',
    'Dracula',
    false,
    '#282a36',
    '#f8f8f2',
    '#f8f8f2',
    '#44475a',
    '#21222c #ff5555 #50fa7b #f1fa8c #bd93f9 #ff79c6 #8be9fd #f8f8f2 #6272a4 #ff6e6e #69ff94 #ffffa5 #d6acff #ff92df #a4ffff #ffffff',
  ),
  t(
    'gruvbox-dark',
    'Gruvbox Dark',
    false,
    '#282828',
    '#ebdbb2',
    '#ebdbb2',
    '#665c54',
    '#282828 #cc241d #98971a #d79921 #458588 #b16286 #689d6a #a89984 #928374 #fb4934 #b8bb26 #fabd2f #83a598 #d3869b #8ec07c #ebdbb2',
  ),
  t(
    'nord',
    'Nord',
    false,
    '#2e3440',
    '#d8dee9',
    '#eceff4',
    '#434c5e',
    '#3b4252 #bf616a #a3be8c #ebcb8b #81a1c1 #b48ead #88c0d0 #e5e9f0 #596377 #bf616a #a3be8c #ebcb8b #81a1c1 #b48ead #8fbcbb #eceff4',
  ),
  t(
    'one-dark',
    'One Dark',
    false,
    '#21252b',
    '#abb2bf',
    '#528bff',
    '#323844',
    '#21252b #e06c75 #98c379 #e5c07b #61afef #c678dd #56b6c2 #abb2bf #767676 #e06c75 #98c379 #e5c07b #61afef #c678dd #56b6c2 #abb2bf',
  ),
  t(
    'rose-pine',
    'Rosé Pine',
    false,
    '#191724',
    '#e0def4',
    '#e0def4',
    '#403d52',
    '#26233a #eb6f92 #31748f #f6c177 #9ccfd8 #c4a7e7 #ebbcba #e0def4 #6e6a86 #eb6f92 #31748f #f6c177 #9ccfd8 #c4a7e7 #ebbcba #e0def4',
  ),
  t(
    'solarized-dark',
    'Solarized Dark',
    false,
    '#002b36',
    '#839496',
    '#839496',
    '#073642',
    '#073642 #dc322f #859900 #b58900 #268bd2 #d33682 #2aa198 #eee8d5 #002b36 #cb4b16 #586e75 #657b83 #839496 #6c71c4 #93a1a1 #fdf6e3',
  ),
  t(
    'solarized-light',
    'Solarized Light',
    true,
    '#fdf6e3',
    '#657b83',
    '#657b83',
    '#eee8d5',
    '#073642 #dc322f #859900 #b58900 #268bd2 #d33682 #2aa198 #eee8d5 #002b36 #cb4b16 #586e75 #657b83 #839496 #6c71c4 #93a1a1 #fdf6e3',
  ),
  t(
    'tokyo-night',
    'Tokyo Night',
    false,
    '#1a1b26',
    '#c0caf5',
    '#c0caf5',
    '#283457',
    '#15161e #f7768e #9ece6a #e0af68 #7aa2f7 #bb9af7 #7dcfff #a9b1d6 #414868 #ff899d #9fe044 #faba4a #8db0ff #c7a9ff #a4daff #c0caf5',
  ),
];

export const LEM_DARK: Theme = THEMES.find((x) => x.id === 'lem-dark') as Theme;

export function themeById(id: string): Theme | undefined {
  return THEMES.find((x) => x.id === id);
}

// WCAG's contrast ratio, 1 to 21.
export function contrast(a: string, b: string): number {
  const lum = (h: string) => {
    const [r, g, bl] = [1, 3, 5].map((i) => {
      const c = parseInt(h.slice(i, i + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    }) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [x, y] = [lum(a), lum(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
