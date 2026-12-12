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
  FOCUS_OUT_MAX,
  FOCUS_OUT_WINDOW_MS,
  FocusOutRate,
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

describe('paneKey (ADR-0015 §6.4)', () => {
  it('arrows select; Shift+arrows move; z zooms; % and " split; x closes; Enter gives the keys', () => {
    expect(paneKey(k('ArrowLeft'), 'frame', 1)).toEqual({ kind: 'select', side: 'left' });
    expect(paneKey(k('ArrowRight'), 'frame', 1)).toEqual({ kind: 'select', side: 'right' });
    expect(paneKey(k('ArrowUp'), 'frame', 1)).toEqual({ kind: 'select', side: 'top' });
    expect(paneKey(k('ArrowDown'), 'frame', 1)).toEqual({ kind: 'select', side: 'bottom' });
    expect(paneKey(k('ArrowLeft', { shiftKey: true }), 'd', 1)).toEqual({ kind: 'move', side: 'left' });
    expect(paneKey(k('ArrowDown', { shiftKey: true }), 'frame', 1)).toEqual({ kind: 'move', side: 'bottom' });
    expect(paneKey(k('z'), 'frame', 1)).toEqual({ kind: 'zoom' });
    expect(paneKey(k('%', { shiftKey: true }), 'frame', 1)).toEqual({ kind: 'split', side: 'right' });
    expect(paneKey(k('"', { shiftKey: true }), 'frame', 1)).toEqual({ kind: 'split', side: 'bottom' });
    expect(paneKey(k('x'), 'frame', 1)).toEqual({ kind: 'close' });
    expect(paneKey(k('Enter'), 'frame', 1)).toEqual({ kind: 'enter' });
  });

  it('1-9 go to a workspace that exists; a digit past them has no binding', () => {
    expect(paneKey(k('1'), 'frame', 3)).toEqual({ kind: 'workspace', index: 0 });
    expect(paneKey(k('3'), 'frame', 3)).toEqual({ kind: 'workspace', index: 2 });
    expect(paneKey(k('4'), 'frame', 3)).toEqual({ kind: 'leave' });
    expect(paneKey(k('0'), 'frame', 3)).toEqual({ kind: 'leave' });
  });

  it('[secure] Escape, Tab and every key with no binding leave pane mode (the keys back, the key dropped)', () => {
    for (const key of ['Escape', 'Tab', 'a', 's', 'q', ' ', 'Backspace', 'Z', 'X', 'F1', 'Delete', '/'])
      expect(paneKey(k(key), 'frame', 9), key).toEqual({ kind: 'leave' });
    // With Ctrl, Alt or Cmd: no binding, whatever the key.
    for (const mods of [{ ctrlKey: true }, { altKey: true }, { metaKey: true }])
      for (const key of ['ArrowLeft', 'z', 'x', 'Enter', '1', '%'])
        expect(paneKey(k(key, mods), 'd', 9), `${key} ${JSON.stringify(mods)}`).toEqual({ kind: 'leave' });
    // Shift+Enter is no Enter.
    expect(paneKey(k('Enter', { shiftKey: true }), 'frame', 1)).toEqual({ kind: 'leave' });
    // The chord again leaves.
    expect(paneKey(k(' ', { code: 'Space', ctrlKey: true, shiftKey: true }), 'frame', 1)).toEqual({
      kind: 'leave',
    });
    // An input method's key leaves.
    expect(paneKey(k('l', { isComposing: true }), 'd', 1)).toEqual({ kind: 'leave' });
  });

  it('[secure] h j k l select only when entered in the dashboard; after a terminal’s focus_out they have no binding (WB-05)', () => {
    const vi = { h: 'left', j: 'bottom', k: 'top', l: 'right' } as const;
    for (const [key, side] of Object.entries(vi)) {
      expect(paneKey(k(key), 'd', 1)).toEqual({ kind: 'select', side });
      expect(paneKey(k(key), 'frame', 1), `${key} after focus_out`).toEqual({ kind: 'leave' });
      expect(paneKey(k(key.toUpperCase(), { shiftKey: true }), 'd', 1)).toEqual({ kind: 'leave' });
    }
  });

  it('a modifier alone, or a repeat, does nothing: pane mode stays', () => {
    for (const key of ['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock'])
      expect(paneKey(k(key, { shiftKey: key === 'Shift' }), 'frame', 1)).toEqual({ kind: 'none' });
    expect(paneKey(k('Enter', { repeat: true }), 'frame', 1)).toEqual({ kind: 'none' });
    expect(paneKey(k('a', { repeat: true }), 'frame', 1)).toEqual({ kind: 'none' });
  });
});

describe('isChord, in the dashboard’s own document', () => {
  const e = (mods: Partial<KeyLike & { type: string; isTrusted: boolean }> = {}) => ({
    ...k(' ', { code: 'Space', ctrlKey: true, shiftKey: true }),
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
    // Refused ones count too: still full.
    t += 50;
    expect(r.take('a')).toBe(false);
    // Another frame has its own count.
    expect(r.take('b')).toBe(true);
    t += FOCUS_OUT_WINDOW_MS;
    expect(r.take('a')).toBe(true);
  });
});

describe('focusOutTaken (§6.7): only from the frame holding the keys by the dashboard’s give', () => {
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

  it('taken: granted, the dashboard’s activeElement, its document focused, shown, pane mode free', () => {
    const el = iframe();
    expect(focusOutTaken({ id: 't', el, doc: doc(el, true), granted: 't', shown: true, open: true })).toBe(
      true,
    );
  });

  it('[secure] not from a frame without the keys, nor one not given them, nor while the window is away, hidden or already in pane mode', () => {
    const el = iframe();
    const other = iframe();
    const base = { id: 't', el, doc: doc(el, true), granted: 't', shown: true, open: true };
    expect(focusOutTaken({ ...base, doc: doc(other, true) }), 'another frame has the keys').toBe(false);
    expect(focusOutTaken({ ...base, doc: doc(document.body, true) }), 'the dashboard has them').toBe(false);
    expect(focusOutTaken({ ...base, doc: doc(el, false) }), 'the window is not focused').toBe(false);
    expect(focusOutTaken({ ...base, granted: null }), 'taken without the dashboard’s give').toBe(false);
    expect(focusOutTaken({ ...base, granted: 'u' }), 'another frame was given them').toBe(false);
    expect(focusOutTaken({ ...base, shown: false }), 'not shown').toBe(false);
    expect(focusOutTaken({ ...base, open: false }), 'pane mode not free').toBe(false);
  });
});
