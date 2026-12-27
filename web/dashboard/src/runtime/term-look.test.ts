// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { describe, expect, it } from 'vitest';
import { readGhostty } from '@/lib/ghostty';
import { LEM_DARK, THEMES, contrast } from '@/lib/term-themes';
import {
  CUSTOM,
  DEFAULT_PREFS,
  LOOK_KEY,
  backdropOf,
  cleanPrefs,
  loadPrefs,
  lookOf,
  withColour,
  withGhostty,
  type LookPrefs,
} from './term-look';

const store = (v: string | null): Storage =>
  ({ getItem: (k: string) => (k === LOOK_KEY ? v : null) }) as unknown as Storage;

describe('term look', () => {
  it('untouched, it is the page as it was: Lem Dark, its font and size', () => {
    expect(lookOf(DEFAULT_PREFS, true)).toEqual({
      bg: '#000000',
      fg: '#ffffff',
      cursor: '#ffffff',
      sel: '#ffffff4d',
      ansi: LEM_DARK.colours.ansi,
      lh: 100,
      weight: 400,
      pad: 4,
      shape: 'block',
      agent: { scheme: 'light', size: 14, mono: false },
    });
    expect(loadPrefs(store(null))).toEqual(DEFAULT_PREFS);
  });

  it("the Agent view is the app's light on a light or dark device, or the terminal's when chosen", () => {
    expect(lookOf(DEFAULT_PREFS, false).agent).toEqual({ scheme: 'light', size: 14, mono: false });
    expect(lookOf(DEFAULT_PREFS, true).agent).toEqual({ scheme: 'light', size: 14, mono: false });
    const p = { ...DEFAULT_PREFS, agent: { theme: 'terminal' as const, size: 18, mono: true } };
    expect(lookOf(p, true).agent).toEqual({ scheme: 'terminal', size: 18, mono: true });
    expect(lookOf(p, false).agent).toEqual({ scheme: 'terminal', size: 18, mono: true });
  });

  it("behind the frame is the page's colour under the conversation, and the terminal's wherever the terminal shows", () => {
    const look = lookOf(DEFAULT_PREFS, true);
    expect(backdropOf(look, 'agent')).toBe('var(--color-background)');
    for (const layout of ['asking', 'terminal', 'both', undefined] as const)
      expect(backdropOf(look, layout), layout).toBe(look.bg);
  });

  it('an earlier Automatic, Light or Dark reads as the app', () => {
    for (const theme of ['automatic', 'light', 'dark']) {
      const p = loadPrefs(store(JSON.stringify({ agent: { theme, size: 16, mono: true } })));
      expect(p.agent).toEqual({ theme: 'app', size: 16, mono: true });
      expect(lookOf(p, true).agent).toEqual({ scheme: 'light', size: 16, mono: true });
    }
  });

  it('keeps no Agent view value it does not take', () => {
    const bad = { theme: 'url(x)', size: '14px', mono: 'yes', bg: '#000000' };
    expect(loadPrefs(store(JSON.stringify({ agent: bad }))).agent).toEqual(DEFAULT_PREFS.agent);
    expect(loadPrefs(store(JSON.stringify({ agent: { theme: 'terminal', size: 21 } }))).agent).toEqual({
      theme: 'terminal',
      size: 14,
      mono: false,
    });
  });

  it('every theme is 16 colours of #rrggbb, its text readable on its background', () => {
    for (const t of THEMES) {
      expect(t.colours.ansi, t.name).toHaveLength(16);
      for (const c of [t.colours.bg, t.colours.fg, t.colours.cursor, ...t.colours.ansi]) {
        expect(c, t.name).toMatch(/^#[0-9a-f]{6}$/);
      }
      expect(t.colours.sel, t.name).toMatch(/^#[0-9a-f]{6}([0-9a-f]{2})?$/);
      expect(contrast(t.colours.fg, t.colours.bg), t.name).toBeGreaterThan(4);
    }
  });

  it('follows the device with a light and a dark theme', () => {
    const p = { ...DEFAULT_PREFS, follow: true, light: 'solarized-light', dark: 'nord' };
    expect(lookOf(p, false).bg).toBe('#fdf6e3');
    expect(lookOf(p, true).bg).toBe('#2e3440');
  });

  it('a colour changed makes Custom from the theme in use', () => {
    const p = withColour({ ...DEFAULT_PREFS, theme: 'dracula' }, true, { bg: '#101010' });
    expect(p.theme).toBe(CUSTOM);
    expect(lookOf(p, true).bg).toBe('#101010');
    expect(lookOf(p, true).fg).toBe('#f8f8f2');
    const f = withColour({ ...DEFAULT_PREFS, follow: true }, false, { fg: '#222222' });
    expect([f.light, f.dark]).toEqual([CUSTOM, 'lem-dark']);
  });

  it("following the device, a colour changed in one mode leaves the other mode's own", () => {
    let p: LookPrefs = { ...DEFAULT_PREFS, follow: true, light: 'solarized-light', dark: 'nord' };
    p = withColour(p, false, { fg: '#111111' });
    p = withColour(p, true, { cursor: '#ff0000' });
    expect([p.light, p.dark]).toEqual([CUSTOM, CUSTOM]);
    expect(lookOf(p, false)).toMatchObject({ bg: '#fdf6e3', fg: '#111111' });
    expect(lookOf(p, true)).toMatchObject({ bg: '#2e3440', cursor: '#ff0000' });
    // Kept and read back the same.
    expect(cleanPrefs(JSON.parse(JSON.stringify(p)))).toEqual(p);
  });

  it('a Ghostty file over the theme in use: its colours, font, size and cursor', () => {
    const r = readGhostty(
      'background = 112233\npalette = 1=#aa0000\nfont-family = Fira Code\nfont-size = 16\ncursor-style = bar',
    );
    const l = lookOf(withGhostty(DEFAULT_PREFS, true, r), true);
    expect(l.bg).toBe('#112233');
    expect(l.ansi[1]).toBe('#aa0000');
    expect(l.ansi[0]).toBe('#2e3436');
    expect([l.font, l.size, l.shape]).toEqual(['Fira Code', 16, 'bar']);
    // A font alone leaves the theme as it is.
    expect(withGhostty(DEFAULT_PREFS, true, readGhostty('font-family = Hack')).theme).toBe('lem-dark');
  });

  it('a bad value kept in storage changes nothing: each member falls back to its default', () => {
    const bad = {
      theme: 'nope',
      follow: 'yes',
      custom: { bg: 'red', fg: '#ffffff', cursor: '#ffffff', sel: '#000000', ansi: [] },
      font: 'x"; } * { color: red',
      size: 400,
      lh: 99,
      weight: 1000,
      pad: -1,
      shape: 'blink',
    };
    expect(cleanPrefs(bad)).toEqual(DEFAULT_PREFS);
    expect(loadPrefs(store('{not json'))).toEqual(DEFAULT_PREFS);
    expect(cleanPrefs({ ...DEFAULT_PREFS, theme: CUSTOM }).theme).toBe('lem-dark');
  });
});
