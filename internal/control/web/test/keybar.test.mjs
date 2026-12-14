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

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
    KEYBAR, KEYS, MOD_OFF, barKeys, ctrlByte, keyboardState, modTap, modUsed, repeater, typedWithMods, withMods,
} from '../keybar.js';
import { viewKeyBytes } from '../term.js';

test('the keys, in order, each with a label for a screen reader', () => {
    assert.deepEqual(KEYS.map((k) => k.label), ['esc', 'tab', 'ctrl', 'alt', '←', '↓', '↑', '→',
        '/', '|', '\\', '~', '-', '_', 'home', 'end', 'pgup', 'pgdn', 'find']);
    for (const k of KEYS) assert.ok(typeof k.aria === 'string' && k.aria.length > 1, k.id);
    assert.deepEqual(KEYS.filter((k) => k.repeat).map((k) => k.id), ['left', 'down', 'up', 'right', 'pgup', 'pgdn']);
    for (const k of KEYS.filter((x) => x.kind === 'key')) assert.ok(k.keyCode > 0 && k.key && k.code, k.id);
    assert.deepEqual(KEYS.filter((k) => k.kind !== 'key' && k.kind !== 'char' && k.kind !== 'mod').map((k) => k.id), ['find']);
    assert.ok(Object.isFrozen(KEYS));
});

test('a modifier: a tap arms it, a second within the double-tap locks it, a tap turns either off', () => {
    let m = MOD_OFF;
    m = modTap(m, 1000);
    assert.equal(m.state, 'armed');
    assert.equal(modTap(m, 1000 + KEYBAR.doubleTap + 1).state, 'off');
    m = modTap(m, 1000 + KEYBAR.doubleTap - 50);
    assert.equal(m.state, 'locked');
    assert.equal(modTap(m, m.at + 10).state, 'off');
    assert.equal(modTap(m, m.at + 10_000).state, 'off');
});

test('a key uses an armed modifier up (it lets go) and leaves a locked one on', () => {
    const armed = modTap(MOD_OFF, 0);
    assert.equal(modUsed(armed).state, 'off');
    const locked = modTap(armed, 100);
    assert.equal(modUsed(locked).state, 'locked');
    assert.equal(modUsed(modUsed(locked)).state, 'locked');
    assert.equal(modUsed(MOD_OFF).state, 'off');
});

test('ctrlByte: the control characters, as xterm makes them for every key it maps', () => {
    assert.equal(ctrlByte('c'), '\x03');
    assert.equal(ctrlByte('C'), '\x03');
    assert.equal(ctrlByte('a'), '\x01');
    assert.equal(ctrlByte('z'), '\x1a');
    assert.equal(ctrlByte('b'), '\x02');
    assert.equal(ctrlByte('['), '\x1b');
    assert.equal(ctrlByte('\\'), '\x1c');
    assert.equal(ctrlByte(']'), '\x1d');
    assert.equal(ctrlByte('^'), '\x1e');
    assert.equal(ctrlByte('_'), '\x1f');
    assert.equal(ctrlByte('@'), '\x00');
    assert.equal(ctrlByte(' '), '\x00');
    assert.equal(ctrlByte('2'), '\x00');
    assert.equal(ctrlByte('3'), '\x1b');
    assert.equal(ctrlByte('7'), '\x1f');
    assert.equal(ctrlByte('8'), '\x7f');
    assert.equal(ctrlByte('?'), '\x7f');
    assert.equal(ctrlByte('/'), '\x1f');
    assert.equal(ctrlByte('~'), '\x1e');
    assert.equal(ctrlByte('|'), '\x1c');
    for (const c of ['-', '1', '9', '0', '.', 'é', '中', '', 'ab', '\r', '\x7f']) assert.equal(ctrlByte(c), null, JSON.stringify(c));
});

test('withMods: ctrl its control character, alt ESC before it, both together', () => {
    assert.equal(withMods('c', {}), 'c');
    assert.equal(withMods('c', { ctrl: true }), '\x03');
    assert.equal(withMods('b', { alt: true }), '\x1bb');
    assert.equal(withMods('x', { ctrl: true, alt: true }), '\x1b\x18');
    assert.equal(withMods('-', { ctrl: true }), '-');
    assert.equal(withMods('-', { ctrl: true, alt: true }), '\x1b-');
    assert.equal(withMods('\r', { alt: true }), '\x1b\r');
});

test('typed text: one character takes the modifiers; a word or a paste goes as it is and uses them up; a sequence is untouched', () => {
    const ctrl = { ctrl: true, alt: false };
    assert.deepEqual(typedWithMods('c', ctrl), { data: '\x03', used: true });
    assert.deepEqual(typedWithMods('b', { ctrl: false, alt: true }), { data: '\x1bb', used: true });
    assert.deepEqual(typedWithMods('c', { ctrl: true, alt: true }), { data: '\x1b\x03', used: true });
    // One code point, two UTF-16 units: one character.
    assert.deepEqual(typedWithMods('\u{1f600}', { ctrl: false, alt: true }), { data: '\x1b\u{1f600}', used: true });
    assert.deepEqual(typedWithMods('hello', ctrl), { data: 'hello', used: true });
    // A key's sequence or xterm's reply to the program: not typed text.
    assert.deepEqual(typedWithMods('\x1b[A', ctrl), { data: '\x1b[A', used: false });
    assert.deepEqual(typedWithMods('\x1b[?1;2c', ctrl), { data: '\x1b[?1;2c', used: false });
    assert.deepEqual(typedWithMods('c', { ctrl: false, alt: false }), { data: 'c', used: false });
    assert.deepEqual(typedWithMods('', ctrl), { data: '', used: false });
});

test('viewKeyBytes takes its Ctrl from the same table', () => {
    const k = (key, mods = {}) => ({ key, keyCode: 0, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, isComposing: false, ...mods });
    for (const c of ['a', 'c', '[', '\\', ']', ' ', '/', '3', '?']) {
        assert.equal(viewKeyBytes(k(c, { ctrlKey: true }), false), ctrlByte(c), JSON.stringify(c));
    }
    assert.equal(viewKeyBytes(k('c', { ctrlKey: true, altKey: true }), false), '\x1b\x03');
    assert.equal(viewKeyBytes(k('C', { ctrlKey: true, shiftKey: true }), false), null);
    assert.equal(viewKeyBytes(k('-', { ctrlKey: true }), false), null);
});

test('the keyboard is up once the focused frame is KEYBAR.keyboard shorter than with no focus, at the same width', () => {
    const w = 390;
    let s = keyboardState(null, { width: w, height: 700, editing: false });
    assert.equal(s.up, false);
    s = keyboardState(s, { width: w, height: 700, editing: true });
    assert.equal(s.up, false);
    // iPadOS's shortcut bar or the dashboard's chrome: under the threshold.
    s = keyboardState(s, { width: w, height: 700 - (KEYBAR.keyboard - 1), editing: true });
    assert.equal(s.up, false);
    s = keyboardState(s, { width: w, height: 380, editing: true });
    assert.equal(s.up, true);
    // Down with the focus kept: Android's back key.
    s = keyboardState(s, { width: w, height: 700, editing: true });
    assert.equal(s.up, false);
    // Losing the focus means down at once; the frame then grows as the keyboard leaves.
    s = keyboardState(s, { width: w, height: 380, editing: true });
    assert.equal(s.up, true);
    s = keyboardState(s, { width: w, height: 380, editing: false });
    assert.equal(s.up, false);
    s = keyboardState(s, { width: w, height: 700, editing: false });
    assert.equal(s.ref, 700);
    // A frame made taller while focused (the dashboard's full screen) is no keyboard.
    s = keyboardState(s, { width: w, height: 820, editing: true });
    assert.equal(s.up, false);
});

test('the keyboard stays up while the frame grows back by less than it took (the dashboard\'s chrome stepping aside on a phone)', () => {
    const w = 390;
    let s = keyboardState(null, { width: w, height: 470, editing: false });
    s = keyboardState(s, { width: w, height: 470, editing: true });
    s = keyboardState(s, { width: w, height: 134, editing: true });
    assert.equal(s.up, true);
    // The chrome goes: the frame gets back 181 of the keyboard's 336.
    s = keyboardState(s, { width: w, height: 315, editing: true });
    assert.equal(s.up, true);
    s = keyboardState(s, { width: w, height: 470 - KEYBAR.settle - 1, editing: true });
    assert.equal(s.up, true);
    // Taller than before for a moment: the keyboard left while the chrome is still away.
    s = keyboardState(s, { width: w, height: 651, editing: true });
    assert.equal(s.up, false);
    s = keyboardState(s, { width: w, height: 470, editing: true });
    assert.equal(s.up, false);
    // Coming up again needs a whole keyboard, not the settle.
    s = keyboardState(s, { width: w, height: 470 - KEYBAR.settle - 1, editing: true });
    assert.equal(s.up, false);
    s = keyboardState(s, { width: w, height: 470 - (KEYBAR.keyboard - 1), editing: true });
    assert.equal(s.up, false);
    s = keyboardState(s, { width: w, height: 134, editing: true });
    assert.equal(s.up, true);
    s = keyboardState(s, { width: w, height: 470 - KEYBAR.settle, editing: true });
    assert.equal(s.up, false);
});

test('a keyboard already up when the focus comes (raised for another pane, kept as a pane is chosen) is up', () => {
    const w = 390;
    let s = keyboardState(null, { width: w, height: 470, editing: false });
    s = keyboardState(s, { width: 0, height: 0, editing: false });
    assert.equal(s.ref, 470);
    s = keyboardState(s, { width: w, height: 134, editing: false });
    assert.equal(s.up, false);
    assert.equal(s.ref, 470);
    s = keyboardState(s, { width: w, height: 134, editing: true });
    assert.equal(s.up, true);
    // A smaller change without the focus is the layout's, not a keyboard.
    s = keyboardState(s, { width: w, height: 470, editing: false });
    s = keyboardState(s, { width: w, height: 470 - (KEYBAR.keyboard - 1), editing: false });
    assert.equal(s.ref, 470 - (KEYBAR.keyboard - 1));
});

test('a rotation with the keyboard up keeps it up until the frame grows by a keyboard', () => {
    let s = keyboardState(null, { width: 390, height: 700, editing: false });
    s = keyboardState(s, { width: 390, height: 380, editing: true });
    assert.equal(s.up, true);
    s = keyboardState(s, { width: 844, height: 150, editing: true });
    assert.equal(s.up, true);
    assert.equal(s.ref, null);
    s = keyboardState(s, { width: 844, height: 140, editing: true });
    assert.equal(s.up, true);
    s = keyboardState(s, { width: 844, height: 140 + KEYBAR.keyboard, editing: true });
    assert.equal(s.up, false);
    assert.equal(s.ref, 140 + KEYBAR.keyboard);
    s = keyboardState(s, { width: 390, height: 700, editing: true });
    assert.equal(s.up, false);
    assert.equal(s.ref, 700);
});

function fakeTimers() {
    let now = 0;
    let id = 0;
    const live = new Map();
    const add = (fn, ms, every) => {
        id++;
        live.set(id, { fn, at: now + ms, every });
        return id;
    };
    return {
        setTimeout: (fn, ms) => add(fn, ms, 0),
        setInterval: (fn, ms) => add(fn, ms, ms),
        clearTimeout: (i) => live.delete(i),
        clearInterval: (i) => live.delete(i),
        advance(ms) {
            const end = now + ms;
            for (;;) {
                let next = null;
                for (const [i, t] of live) if (t.at <= end && (next === null || t.at < live.get(next).at)) next = i;
                if (next === null) break;
                const t = live.get(next);
                now = t.at;
                if (t.every > 0) t.at += t.every;
                else live.delete(next);
                t.fn();
            }
            now = end;
        },
        get pending() {
            return live.size;
        },
    };
}

test('a held key repeats after the delay, at the rate, and stops when let go', () => {
    const timers = fakeTimers();
    let fired = 0;
    const r = repeater(() => fired++, { timers });
    r.start();
    assert.equal(r.running, true);
    timers.advance(KEYBAR.repeatDelay - 1);
    assert.equal(fired, 0, 'no repeat before the delay');
    timers.advance(1);
    assert.equal(fired, 1);
    timers.advance(KEYBAR.repeatEvery * 10);
    assert.equal(fired, 11);
    assert.equal(r.fired, 11);
    r.stop();
    assert.equal(r.running, false);
    assert.equal(timers.pending, 0);
    timers.advance(10_000);
    assert.equal(fired, 11, 'a repeat after the key was let go');
    r.start();
    timers.advance(KEYBAR.repeatDelay / 2);
    r.stop();
    timers.advance(10_000);
    assert.equal(fired, 11);
    assert.equal(r.fired, 0);
    assert.ok(KEYBAR.repeatEvery >= 33 && KEYBAR.repeatDelay >= 300);
});

test('without the search addon the bar has no find key; with it, find is the last key', () => {
    assert.equal(barKeys({ find: true }), KEYS);
    assert.equal(barKeys({ find: true }).at(-1).id, 'find');
    const none = barKeys({ find: false });
    assert.equal(none.some((k) => k.id === 'find' || k.kind === 'action'), false);
    assert.equal(none.length, KEYS.length - 1);
});
