// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeLook } from '@/runtime/look-fragment';
import { DEFAULT_PREFS, LOOK_KEY, resetLookStore, savedPrefs } from '@/runtime/term-look';

const W = 'AAAAAAAAAAAAAAAAAAAAAA';

async function bootAt(href: string) {
  history.replaceState(null, '', href);
  vi.resetModules();
  const boot = await import('./boot');
  // The store this test sees is another module instance than boot's: read what boot kept.
  resetLookStore();
  return boot.landing;
}

beforeEach(() => {
  localStorage.clear();
  resetLookStore();
});
afterEach(() => {
  history.replaceState(null, '', '/');
});

describe('the tab boot', () => {
  it('keeps a handed-over look in its own storage and takes the fragment out of the address', async () => {
    const p = { ...DEFAULT_PREFS, theme: 'solarized-light' };
    const landing = await bootAt(`/__lem/tab/start#w=${W}&look=${encodeLook(p)}`);
    expect(landing).toEqual({ kind: 'start', w: W });
    expect(location.pathname + location.search + location.hash).toBe('/');
    expect(JSON.parse(localStorage.getItem(LOOK_KEY) ?? 'null')).toEqual(p);
    expect(savedPrefs()).toEqual(p);
  });

  it('a start without one keeps what this origin kept last', async () => {
    const p = { ...DEFAULT_PREFS, theme: 'solarized-light' };
    localStorage.setItem(LOOK_KEY, JSON.stringify(p));
    await bootAt(`/__lem/tab/start#w=${W}`);
    expect(savedPrefs()).toEqual(p);
  });

  it('a malformed one changes nothing kept', async () => {
    const p = { ...DEFAULT_PREFS, theme: 'solarized-light' };
    localStorage.setItem(LOOK_KEY, JSON.stringify(p));
    await bootAt(`/__lem/tab/start#look=1.x.<script>`);
    expect(location.hash).toBe('');
    expect(JSON.parse(localStorage.getItem(LOOK_KEY) ?? 'null')).toEqual(p);
  });
});
