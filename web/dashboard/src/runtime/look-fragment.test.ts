// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { describe, expect, it } from 'vitest';
import { FONT_NAME } from '@/lib/ghostty';
import { THEMES, type Colours } from '@/lib/term-themes';
import { decodeLook, encodeLook, MAX_LOOK, takeLook } from './look-fragment';
import { BOUNDS, CUSTOM, DEFAULT_PREFS, type LookPrefs } from './term-look';

const own = (n: number, sel = `#${'ab'.repeat(4)}`): Colours => ({
  bg: '#0a0b0c',
  fg: `#${String(n).repeat(6)}`,
  cursor: '#ffffff',
  sel,
  ansi: Array.from({ length: 16 }, (_, i) => `#${i.toString(16).repeat(6)}`),
});

// Every member at its longest: three colour sets, eight-digit selections, a 64-character font.
const longest = (): LookPrefs => {
  const id = [...THEMES].sort((a, b) => b.id.length - a.id.length)[0]?.id ?? '';
  return {
    theme: CUSTOM,
    follow: true,
    light: id,
    dark: id,
    custom: own(1),
    customLight: own(2),
    customDark: own(3),
    font: `A${'b'.repeat(63)}`,
    size: BOUNDS.size[1],
    lh: BOUNDS.lh[1],
    weight: BOUNDS.weight[1],
    pad: BOUNDS.pad[1],
    shape: 'underline',
    agent: { theme: 'terminal', size: BOUNDS.agentSize[1], mono: true },
  };
};

describe('the look handed to an own tab', () => {
  it('reads back what was written, for the default and the longest prefs', () => {
    for (const p of [
      DEFAULT_PREFS,
      longest(),
      { ...DEFAULT_PREFS, custom: own(4, '#123456'), theme: CUSTOM },
    ]) {
      expect(decodeLook(encodeLook(p))).toEqual(p);
    }
    expect(decodeLook(encodeLook({ ...DEFAULT_PREFS, font: 'JetBrains Mono 2.0+', size: 13 }))).toMatchObject(
      {
        font: 'JetBrains Mono 2.0+',
        size: 13,
      },
    );
  });

  it('stays small: the longest valid prefs are under its cap', () => {
    expect(FONT_NAME.test(longest().font ?? '')).toBe(true);
    const n = encodeLook(longest()).length;
    expect(n).toBeLessThan(560);
    expect(n).toBeLessThan(MAX_LOOK);
    expect(encodeLook(DEFAULT_PREFS).length).toBeLessThan(64);
  });

  it('is only [A-Za-z0-9_.-]: nothing in it needs escaping in an address', () => {
    expect(encodeLook(longest())).toMatch(/^[A-Za-z0-9_.-]+$/);
  });

  it('takes nothing not of its shape', () => {
    const good = encodeLook(longest());
    for (const s of [
      '',
      '3' + good.slice(1),
      '1' + good.slice(1).split('.').slice(0, -1).join('.'),
      good + '.x',
      good.split('.').slice(0, -1).join('.'),
      good.replace('.', '%2E'),
      good + 'a'.repeat(MAX_LOOK),
      '1.lem-dark.0.lem-light.lem-dark....<script>....block',
    ])
      expect(decodeLook(s)).toBeNull();
  });

  it("keeps the Agent view's choice, and an Agent view's value it does not take is its default", () => {
    const p = { ...DEFAULT_PREFS, agent: { theme: 'terminal' as const, size: 18, mono: true } };
    expect(decodeLook(encodeLook(p))?.agent).toEqual(p.agent);
    const at = (agent: string) => [...encodeLook(DEFAULT_PREFS).split('.').slice(0, -1), agent].join('.');
    expect(decodeLook(at('url-x_99_1'))?.agent).toEqual({ ...DEFAULT_PREFS.agent, mono: true });
    expect(decodeLook(at(''))?.agent).toEqual(DEFAULT_PREFS.agent);
  });

  it('a malicious member is its default, never trusted: no script, no CSS, no other setting', () => {
    const f = encodeLook(DEFAULT_PREFS).split('.');
    const b64 = (s: string) => btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const at = (n: number, v: string) => decodeLook(f.map((x, i) => (i === n ? v : x)).join('.'));
    // A font that would close a CSS string or declaration, or load something.
    for (const font of ['x";}body{background:url(//evil.test)}', "a'b", 'a;b', 'url(x)', 'a\nb', ' a'])
      expect(at(8, b64(font))?.font).toBeNull();
    // A theme of no such id, or Custom with no colours of its own.
    expect(at(1, 'evil')?.theme).toBe(DEFAULT_PREFS.theme);
    expect(at(1, CUSTOM)?.theme).toBe(DEFAULT_PREFS.theme);
    expect(at(1, '__proto__')?.theme).toBe(DEFAULT_PREFS.theme);
    // Colours that are not 19 or so hex sets.
    expect(at(5, 'f'.repeat(119))?.custom).toBeNull();
    expect(at(5, 'g'.repeat(120))?.custom).toBeNull();
    // Numbers out of bounds, shapes of no kind.
    expect(at(9, '999')?.size).toBeNull();
    expect(at(10, '99')?.lh).toBe(DEFAULT_PREFS.lh);
    expect(at(11, '901')?.weight).toBe(DEFAULT_PREFS.weight);
    expect(at(12, '33')?.pad).toBe(DEFAULT_PREFS.pad);
    expect(at(13, 'constructor')?.shape).toBe(DEFAULT_PREFS.shape);
    // Only the prefs' own members come out.
    expect(Object.keys(at(1, 'evil') ?? {}).sort()).toEqual(Object.keys(DEFAULT_PREFS).sort());
  });

  it('is taken out of the fragment, the other members left as they were', () => {
    const look = encodeLook(DEFAULT_PREFS);
    expect(takeLook(`#w=abc&look=${look}`)).toEqual({ rest: '#w=abc', look: DEFAULT_PREFS });
    expect(takeLook(`#look=${look}&w=abc`)).toEqual({ rest: '#w=abc', look: DEFAULT_PREFS });
    expect(takeLook(`#look=${look}`)).toEqual({ rest: '', look: DEFAULT_PREFS });
    expect(takeLook('#w=abc')).toEqual({ rest: '#w=abc', look: null });
    expect(takeLook('')).toEqual({ rest: '', look: null });
    // Two looks: neither is taken.
    expect(takeLook(`#look=${look}&look=${look}`).look).toBeNull();
    expect(takeLook('#look=<img src=x onerror=alert(1)>').look).toBeNull();
  });
});
