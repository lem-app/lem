// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

import { afterEach, describe, expect, it } from 'vitest';
import {
  ENTER_DWELL_MS,
  FOCUS_OUT_MAX,
  FOCUS_OUT_WINDOW_MS,
  FocusOutRate,
  enterAllowed,
  focusOutTaken,
  isChord,
  paneKey,
  type KeyLike,
} from './pane-mode';

const k = (key: string, mods: Partial<KeyLike> = {}): KeyLike => ({
  key,
  code: '',
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  metaKey: false,
  repeat: false,
  ...mods,
});
const chord = k(' ', { code: 'Space', ctrlKey: true, shiftKey: true });

describe('paneKey, the full set (entered in the dashboard; ADR-0015 §6.4)', () => {
  it('arrows select; Shift+arrows move; z zooms; % and " split; x closes; Enter gives the keys', () => {
    expect(paneKey(k('ArrowLeft'), 'd', 1)).toEqual({ kind: 'select', side: 'left' });
    expect(paneKey(k('ArrowRight'), 'd', 1)).toEqual({ kind: 'select', side: 'right' });
    expect(paneKey(k('ArrowUp'), 'd', 1)).toEqual({ kind: 'select', side: 'top' });
    expect(paneKey(k('ArrowDown'), 'd', 1)).toEqual({ kind: 'select', side: 'bottom' });
    expect(paneKey(k('ArrowLeft', { shiftKey: true }), 'd', 1)).toEqual({ kind: 'move', side: 'left' });
    expect(paneKey(k('z'), 'd', 1)).toEqual({ kind: 'zoom' });
    expect(paneKey(k('%', { shiftKey: true }), 'd', 1)).toEqual({ kind: 'split', side: 'right' });
    expect(paneKey(k('"', { shiftKey: true }), 'd', 1)).toEqual({ kind: 'split', side: 'bottom' });
    expect(paneKey(k('x'), 'd', 1)).toEqual({ kind: 'close' });
    expect(paneKey(k('Enter'), 'd', 1)).toEqual({ kind: 'enter' });
    for (const [key, side] of Object.entries({ h: 'left', j: 'bottom', k: 'top', l: 'right' }))
      expect(paneKey(k(key), 'd', 1)).toEqual({ kind: 'select', side });
  });

  it('1-9 go to a workspace that exists; a digit past them has no binding', () => {
    expect(paneKey(k('1'), 'd', 3)).toEqual({ kind: 'workspace', index: 0 });
    expect(paneKey(k('3'), 'd', 3)).toEqual({ kind: 'workspace', index: 2 });
    expect(paneKey(k('4'), 'd', 3)).toEqual({ kind: 'leave' });
    expect(paneKey(k('0'), 'd', 3)).toEqual({ kind: 'leave' });
  });

  it('[secure] Escape, Tab and every key with no binding leave pane mode (the keys back, the key dropped)', () => {
    for (const key of ['Escape', 'Tab', 'a', 's', 'q', ' ', 'Backspace', 'Z', 'X', 'F1', 'Delete', '/'])
      expect(paneKey(k(key), 'd', 9), key).toEqual({ kind: 'leave' });
    for (const mods of [{ ctrlKey: true }, { altKey: true }, { metaKey: true }])
      for (const key of ['ArrowLeft', 'z', 'x', 'Enter', '1', '%'])
        expect(paneKey(k(key, mods), 'd', 9), `${key} ${JSON.stringify(mods)}`).toEqual({ kind: 'leave' });
    expect(paneKey(k('Enter', { shiftKey: true }), 'd', 1)).toEqual({ kind: 'leave' });
    expect(paneKey(chord, 'd', 1)).toEqual({ kind: 'leave' });
    expect(paneKey(k('l', { isComposing: true }), 'd', 1)).toEqual({ kind: 'leave' });
  });
});

describe('paneKey, limited (entered by a terminal’s focus_out, which it can forge; review of #335, S2-1)', () => {
  it('arrows select, Enter gives, the chord unlocks', () => {
    expect(paneKey(k('ArrowLeft'), 'frame', 9)).toEqual({ kind: 'select', side: 'left' });
    expect(paneKey(k('ArrowUp'), 'frame', 9)).toEqual({ kind: 'select', side: 'top' });
    expect(paneKey(k('Enter'), 'frame', 9)).toEqual({ kind: 'enter' });
    expect(paneKey(chord, 'frame', 9)).toEqual({ kind: 'unlock' });
  });

  it('[secure] nothing that changes the layout or the workspace: digits, x, %, ", z, Shift+arrows and h j k l leave', () => {
    for (const key of ['1', '2', '9', 'x', '%', '"', 'z', 'h', 'j', 'k', 'l', 'Escape', 'Tab', 'a', ' '])
      expect(paneKey(k(key, { shiftKey: key === '%' || key === '"' }), 'frame', 9), key).toEqual({
        kind: 'leave',
      });
    for (const key of ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'])
      expect(paneKey(k(key, { shiftKey: true }), 'frame', 9), `Shift+${key}`).toEqual({ kind: 'leave' });
    expect(paneKey(k('Enter', { shiftKey: true }), 'frame', 9)).toEqual({ kind: 'leave' });
    expect(paneKey(k('ArrowLeft', { altKey: true }), 'frame', 9)).toEqual({ kind: 'leave' });
    expect(
      paneKey(k(' ', { code: 'Space', ctrlKey: true, shiftKey: true, altKey: true }), 'frame', 9),
    ).toEqual({
      kind: 'leave',
    });
  });

  it('a modifier alone, or a repeat, does nothing: pane mode stays', () => {
    for (const entry of ['frame', 'd'] as const) {
      for (const key of ['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock'])
        expect(paneKey(k(key, { shiftKey: key === 'Shift' }), entry, 1)).toEqual({ kind: 'none' });
      expect(paneKey(k('Enter', { repeat: true }), entry, 1)).toEqual({ kind: 'none' });
      expect(paneKey(k('a', { repeat: true }), entry, 1)).toEqual({ kind: 'none' });
    }
  });
});

describe('enterAllowed (limited: Enter only to the origin or a pane selected a while)', () => {
  it('[secure] a new selection followed at once by Enter does not move the keys; after the dwell it does', () => {
    const base = { entry: 'frame' as const, selected: 'b', origin: 'a', selectedAt: 1000 };
    expect(enterAllowed({ ...base, now: 1000 + ENTER_DWELL_MS - 1 })).toBe(false);
    expect(enterAllowed({ ...base, now: 1050 })).toBe(false);
    expect(enterAllowed({ ...base, now: 1000 + ENTER_DWELL_MS })).toBe(true);
    // Back on the origin: at once.
    expect(enterAllowed({ ...base, selected: 'a', now: 1001 })).toBe(true);
    // The full set: at once.
    expect(enterAllowed({ ...base, entry: 'd', now: 1001 })).toBe(true);
  });
});

describe('isChord, in the dashboard’s own document', () => {
  const e = (mods: Partial<KeyLike & { type: string; isTrusted: boolean }> = {}) => ({
    ...chord,
    type: 'keydown',
    isTrusted: true,
    ...mods,
  });
  it('[secure] a trusted Ctrl+Shift+Space keydown only', () => {
    expect(isChord(e())).toBe(true);
    expect(isChord(e({ isTrusted: false }))).toBe(false);
    expect(isChord(e({ type: 'keyup' }))).toBe(false);
    expect(isChord(e({ shiftKey: false }))).toBe(false);
    expect(isChord(e({ ctrlKey: false }))).toBe(false);
    expect(isChord(e({ altKey: true }))).toBe(false);
    expect(isChord(e({ metaKey: true }))).toBe(false);
    expect(isChord(e({ key: 'a', code: 'KeyA' }))).toBe(false);
    expect(isChord(e({ isComposing: true }))).toBe(false);
  });
});

describe('FocusOutRate (§6.7: at most 4 a second per frame)', () => {
  it('[secure] the fifth within a second is dropped; every one received counts; per frame; room again after a second', () => {
    let t = 0;
    const r = new FocusOutRate(() => t);
    for (let i = 0; i < FOCUS_OUT_MAX; i++) {
      t += 100;
      expect(r.take('a'), `#${i + 1}`).toBe(true);
    }
    t += 100;
    expect(r.take('a'), '[secure] the fifth in a second was taken').toBe(false);
    t += 50;
    expect(r.take('a')).toBe(false);
    expect(r.take('b')).toBe(true);
    t += FOCUS_OUT_WINDOW_MS;
    expect(r.take('a')).toBe(true);
  });
});

describe('focusOutTaken (§6.7): only from the terminal holding the keys by the dashboard’s give', () => {
  const made: HTMLElement[] = [];
  afterEach(() => {
    for (const el of made) el.remove();
    made.length = 0;
  });
  const iframe = () => {
    const el = document.createElement('iframe');
    document.body.append(el);
    made.push(el);
    return el;
  };
  const doc = (active: Element | null, focused: boolean) =>
    ({ activeElement: active, hasFocus: () => focused }) as unknown as Document;

  it('taken: a terminal, granted, the dashboard’s activeElement, its document focused, shown, pane mode free', () => {
    const el = iframe();
    expect(
      focusOutTaken({
        id: 't',
        frameKind: 'terminal',
        el,
        doc: doc(el, true),
        granted: 't',
        shown: true,
        open: true,
      }),
    ).toBe(true);
  });

  it('[secure] not from an app, a frame without the keys, one not given them, nor while the window is away, hidden or already in pane mode', () => {
    const el = iframe();
    const other = iframe();
    const base = {
      id: 't',
      frameKind: 'terminal' as const,
      el,
      doc: doc(el, true),
      granted: 't',
      shown: true,
      open: true,
    };
    expect(focusOutTaken({ ...base, frameKind: 'app' }), 'an app').toBe(false);
    expect(focusOutTaken({ ...base, doc: doc(other, true) }), 'another frame has the keys').toBe(false);
    expect(focusOutTaken({ ...base, doc: doc(document.body, true) }), 'the dashboard has them').toBe(false);
    expect(focusOutTaken({ ...base, doc: doc(el, false) }), 'the window is not focused').toBe(false);
    expect(focusOutTaken({ ...base, granted: null }), 'taken without the dashboard’s give').toBe(false);
    expect(focusOutTaken({ ...base, granted: 'u' }), 'another frame was given them').toBe(false);
    expect(focusOutTaken({ ...base, shown: false }), 'not shown').toBe(false);
    expect(focusOutTaken({ ...base, open: false }), 'pane mode not free').toBe(false);
  });
});
