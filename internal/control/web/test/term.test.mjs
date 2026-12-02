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

// node --test internal/control/web/test/term.test.mjs
//
// term.js's pure parts: the paste filter (ADR-0003 §9.1) and which keys are
// left to the browser's clipboard. The browser behaviour itself is
// web/tests-runtime/tests/specs/terminal.spec.ts.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanPaste, clipboardKey, keyBytes, menuToApp, safeLink } from '../term.js';

const key = (keyCode, mods = {}) => ({ keyCode, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, ...mods });

test('cleanPaste removes ESC and the 8-bit CSI, and nothing else', () => {
    assert.equal(cleanPaste('a\x1b[201~b\x9bc\r\n\x07'), 'a[201~bc\r\n\x07');
});

test('Ctrl+V pastes off a Mac; on a Mac it stays ^V', () => {
    assert.equal(clipboardKey(key(86, { ctrlKey: true }), { mac: false, selection: false }), 'paste');
    assert.equal(clipboardKey(key(86, { ctrlKey: true }), { mac: true, selection: false }), null);
    assert.equal(clipboardKey(key(86, { ctrlKey: true, altKey: true }), { mac: false, selection: false }), null);
    // Ctrl+Shift+V is not xterm's: the browser pastes it already.
    assert.equal(clipboardKey(key(86, { ctrlKey: true, shiftKey: true }), { mac: false, selection: false }), null);
});

test('Ctrl+C copies only with a selection, off a Mac; otherwise it is ^C', () => {
    assert.equal(clipboardKey(key(67, { ctrlKey: true }), { mac: false, selection: true }), 'copy');
    assert.equal(clipboardKey(key(67, { ctrlKey: true }), { mac: false, selection: false }), null);
    assert.equal(clipboardKey(key(67, { ctrlKey: true }), { mac: true, selection: true }), null);
    assert.equal(clipboardKey(key(67), { mac: false, selection: true }), null);
});

test('Shift+Enter is ESC CR; every other Enter, and a composition, is left to xterm', () => {
    assert.equal(keyBytes(key(13, { shiftKey: true })), '\x1b\r');
    assert.equal(keyBytes(key(13)), null);
    assert.equal(keyBytes(key(13, { altKey: true })), null);
    assert.equal(keyBytes(key(13, { ctrlKey: true })), null);
    assert.equal(keyBytes(key(13, { metaKey: true })), null);
    assert.equal(keyBytes(key(13, { shiftKey: true, ctrlKey: true })), null);
    assert.equal(keyBytes(key(13, { shiftKey: true, altKey: true })), null);
    assert.equal(keyBytes({ ...key(13, { shiftKey: true }), isComposing: true }), null);
    assert.equal(keyBytes(key(229, { shiftKey: true })), null);
    assert.equal(keyBytes(key(86, { shiftKey: true })), null);
});

test('the context menu is the program\'s only while it tracks the mouse, and never with Shift', () => {
    for (const mode of ['x10', 'vt200', 'drag', 'any']) {
        assert.equal(menuToApp(mode, { shiftKey: false }), true, mode);
        assert.equal(menuToApp(mode, { shiftKey: true }), false, mode);
    }
    assert.equal(menuToApp('none', { shiftKey: false }), false);
    assert.equal(menuToApp('none', { shiftKey: true }), false);
});

test('safeLink opens http and https only', () => {
    assert.equal(safeLink('https://example.com/x'), 'https://example.com/x');
    assert.equal(safeLink('javascript:alert(1)'), null);
    assert.equal(safeLink('data:text/html,x'), null);
    assert.equal(safeLink('not a url'), null);
});
