// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
    FONT, LONG_PRESS, MOMENTUM, PROGRAM_COPY, SCROLL_WAIT, autoFont, before, blankPress, clampFont, insertAsPaste, cleanCopy, cleanPaste, clipboardKey, dragRoute, dragSteps,
    eventTime, gestureAxis, keyBytes, menuToApp, momentum, pinchFont, programCopy, releaseVelocity, safeLink, scrollPayload, selectRange,
    WATCH_WHEN_ASKING, askAnswered, storedFont, synCopy, synCopyMember, synScroll, tabCopy, pausedCopy, touchScroll, wordAt,
    GPU, RendererChoice, SLOW_GPU, SOFTWARE_GL, SlowGpu, appleDevice, outputCredit, softwareGl,
    BELL, FIND, UNICODE, bellDue, findCountText, findKey, tmuxWidths, zeroWidth, linkAction, linkTitle, optionalAddon, selectionButtons,
    CarriedPress, GRID_RETRY, KeyGate, ARM_MS, gridFocuser, paneChord, viewKey, viewKeyStep,
    SIGNALS, PROGRAM_STATES, latestSender, programStatus, titleText, taggedFrames,
    TRIP, Durations, TripTimes, EarlyHooks,
    LOOK_FONTS, PAGE_LOOK, XTERM_COLOURS, contrastOf, lookOf, panelColours,
    LINK_PRESS_MS, bareLocalLinks, linkKey, linkMessage, localLink,
} from '../term.js';
import { FLAG_DAT, SWSP_CHUNK_SIZE } from '../connection.js';
import { validateFrameMessage } from '../lem-wire.js';

const key = (keyCode, mods = {}) => ({ keyCode, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, ...mods });

test('cleanCopy: line ends as LF; no C0 but TAB and LF, no DEL, C1, bidi controls or zero-width space', () => {
    assert.equal(cleanCopy('a\r\nb\rc\nd\te'), 'a\nb\nc\nd\te');
    assert.equal(cleanCopy('x\x00\x07\x08\x0b\x0c\x1b[2J\x7f\x80\x9b\x9fy'), 'x[2Jy');
    for (const c of ['\u202a', '\u202b', '\u202c', '\u202d', '\u202e', '\u2066', '\u2067', '\u2068', '\u2069',
        '\u200b', '\u200e', '\u200f', '\u061c']) {
        assert.equal(cleanCopy(`ls${c}-la`), 'ls-la', JSON.stringify(c));
    }
    // ZWNJ and ZWJ stay: an emoji sequence, a Persian word.
    assert.equal(cleanCopy('\u{1f469}\u200d\u{1f4bb} \u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645'),
        '\u{1f469}\u200d\u{1f4bb} \u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645');
    assert.equal(cleanCopy('héllo 中文 \u00a0 \u2060'), 'héllo 中文 \u00a0 \u2060');
});

test('cleanPaste removes ESC and every C1 control, and nothing else', () => {
    assert.equal(cleanPaste('a\x1b[201~b\x9bc\r\n\x07'), 'a[201~bc\r\n\x07');
    let c1 = '';
    for (let c = 0x80; c <= 0x9f; c++) c1 += String.fromCharCode(c);
    assert.equal(cleanPaste(`x${c1}y`), 'xy');
    assert.equal(cleanPaste('\x7f\xa0é中\t'), '\x7f\xa0é中\t');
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
    // Ctrl+Insert (45) copies a selection too.
    assert.equal(clipboardKey(key(45, { ctrlKey: true }), { mac: false, selection: true }), 'copy');
    assert.equal(clipboardKey(key(45, { ctrlKey: true }), { mac: false, selection: false }), null);
});

test('Ctrl+Shift+C always copies off a Mac, so it is never ^C', () => {
    assert.equal(clipboardKey(key(67, { ctrlKey: true, shiftKey: true }), { mac: false, selection: true }), 'copy');
    assert.equal(clipboardKey(key(67, { ctrlKey: true, shiftKey: true }), { mac: false, selection: false }), 'copy');
    assert.equal(clipboardKey(key(67, { ctrlKey: true, shiftKey: true }), { mac: true, selection: true }), null);
});

test('Cmd+C copies a selection on a Mac; with none, and off a Mac, it is not this file\'s', () => {
    assert.equal(clipboardKey(key(67, { metaKey: true }), { mac: true, selection: true }), 'copy');
    assert.equal(clipboardKey(key(67, { metaKey: true }), { mac: true, selection: false }), null);
    assert.equal(clipboardKey(key(67, { metaKey: true, shiftKey: true }), { mac: true, selection: true }), null);
    assert.equal(clipboardKey(key(67, { metaKey: true, altKey: true }), { mac: true, selection: true }), null);
    assert.equal(clipboardKey(key(67, { metaKey: true }), { mac: false, selection: true }), null);
    assert.equal(clipboardKey(key(86, { metaKey: true }), { mac: true, selection: false }), null);
});

test('the SYN reply says scroll only as {"scroll":true}', () => {
    const b = (s) => new TextEncoder().encode(s);
    assert.equal(synScroll(b('{"scroll":true}')), true);
    for (const s of ['', '{}', '{"scroll":1}', '{"scroll":"true"}', 'null', 'true', '{"scroll":true', '[true]']) {
        assert.equal(synScroll(b(s)), false, s);
    }
    assert.equal(synScroll(new Uint8Array(0)), false);
});

test('touch scroll: advertised, else by version, and yes when the version cannot tell', () => {
    // touchScroll(advertised, the version has it)
    for (const v of [true, false, undefined]) assert.equal(touchScroll(true, v), true, String(v));
    assert.equal(touchScroll(false, true), true);
    assert.equal(touchScroll(false, false), false);
    // A dev build has no version: a wrong yes does nothing.
    assert.equal(touchScroll(false, undefined), true);
});

test('a long press takes the run of non-blank cells under it; a blank cell is its own', () => {
    const line = (s) => (x) => (x < s.length ? [s[x] === '_' ? '' : s[x], s[x] === '_' ? 0 : 1] : ['', 1]);
    const l = line('$ ls -la /tmp  x');
    assert.deepEqual(wordAt(l, 16, 3), [2, 3]);
    assert.deepEqual(wordAt(l, 16, 9), [9, 12]);
    assert.deepEqual(wordAt(l, 16, 0), [0, 0]);
    assert.deepEqual(wordAt(l, 16, 13), [13, 13]);
    assert.deepEqual(wordAt(l, 16, 15), [15, 15]);
    // A wide character's second cell ('', width 0) is part of its word.
    const w = line('a 漢_字_b c');
    assert.deepEqual(wordAt(w, 10, 3), [2, 6]);
    assert.deepEqual(wordAt(w, 10, 2), [2, 6]);
});

test('a selection is the cells between its ends, in either order, across rows', () => {
    assert.deepEqual(selectRange([2, 5], [4, 5], 80), { col: 2, row: 5, length: 3 });
    assert.deepEqual(selectRange([4, 5], [2, 5], 80), { col: 2, row: 5, length: 3 });
    assert.deepEqual(selectRange([70, 5], [9, 6], 80), { col: 70, row: 5, length: 20 });
    assert.deepEqual(selectRange([9, 6], [70, 5], 80), { col: 70, row: 5, length: 20 });
    assert.equal(before([79, 5], [0, 6]), true);
    assert.equal(before([0, 6], [79, 5]), false);
    assert.equal(before([3, 6], [3, 6]), false);
});

test('a long press is LONG_PRESS ms; an unanswered scroll holds the next for SCROLL_WAIT ms', () => {
    assert.ok(LONG_PRESS >= 300 && LONG_PRESS <= 600);
    assert.ok(SCROLL_WAIT >= 50 && SCROLL_WAIT <= 300);
});

test('a long press on a blank cell is the system\'s menu where the platform took the field over the grid, else the bar', () => {
    // The platform's own menu is up (it focused the field or cancelled the
    // touch), and the bar would cover it.
    assert.equal(blankPress({ layer: true, cancelled: false, focused: true }), 'system');
    assert.equal(blankPress({ layer: true, cancelled: true, focused: false }), 'system');
    // Lifted before the platform's long press: the bar, so paste is still there.
    assert.equal(blankPress({ layer: true, cancelled: false, focused: false }), 'bar');
    // No field: a fine pointer, a touch laptop.
    assert.equal(blankPress({ layer: false, cancelled: false, focused: false }), 'bar');
    assert.equal(blankPress({ layer: false, cancelled: true, focused: true }), 'bar');
});

test('a paste field\'s insert goes as a paste when it is more than one character or has a control', () => {
    // An emoji is two UTF-16 units but one character.
    for (const t of ['a', 'é', '1', ' ', '😀']) assert.equal(insertAsPaste(t), false, JSON.stringify(t));
    // AutoFill, Scan Text and suggestions insert several characters at once.
    for (const t of ['ab', 'hello ', 'rm -rf x\nls', '\x1b', '\r', '\n', '\x7f', '\x9b', '\x03']) {
        assert.equal(insertAsPaste(t), true, JSON.stringify(t));
    }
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

test('Alt with an arrow moves by word, as under xterm 5.5.0; with another modifier, or composing, it is xterm\'s', () => {
    // Off a Mac: Ctrl's encodings.
    assert.equal(keyBytes(key(37, { altKey: true })), '\x1b[1;5D');
    assert.equal(keyBytes(key(39, { altKey: true })), '\x1b[1;5C');
    assert.equal(keyBytes(key(38, { altKey: true })), '\x1b[1;5A');
    assert.equal(keyBytes(key(40, { altKey: true })), '\x1b[1;5B');
    // On a Mac: readline's word moves; Option+Up and Down are xterm's.
    assert.equal(keyBytes(key(37, { altKey: true }), true), '\x1bb');
    assert.equal(keyBytes(key(39, { altKey: true }), true), '\x1bf');
    assert.equal(keyBytes(key(38, { altKey: true }), true), null);
    assert.equal(keyBytes(key(40, { altKey: true }), true), null);
    for (const mods of [{}, { altKey: true, ctrlKey: true }, { altKey: true, shiftKey: true }, { altKey: true, metaKey: true }]) {
        for (const code of [37, 38, 39, 40]) assert.equal(keyBytes(key(code, mods)), null, `${code} ${JSON.stringify(mods)}`);
    }
    assert.equal(keyBytes({ ...key(37, { altKey: true }), isComposing: true }), null);
    assert.equal(keyBytes(key(66, { altKey: true })), null);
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

test('font sizes: 14 on the desktop, a 7 to 14 default on a touch screen, a pinch from 6 to 28', () => {
    assert.deepEqual({ ...FONT }, { desktop: 14, autoMin: 7, min: 6, max: 28, cols: 80 });
    assert.equal(clampFont(13.26), 13.5);
    assert.equal(clampFont(13.2), 13);
    assert.equal(clampFont(2), 6);
    assert.equal(clampFont(99), 28);
    for (const bad of [NaN, Infinity, '14', null, undefined]) assert.equal(clampFont(bad), null, String(bad));
});

test('a stored font size is used only as clampFont would keep it', () => {
    assert.equal(storedFont('9.5'), 9.5);
    assert.equal(storedFont('28'), 28);
    assert.equal(storedFont('6'), 6);
    for (const bad of [null, '', '5.5', '29', '9.25', '9.50', ' 9', '1e1', '0x10', 'NaN', '-8', '10px', '{"a":1}']) {
        assert.equal(storedFont(bad), null, String(bad));
    }
});

// Columns that fit a frame `width` px wide with a cell 0.6 em wide, cells
// on whole device pixels at dpr 3 (as xterm floors them).
const colsAt = (width) => (size) => Math.floor(width / (Math.floor(size * 0.6 * 3) / 3));

test('the touch default is the largest half pixel at which 80 columns fit, from 7 to 14', () => {
    // An iPhone (390 px, less the frame's inset): 8 px, 80 columns.
    const iphone = colsAt(374);
    const s = autoFont(iphone);
    assert.equal(s, 8);
    assert.ok(iphone(s) >= 80 && iphone(s + 0.5) < 80);
    assert.equal(autoFont(colsAt(300)), 7);
    assert.equal(autoFont(colsAt(836)), 14);
    assert.equal(autoFont(colsAt(2000)), 14);
    const tried = [];
    autoFont((size) => { tried.push(size); return colsAt(500)(size); });
    assert.ok(tried.every((t) => t * 2 === Math.round(t * 2) && t >= 7 && t <= 14), String(tried));
    assert.ok(tried.length <= 6, `${tried.length} measurements`);
    for (let w = 250; w < 1200; w += 7) {
        const f = autoFont(colsAt(w));
        assert.ok(f === 7 || colsAt(w)(f) >= 80, `width ${w}: ${f}`);
        assert.ok(f === 14 || colsAt(w)(f + 0.5) < 80, `width ${w}: ${f} not the largest`);
    }
});

test('a pinch scales the size it started at by the spread, clamped', () => {
    assert.equal(pinchFont(10, 100, 150), 15);
    assert.equal(pinchFont(10, 100, 50), 6);
    assert.equal(pinchFont(10, 100, 1000), 28);
    assert.equal(pinchFont(10, 100, 103), 10.5);
    assert.equal(pinchFont(10, 0, 50), 10);
});

test('a one-finger gesture is a tap until it moves 10 px, then a scroll or nothing by its axis', () => {
    assert.equal(gestureAxis(3, 6), null);
    assert.equal(gestureAxis(2, -12), 'y');
    assert.equal(gestureAxis(12, 4), 'x');
    assert.equal(gestureAxis(8, 8), 'y');
});

test('finger travel is one wheel step per row, the remainder carried', () => {
    assert.deepEqual(dragSteps(0, 25, 10), { steps: 2, carry: 5 });
    assert.deepEqual(dragSteps(5, 7, 10), { steps: 1, carry: 2 });
    assert.deepEqual(dragSteps(2, -14, 10), { steps: -1, carry: -2 });
    assert.deepEqual(dragSteps(0, 9, 10), { steps: 0, carry: 9 });
    assert.deepEqual(dragSteps(4, 9, 0), { steps: 0, carry: 0 });
    let c = 0;
    let n = 0;
    for (let i = 0; i < 100; i++) {
        const r = dragSteps(c, 1.7, 9.5);
        c = r.carry;
        n += r.steps;
    }
    assert.equal(n, Math.trunc(170 / 9.5));
});

test('momentum decays to a stop, and its travel is the integral of its speed', () => {
    let v = 1;
    let travel = 0;
    let frames = 0;
    while (Math.abs(v) >= MOMENTUM.min) {
        const r = momentum(v, 16);
        travel += r.dy;
        v = r.v;
        frames++;
    }
    // 1 px/ms coasts about 1/-ln(0.995) = 200 px, less the tail under min.
    assert.ok(travel > 180 && travel < 200, String(travel));
    assert.ok(frames < 60, String(frames));
    const at = (dt) => {
        let w = 1;
        let d = 0;
        for (let t = 0; t < 400; t += dt) {
            const r = momentum(w, dt);
            d += r.dy;
            w = r.v;
        }
        return d;
    };
    assert.ok(Math.abs(at(8) - at(40)) < 1e-6);
    assert.ok(momentum(-1, 16).dy < 0);
    assert.ok(Math.abs(momentum(1, 0).dy) === 0);
});

test('the release velocity is over the last 100 ms only', () => {
    assert.equal(releaseVelocity([[0, 0], [50, 50], [100, 100]], 100), 1);
    assert.equal(releaseVelocity([[0, 0], [10, 300], [190, 300], [200, 310]], 200), 1);
    assert.equal(releaseVelocity([[0, 0], [50, 100]], 300), 0);
    assert.equal(releaseVelocity([[100, 5]], 100), 0);
});

test('a flick\'s velocity is from its events\' own times, however late the page runs them', () => {
    // A touch event's time is its timeStamp, on performance.now()'s clock.
    assert.equal(eventTime(1000, 1400), 1000);
    assert.equal(eventTime(1000, 1000), 1000);
    // Anything not on that clock within the last ten seconds: the time it is run.
    assert.equal(eventTime(1.7e12, 5000), 5000);
    assert.equal(eventTime(6000, 5000), 5000);
    assert.equal(eventTime(0, 5000), 5000);
    assert.equal(eventTime(undefined, 5000), 5000);
    assert.equal(eventTime(Number.NaN, 5000), 5000);
    assert.equal(eventTime(1000, 12000), 12000);
    // A 1 px/ms flick lifted at 1064, whose events a busy page runs from 1100
    // to 1480.
    const moves = [[1000, 0], [1016, 16], [1032, 32], [1048, 48], [1064, 64]];
    const run = [1100, 1300, 1320, 1340, 1360];
    const byEvent = moves.map(([t, y], i) => [eventTime(t, run[i]), y]);
    assert.equal(releaseVelocity(byEvent, eventTime(1064, 1480)), 1);
    const byRun = moves.map(([, y], i) => [run[i], y]);
    assert.equal(releaseVelocity(byRun, 1480), 0);
});

test('a step is the program\'s wheel report while it tracks the mouse; tmux scrolls only its own alternate screen', () => {
    for (const mode of ['x10', 'vt200', 'drag', 'any']) {
        assert.equal(dragRoute(mode, 'alternate'), 'wheel', mode);
        assert.equal(dragRoute(mode, 'normal'), 'wheel', mode);
    }
    assert.equal(dragRoute('none', 'normal'), 'wheel');
    assert.equal(dragRoute('none', 'alternate'), 'tmux');
});

test('a scroll payload is a signed 16-bit line count, little-endian', () => {
    assert.deepEqual([...scrollPayload(3)], [3, 0]);
    assert.deepEqual([...scrollPayload(-2)], [0xfe, 0xff]);
    assert.deepEqual([...scrollPayload(0)], [0, 0]);
    assert.deepEqual([...scrollPayload(1e6)], [0xff, 0x7f]);
    assert.deepEqual([...scrollPayload(-1e6)], [0, 0x80]);
});

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');

test('program copy: the clipboard and the default selection, as programs send them', () => {
    for (const pc of ['c', '', 's', '0', 's0', 'pc', 'cs']) {
        assert.deepEqual(programCopy(`${pc};${b64('héllo 中文')}`), { kind: 'text', text: 'héllo 中文' }, pc);
    }
    // Primary and the cut buffers alone are not the clipboard.
    for (const pc of ['p', 'q', '1', '7', 'pq']) assert.deepEqual(programCopy(`${pc};${b64('x')}`), { kind: 'invalid' }, pc);
    assert.deepEqual(programCopy(`x;${b64('x')}`), { kind: 'invalid' });
    assert.deepEqual(programCopy(b64('x')), { kind: 'invalid' });
});

test('program copy: the SYN declines copies when the machine is Off, and only then by default', () => {
    // copy:false tells the engine to start no watch.
    assert.deepEqual(synCopyMember(false, true), { copy: false });
    assert.deepEqual(synCopyMember(true, true), { copy: false });
    // Ask first watches too, so the first copy can ask.
    assert.equal(WATCH_WHEN_ASKING, true);
    assert.deepEqual(synCopyMember(true, false), {});
    assert.deepEqual(synCopyMember(false, false), {});
    // The third argument stands for WATCH_WHEN_ASKING flipped.
    assert.deepEqual(synCopyMember(false, false, false), { copy: false });
    assert.deepEqual(synCopyMember(true, false, false), {});
});

test('program copy: the SYN reply says whether the engine carries copies', () => {
    const text = (s) => new TextEncoder().encode(s).buffer;
    assert.equal(synCopy(text('{"scroll":true,"history":true,"copy":true}')), true);
    assert.equal(synCopy(text('{"copy":true}')), true);
    assert.equal(synCopy(text('{"scroll":true,"history":true}')), false);
    assert.equal(synCopy(text('{"copy":"true"}')), false);
    assert.equal(synCopy(text('')), false);
    assert.equal(synCopy(text('null')), false);
});

test('program copy: a query is a query, never text to write', () => {
    assert.deepEqual(programCopy('c;?'), { kind: 'query' });
    assert.deepEqual(programCopy(';?'), { kind: 'query' });
});

test('program copy: strict base64 and UTF-8 only, ESC removed, at most 100 KB', () => {
    assert.equal(PROGRAM_COPY.maxBytes, 100 * 1024);
    for (const pd of ['', 'aGVsbG8', 'aGVs bG8=', 'aGVsbG8=\n', 'aGV-bG8=', 'a===', '====', '!!!!']) {
        assert.deepEqual(programCopy(`c;${pd}`), { kind: 'invalid' }, JSON.stringify(pd));
    }
    // Not UTF-8: a lone continuation byte, an overlong form.
    assert.deepEqual(programCopy(`c;${Buffer.from([0x61, 0x80]).toString('base64')}`), { kind: 'invalid' });
    assert.deepEqual(programCopy(`c;${Buffer.from([0xc0, 0xaf]).toString('base64')}`), { kind: 'invalid' });
    assert.deepEqual(programCopy(`c;${b64('rm\x1b[201~ -rf\x9b\r\n')}`), { kind: 'text', text: 'rm[201~ -rf\n' });
    assert.deepEqual(programCopy(`c;${b64('\x1b')}`), { kind: 'invalid' });
    const max = 'a'.repeat(PROGRAM_COPY.maxBytes);
    assert.deepEqual(programCopy(`c;${b64(max)}`), { kind: 'text', text: max });
    assert.deepEqual(programCopy(`c;${b64(max + 'a')}`), { kind: 'big' });
    assert.deepEqual(programCopy(`c;${b64('abcd')}`, 3), { kind: 'big' });
    assert.deepEqual(programCopy(`c;${b64('abc')}`, 3), { kind: 'text', text: 'abc' });
});

test('program copy: the window covers a release and a relayed round trip, not later output', () => {
    assert.ok(PROGRAM_COPY.window >= 1000 && PROGRAM_COPY.window <= 5000);
});

test('tabCopy: from the tab shell, copy only lowers, or answers the frame\'s own question; Off is never lifted', () => {
    const allowed = { allow: true, off: false };
    const ask = { allow: false, off: false };
    const off = { allow: false, off: true };
    assert.deepEqual(tabCopy(allowed, { allow: false }, false), ask);
    assert.deepEqual(tabCopy(allowed, { allow: false, off: true }, false), off);
    assert.deepEqual(tabCopy(ask, { allow: false, off: true }, false), off);
    assert.deepEqual(tabCopy(allowed, { allow: true }, false), allowed);
    assert.deepEqual(tabCopy(ask, { allow: true }, false), ask);
    assert.deepEqual(tabCopy(ask, { allow: true }, true), allowed);
    for (const asked of [false, true]) {
        assert.deepEqual(tabCopy(off, { allow: true }, asked), off);
        assert.deepEqual(tabCopy(off, { allow: true, off: false }, asked), off);
    }
    assert.deepEqual(tabCopy(allowed, { allow: true, off: true }, true), off);
});

// The frame applies tabCopy, then pausedCopy, to each copy message from the shell.
test('pausedCopy: a tab\'s switch off writes nothing; on gives back the mode held, never more', () => {
    const step = (held, m, asked = false) => {
        const mode = tabCopy(held, m, asked);
        return { mode, now: pausedCopy(mode, m.paused) };
    };
    const allowed = { allow: true, off: false };
    const ask = { allow: false, off: false };
    const off = { allow: false, off: true };
    let s = step(allowed, { allow: true, paused: true });
    assert.deepEqual(s.now, { allow: false, off: false });
    assert.deepEqual(s.mode, allowed);
    s = step(s.mode, { allow: true });
    assert.deepEqual(s.now, allowed);
    // The switch is no answer to a question.
    s = step(ask, { allow: false, paused: true });
    assert.deepEqual(s.now, ask);
    for (const asked of [false, true]) {
        s = step(ask, { allow: false, paused: true }, asked);
        s = step(s.mode, { allow: false }, asked);
        assert.deepEqual(s.now, ask);
    }
    // A shell that says allow as the switch comes back on gets no more than
    // the mode held.
    assert.deepEqual(step(ask, { allow: true }).now, ask);
    assert.deepEqual(step(off, { allow: true }).now, off);
    assert.deepEqual(step(off, { allow: true, off: false }, true).now, off);
    // A lowering while paused holds when the switch is on again.
    s = step(allowed, { allow: true, paused: true });
    s = step(s.mode, { allow: false, off: true, paused: true });
    s = step(s.mode, { allow: true });
    assert.deepEqual(s.now, off);
    assert.deepEqual(pausedCopy(off, true), off);
    assert.deepEqual(pausedCopy(off, false), off);
});

test('no resource-frame file reads the clipboard: no read or readText, no execCommand paste', () => {
    const files = ['term.js', 'keybar.js', 'lem-frame.js', 'app-frame.js', 'connection.js', 'clear.js', 'ws-shim.js',
        'device-shim.js', 'label-sw.js', 'runtime-common.js', 'lem-label.js', 'lem-wire.js', 'lem-protocol.js',
        'rows.js', 'draw.js', 'draw-cells.js', 'draw-glyphs.js', 'draw-gl.js', 'draw-2d.js', 'draw-dom.js', 'draw-text.js',
        'draw-input.js', 'term-rows.js', 'agent-view.js', 'agent-diff.js', 'agent-panel.js', 'agent-file.js', 'agent-files.js', 'folder.js', 'paths.js', 'agent-stream.js', 'agent-box.js', 'agent-decide.js', 'agent-names.js', 'viewer.js', 'markdown.js',
        'svg.js', 'agent-ask.js', 'agent-start.js', 'open-stream.js'];
    for (const f of files) {
        // Comments may name what is not done; the code may not do it.
        const code = readFileSync(new URL(`../${f}`, import.meta.url), 'utf8')
            .replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
        assert.doesNotMatch(code, /clipboard\s*(\?\.|\.)\s*read(Text)?\b/, f);
        assert.doesNotMatch(code, /\[\s*['"`]read(Text)?['"`]\s*\]/, f);
        assert.doesNotMatch(code, /execCommand\s*\(\s*['"`]paste['"`]/i, f);
        assert.doesNotMatch(code, /clipboard-read/, f);
    }
});

test('askAnswered: an allow answers the ask only within offerFor; later it is no answer, and stays Ask first', () => {
    const at = 1000;
    assert.equal(askAnswered(null, at), false);
    assert.equal(askAnswered(at, at), true);
    assert.equal(askAnswered(at, at + PROGRAM_COPY.offerFor), true);
    assert.equal(askAnswered(at, at + PROGRAM_COPY.offerFor + 1), false);
    assert.equal(askAnswered(at, at + 3_600_000), false);
    assert.equal(askAnswered(at, at - 1), false);
    const ask = { allow: false, off: false };
    assert.deepEqual(tabCopy(ask, { allow: true }, askAnswered(at, at + PROGRAM_COPY.offerFor + 1)), ask);
    assert.deepEqual(tabCopy(ask, { allow: true }, askAnswered(at, at + 10)), { allow: true, off: false });
});

test('the renderer: WebGL while shown and a few seconds hidden, then the DOM until shown again', () => {
    const c = new RendererChoice({ releaseAfter: 5000, maxLosses: 3 });
    c.shown(true, 0);
    assert.equal(c.want('dom', 0), 'webgl');
    assert.equal(c.wait('webgl', 0), null);
    c.shown(false, 1000);
    assert.equal(c.want('webgl', 3000), 'webgl');
    assert.equal(c.wait('webgl', 3000), 3000);
    assert.equal(c.want('webgl', 6000), 'dom');
    assert.equal(c.wait('dom', 6000), null);
    // A hidden frame never asks for a context.
    assert.equal(c.want('dom', 1500), 'dom');
    c.shown(true, 7000);
    assert.equal(c.want('dom', 7000), 'webgl');
    const h = new RendererChoice();
    h.shown(false, 0);
    assert.equal(h.want('dom', 0), 'dom');
    h.shown(true, 10);
    assert.equal(h.want('dom', 10), 'webgl');
});

test('the renderer: a lost context falls back to the DOM until hidden and shown, and for good after maxLosses', () => {
    const c = new RendererChoice({ releaseAfter: 5000, maxLosses: 3 });
    c.shown(true, 0);
    c.lost();
    assert.equal(c.want('dom', 1), 'dom', "asked again at once, it would take another frame's context");
    c.shown(true, 2);
    assert.equal(c.want('dom', 2), 'dom', 'still shown: still the DOM');
    c.shown(false, 3);
    c.shown(true, 4);
    assert.equal(c.want('dom', 4), 'webgl');
    c.lost();
    c.shown(false, 5);
    c.shown(true, 6);
    assert.equal(c.want('dom', 6), 'webgl');
    c.lost();
    c.shown(false, 7);
    c.shown(true, 8);
    assert.equal(c.want('dom', 8), 'dom', 'three losses: the DOM for good');
    // No WebGL2: the DOM for good.
    const f = new RendererChoice();
    f.shown(true, 0);
    f.failed();
    assert.equal(f.want('dom', 0), 'dom');
    f.shown(false, 1);
    f.shown(true, 2);
    assert.equal(f.want('dom', 2), 'dom');
    assert.ok(GPU.releaseAfter >= 1000 && GPU.maxLosses >= 1);
});

test('a software GL is known by its name: SwiftShader, llvmpipe, softpipe, "Software", Microsoft Basic Render; real GPUs are not', () => {
    const software = [
        'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)',
        'Google SwiftShader',
        'llvmpipe (LLVM 15.0.6, 256 bits)',
        'Mesa/X.org, llvmpipe (LLVM 17.0.6, 256 bits)',
        'softpipe',
        'Software Rasterizer',
        'ANGLE (Microsoft, Microsoft Basic Render Driver Direct3D11 vs_5_0 ps_5_0, D3D11)',
        'Microsoft Basic Render Driver',
    ];
    const hardware = [
        'ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)',
        'Apple GPU',
        'ANGLE (Intel, Mesa Intel(R) UHD Graphics 620 (KBL GT2), OpenGL 4.6)',
        'NVIDIA GeForce RTX 3080/PCIe/SSE2',
        'AMD Radeon Pro 5500M OpenGL Engine',
        'Adreno (TM) 650',
        'Mali-G78',
        'Mozilla',
        '',
    ];
    for (const n of software) assert.equal(softwareGl(n), true, n);
    for (const n of hardware) assert.equal(softwareGl(n), false, n);
    assert.equal(softwareGl(null), false);
    assert.equal(softwareGl(undefined), false);
    // WebKit's "Apple GPU": a GPU on an Apple device, a mask elsewhere.
    assert.equal(softwareGl('Apple GPU', true), false);
    assert.equal(softwareGl('Apple GPU', false), true);
    assert.equal(softwareGl('ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)', false), false);
    assert.equal(appleDevice('MacIntel', ''), true);
    assert.equal(appleDevice('iPhone', ''), true);
    assert.equal(appleDevice('', 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15'), true);
    assert.equal(appleDevice('Linux x86_64', 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15'), false);
    assert.equal(appleDevice('Win32', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'), false);
    // Safari's user agent on Linux (WebKitGTK, a harness): the platform says.
    assert.equal(appleDevice('Linux x86_64', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15'), false);
    // Entries are lower case, matched inside the name.
    for (const s of SOFTWARE_GL) assert.equal(s, s.toLowerCase());
    assert.ok(Object.isFrozen(SOFTWARE_GL));
});

test('slow WebGL: output waiting and parsed under the floor, or frames too far apart, for some windows in a row; then for good', () => {
    const w = (o) => ({ ms: 1000, parsed: 8 << 20, pending: 0, arrived: 8 << 20, frame: 16, ...o });
    const behind = w({ parsed: 512 << 10, pending: 900 << 10 });
    const choppy = w({ frame: 600 });
    const ok = new SlowGpu();
    for (let i = 0; i < 20; i++) assert.equal(ok.window(w({})), false);
    // Slow output that xterm keeps up with (nothing waiting): not behind.
    for (let i = 0; i < 20; i++) assert.equal(ok.window(w({ parsed: 1000, pending: 0, arrived: 1000 })), false);
    // A quiet terminal whose frames are slow (nothing arriving): not choppy.
    for (let i = 0; i < 20; i++) assert.equal(ok.window(w({ parsed: 0, arrived: 0, frame: 900 })), false);
    // Behind for windows - 1 windows, then caught up: the run starts again.
    const s = new SlowGpu();
    for (let i = 0; i < SLOW_GPU.windows - 1; i++) assert.equal(s.window(behind), false);
    assert.equal(s.window(w({})), false);
    for (let i = 0; i < SLOW_GPU.windows - 1; i++) assert.equal(s.window(choppy), false);
    // A gap (hidden) breaks the run too.
    s.reset();
    for (let i = 0; i < SLOW_GPU.windows - 1; i++) assert.equal(s.window(i % 2 ? behind : choppy), false);
    assert.equal(s.window(behind), true);
    // For good: fine windows, a reset, change nothing.
    s.reset();
    assert.equal(s.window(w({})), true);
    const t = new SlowGpu();
    for (let i = 0; i < SLOW_GPU.windows; i++) t.window(w({ ms: 500, parsed: SLOW_GPU.parseFloor / 2 + 1, pending: 900 << 10 }));
    assert.equal(t.slow, false);
    // From the measurements: software WebGL fell to 0.5-1.8 MiB/s parsed
    // and 300 ms+ frames; the DOM parsed 4.5 MiB/s or more.
    assert.ok(SLOW_GPU.parseFloor >= 1.8 * 2 ** 20 && SLOW_GPU.parseFloor < 4.5 * 2 ** 20);
    assert.ok(SLOW_GPU.frameBound >= 50 && SLOW_GPU.frameBound < 300);
    assert.ok(SLOW_GPU.windows * SLOW_GPU.window >= 2000);
    // The atlas: renewed past an area ordinary output never fills (a page
    // is 512 px square), well under what a frame can hold.
    assert.ok(SLOW_GPU.atlasArea >= 8 * 512 * 512 && SLOW_GPU.atlasArea <= 16 << 20);
});

test('output credit: output is granted back as xterm parses it, the rest as it is taken, the tag counted', () => {
    assert.deepEqual(outputCredit(Uint8Array.of(1, 0x61, 0x62)), { bytes: 3, onParse: true });
    assert.deepEqual(outputCredit(Uint8Array.of(2, 0x61).buffer), { bytes: 2, onParse: true });
    // A tag alone, a history answer, a size, an empty FIN: at once.
    assert.deepEqual(outputCredit(Uint8Array.of(1)), { bytes: 1, onParse: false });
    assert.deepEqual(outputCredit(Uint8Array.of(6, 0, 0)), { bytes: 3, onParse: false });
    assert.deepEqual(outputCredit(Uint8Array.of(7, 80, 0, 24, 0)), { bytes: 5, onParse: false });
    assert.deepEqual(outputCredit(new Uint8Array(0)), { bytes: 0, onParse: false });
});

test('the pane-mode chord: a trusted Ctrl+Shift+Space keydown only; Ctrl+Space and Shift+Space stay the program\'s, a script\'s event is no chord', () => {
    const k = (mods) => ({ type: 'keydown', isTrusted: true, isComposing: false, key: ' ', code: 'Space', keyCode: 32, ctrlKey: true, altKey: false, metaKey: false, shiftKey: true, ...mods });
    assert.equal(paneChord(k({})), true);
    assert.equal(paneChord(k({ key: 'Unidentified' })), true, 'by its code, whatever the layout says');
    assert.equal(paneChord(k({ isTrusted: false })), false);
    assert.equal(paneChord(k({ isTrusted: undefined })), false);
    // Ctrl+Space is NUL (set-mark in an editor), Shift+Space a space.
    assert.equal(paneChord(k({ shiftKey: false })), false);
    assert.equal(paneChord(k({ ctrlKey: false })), false);
    assert.equal(paneChord(k({ altKey: true })), false);
    assert.equal(paneChord(k({ metaKey: true })), false);
    assert.equal(paneChord(k({ key: 'a', code: 'KeyA', keyCode: 65 })), false);
    assert.equal(paneChord(k({ type: 'keyup' })), false);
    assert.equal(paneChord(k({ type: 'keypress' })), false);
    assert.equal(paneChord(k({ isComposing: true })), false);
    // xterm's default branch skips Ctrl with Shift, so the chord sends no bytes.
    assert.equal(keyBytes(k({})), null);
    assert.equal(keyBytes(k({}), true), null);
});

test('find opens on Ctrl+Shift+F, or Cmd+F on a Mac, a key no program gets; Ctrl+F stays the shell\'s', () => {
    const k = (mods) => ({ type: 'keydown', key: 'f', keyCode: 70, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, ...mods });
    assert.equal(findKey(k({ ctrlKey: true, shiftKey: true, key: 'F' }), false), true);
    assert.equal(findKey(k({ metaKey: true }), true), true);
    assert.equal(findKey(k({ metaKey: true, shiftKey: true }), true), true);
    // ^F (readline's forward-char, an editor's page down) is the program's.
    assert.equal(findKey(k({ ctrlKey: true }), false), false);
    assert.equal(findKey(k({ ctrlKey: true }), true), false);
    assert.equal(findKey(k({ ctrlKey: true, shiftKey: true, altKey: true }), false), false);
    assert.equal(findKey(k({ metaKey: true }), false), false);
    assert.equal(findKey(k({ ctrlKey: true, metaKey: true }), true), false);
    assert.equal(findKey(k({ ctrlKey: true, shiftKey: true, key: 'G', keyCode: 71 }), false), false);
    assert.equal(findKey(k({ type: 'keyup', ctrlKey: true, shiftKey: true }), false), false);
});

test('find\'s count: the current match of how many, or none, or past the limit', () => {
    assert.equal(findCountText(0, 0), 'No matches');
    assert.equal(findCountText(0, 1), '1 of 1');
    assert.equal(findCountText(2, 12), '3 of 12');
    assert.equal(findCountText(-1, 1), '1 match');
    assert.equal(findCountText(-1, 7), '7 matches');
    assert.equal(findCountText(-1, FIND.highlightLimit), `${FIND.highlightLimit}+ matches`);
    assert.equal(findCountText(3, FIND.highlightLimit), `${FIND.highlightLimit}+ matches`);
    // The decorations' colours are #RRGGBB (the addon's format).
    for (const [k, v] of Object.entries(FIND.decorations)) assert.match(v, /^#[0-9a-f]{6}$/, k);
    assert.ok(Object.isFrozen(FIND) && Object.isFrozen(FIND.decorations));
});

test('the bell: at most one flash a BELL.every, none while hidden, so a program cannot strobe the pane', () => {
    assert.ok(BELL.every >= 1000, 'more often than once a second');
    assert.ok(BELL.flash > 0 && BELL.flash <= 250);
    assert.equal(bellDue(-Infinity, 0, true), true);
    assert.equal(bellDue(-Infinity, 0, false), false, 'a hidden frame flashed');
    let last = -Infinity;
    let flashes = 0;
    for (let t = 0; t < 5000; t += 10) {
        if (bellDue(last, t, true)) {
            last = t;
            flashes++;
        }
    }
    assert.equal(flashes, 5);
    assert.equal(bellDue(1000, 1999, true), false);
    assert.equal(bellDue(1000, 2000, true), true);
});

test('widths: the graphemes addon\'s Unicode 15 with clusters, the invisible format characters no cell, as tmux takes them', () => {
    // term.js relies on the vendored addon's version string and provider field.
    const src = readFileSync(new URL('../vendor/addon-unicode-graphemes-0.4.0/lib/addon-unicode-graphemes.js', import.meta.url), 'utf8');
    assert.ok(src.includes(`"${UNICODE.base}"`));
    assert.ok(src.includes('this._provider15Graphemes=new '));
    // Measured: tmux 3.2a, 3.3a and 3.8 put each between a and b in no cell.
    for (const cp of [0x200b, 0x200e, 0x200f, 0x202a, 0x202e, 0x2060, 0x2061, 0x2066, 0x2069, 0xfeff, 0x061c, 0x180e, 0xe0001]) {
        assert.equal(zeroWidth(cp), true, cp.toString(16));
    }
    // ...and these in one (the soft hyphen), or the addon has them (ZWJ, ZWNJ, VS16, CGJ, tags).
    for (const cp of [0x61, 0xad, 0x200c, 0x200d, 0xfe0f, 0x034f, 0xe0041, 0x4e2d, 0x1f600]) assert.equal(zeroWidth(cp), false, cp.toString(16));
    // xterm's property value: kind << 3 | width << 1 | joins.
    const base = {
        version: UNICODE.base,
        ambiguousCharsAreWide: false,
        wcwidth: () => 1,
        charProperties: (cp, preceding) => (7 << 3) | (1 << 1) | (preceding === 0 ? 0 : 0),
    };
    const p = tmuxWidths(base);
    assert.equal(p.version, UNICODE.version);
    assert.notEqual(UNICODE.version, UNICODE.base);
    assert.equal(p.wcwidth(0x200b), 0);
    assert.equal(p.wcwidth(0x61), 1);
    // After a wide cell: joins it, the width the cell's (no column taken), kind 0.
    const wide = (3 << 3) | (2 << 1);
    assert.equal(p.charProperties(0x200b, wide), (2 << 1) | 1);
    assert.equal(p.charProperties(0x2066, (1 << 1)), (1 << 1) | 1);
    assert.equal(p.charProperties(0x200b, 0), base.charProperties(0x200b, 0));
    assert.equal(p.charProperties(0x61, wide), base.charProperties(0x61, wide));
});

test('safeLink: no user name or password before the host (a name that is not where the link goes)', () => {
    assert.equal(safeLink('https://accounts.example.com@evil.example/'), null);
    assert.equal(safeLink('https://user:pass@evil.example/'), null);
    assert.equal(safeLink('http://:x@evil.example/'), null);
    assert.equal(safeLink('https://evil.example/a@b'), 'https://evil.example/a@b');
    assert.equal(safeLink('https://docs.example.com/x?u=a@b.c'), 'https://docs.example.com/x?u=a@b.c');
});

test('links: with a mouse only Ctrl+click (Cmd+click on a Mac) acts; a tap, or a click in a view, asks first', () => {
    const click = (m = {}) => ({ ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...m });
    assert.equal(linkAction(click(), { mac: false, touch: false, view: false }), null);
    assert.equal(linkAction(click({ shiftKey: true }), { mac: false, touch: false, view: false }), null);
    assert.equal(linkAction(click({ ctrlKey: true }), { mac: false, touch: false, view: false }), 'open');
    assert.equal(linkAction(click({ metaKey: true }), { mac: false, touch: false, view: false }), null);
    assert.equal(linkAction(click({ metaKey: true }), { mac: true, touch: false, view: false }), 'open');
    assert.equal(linkAction(click({ ctrlKey: true }), { mac: true, touch: false, view: false }), null);
    assert.equal(linkAction(click(), { mac: true, touch: false, view: false }), null);
    assert.equal(linkAction(click({ ctrlKey: true }), { mac: false, touch: false, view: true }), 'ask');
    assert.equal(linkAction(click(), { mac: false, touch: false, view: true }), null);
    for (const view of [false, true]) assert.equal(linkAction(click(), { mac: false, touch: true, view }), 'ask');
    assert.equal(linkTitle('https://a.example/', { mac: false, touch: false }), 'https://a.example/\nCtrl+click to open');
    assert.equal(linkTitle('https://a.example/', { mac: true, touch: false }), 'https://a.example/\nCmd+click to open');
    assert.equal(linkTitle('https://a.example/', { mac: false, touch: true }), 'https://a.example/');
});

test('an optional addon: its script missing, or the addon failing, leaves the terminal without it', () => {
    const loaded = [];
    const term = { loadAddon: (a) => loaded.push(a) };
    const addon = { activate() {} };
    assert.equal(optionalAddon(term, () => addon), addon);
    assert.deepEqual(loaded, [addon]);
    // The global never defined (its script did not load).
    assert.equal(optionalAddon(term, () => new NoSuchAddon.NoSuchAddon()), null);
    assert.equal(optionalAddon(term, () => { throw new Error('bad'); }), null);
    const failing = { loadAddon: () => { throw new Error('activate failed'); } };
    assert.equal(optionalAddon(failing, () => addon), null);
    assert.equal(loaded.length, 1);
    assert.deepEqual(selectionButtons({ find: true }), { copy: true, find: true });
    assert.deepEqual(selectionButtons({ find: false }), { copy: true, find: false });
});

const gateAt = () => {
    const env = { t: 0, focus: false, asked: [] };
    const gate = new KeyGate({ now: () => env.t, hasFocus: () => env.focus, ask: (has) => env.asked.push(has) });
    return { env, gate };
};

test('KeyGate: a push (the window takes the keys, no give, no press) arms nothing, and asks the dashboard', () => {
    const { env, gate } = gateAt();
    env.focus = true;
    gate.focus();
    assert.equal(gate.live, false, 'a frame pushed into was armed');
    assert.deepEqual(env.asked, [true]);
    gate.give();
    assert.equal(gate.live, true, 'the dashboard\'s give');
});

test('KeyGate: a give whose keys never came arms nothing later', () => {
    const { env, gate } = gateAt();
    // The window is not focused yet at the give: the keys follow it.
    gate.give();
    env.t += 50;
    env.focus = true;
    gate.focus();
    assert.equal(gate.live, true, 'the keys that followed a give');
    gate.blur();
    env.focus = false;
    // A give whose keys went elsewhere; a push long after it.
    gate.give();
    env.t += ARM_MS;
    env.focus = true;
    gate.focus();
    assert.equal(gate.live, false, 'a push long after a give was armed by it');
});

test('KeyGate: the window losing the keys disarms it, and says so', () => {
    const { env, gate } = gateAt();
    env.focus = true;
    gate.give();
    gate.blur();
    env.focus = false;
    assert.equal(gate.live, false, 'a frame that lost the keys stayed armed');
    assert.deepEqual(env.asked, [false]);
    env.focus = true;
    gate.focus();
    assert.equal(gate.live, false, 'a push back after a blur was armed');
});

test('KeyGate: a press arms only if trusted; one before the keys arrive arms for ARM_MS', () => {
    const { env, gate } = gateAt();
    env.focus = true;
    gate.press(false);
    assert.equal(gate.live, false, 'a synthetic press armed the frame');
    gate.press(true);
    assert.equal(gate.live, true);
    gate.blur();
    // A press on the frame without the keys: they follow it.
    env.focus = false;
    env.t = 10_000;
    gate.press(true);
    assert.equal(gate.live, true, 'the press itself (a key bar button)');
    env.t += 50;
    env.focus = true;
    gate.focus();
    env.t += ARM_MS;
    assert.equal(gate.live, true, 'the keys that followed a press');
    assert.deepEqual(env.asked, [false], 'a frame armed by a press asks nothing');
    // A press whose keys never came: past ARM_MS a push arms nothing.
    gate.blur();
    env.focus = false;
    gate.press(true);
    env.t += ARM_MS;
    assert.equal(gate.live, false, 'an old press kept the frame live');
    env.focus = true;
    gate.focus();
    assert.equal(gate.live, false, 'a push long after a press was armed by it');
});

test('KeyGate: a new connection keeps the frame armed only while it has the keys', () => {
    const { env, gate } = gateAt();
    env.focus = true;
    gate.give();
    gate.session();
    assert.equal(gate.live, true);
    env.focus = false;
    gate.session();
    assert.equal(gate.live, false, 'a reconnect without the keys stayed armed');
});

// WebKit refuses the grid's focus for a while after an open.
const gridAt = () => {
    const env = { t: 0, focus: true, active: 'body', find: false, calls: 0, timers: [] };
    const focusGrid = gridFocuser({
        focusGrid: () => {
            env.calls++;
            if (env.grants) env.active = 'grid';
        },
        hasFocus: () => env.focus,
        idle: () => env.active === 'body',
        findOpen: () => env.find,
        now: () => env.t,
        setTimeout: (fn, ms, ...a) => {
            env.timers.push(() => fn(...a));
            return env.timers.length;
        },
        clearTimeout: () => {},
    });
    const tick = () => {
        env.t += GRID_RETRY.every;
        const fn = env.timers.shift();
        if (fn !== undefined) fn();
    };
    return { env, focusGrid, tick };
};

test('gridFocuser: refused, it asks again until the grid has the keys, for GRID_RETRY.for at most', () => {
    const { env, focusGrid, tick } = gridAt();
    focusGrid();
    assert.equal(env.calls, 1);
    tick();
    assert.equal(env.calls, 2);
    env.grants = true;
    tick();
    assert.equal(env.calls, 3);
    assert.equal(env.timers.length, 0, 'it asked on once the grid had them');
    const g = gridAt();
    g.focusGrid();
    for (let i = 0; i < 100; i++) g.tick();
    assert.equal(g.env.calls, 1 + GRID_RETRY.for / GRID_RETRY.every);
});

test('gridFocuser: no retry once the frame lost the keys (a dashboard button\'s)', () => {
    const { env, focusGrid, tick } = gridAt();
    focusGrid();
    env.focus = false;
    tick();
    assert.equal(env.calls, 1, 'a retry took the keys back from the dashboard');
});

test('gridFocuser: no retry once find has the keys, or is open', () => {
    const a = gridAt();
    a.focusGrid();
    a.env.find = true;
    a.env.active = 'find';
    a.tick();
    assert.equal(a.env.calls, 1, 'a retry took the keys from find\'s field: its typing went to the shell');
    const b = gridAt();
    b.focusGrid();
    // Find open, its field not (yet) focused.
    b.env.find = true;
    b.tick();
    assert.equal(b.env.calls, 1, 'a retry took the keys to the grid while find was open');
});

test('titleText: no controls, bidi or invisible characters, one line, at most 120 bytes', () => {
    assert.equal(titleText('vim main.go'), 'vim main.go');
    assert.equal(titleText('  a\tb\r\nc  '), 'a b c');
    assert.equal(titleText('red\x1b[31m\x07\x9bx'), 'red[31mx');
    assert.equal(titleText('evil‮gnp.exe'), 'evilgnp.exe');
    assert.equal(titleText('a⁦b⁧c⁨d⁩e‎f‏g؜h'), 'abcdefgh');
    assert.equal(titleText('a​b­c﻿d\u{e0041}e'), 'abcde');
    assert.equal(titleText('line one line two'), 'line one line two');
    assert.equal(titleText('<img src=x onerror=alert(1)>'), '<img src=x onerror=alert(1)>', 'text stays text: the dashboard never parses it');
    assert.equal(titleText(''), '');
    assert.equal(titleText('\x1b\x07 ‮'), '');
    assert.equal(titleText('x'.repeat(10_000)).length, SIGNALS.titleMax);
    assert.equal(new TextEncoder().encode(titleText('é'.repeat(100))).length, 120);
    assert.equal(titleText('ab' + '\u{1f600}'.repeat(40)).length, 2 + 2 * 29);
    for (const raw of ['x'.repeat(500), 'a‮b\nc\x00', 'é'.repeat(200), 'tab\tbell\x07']) {
        assert.equal(validateFrameMessage({ v: 1, t: 'title', s: titleText(raw) }), 'title', JSON.stringify(raw));
    }
});

test('programStatus: the root record\'s state only; a query, a child record, an unknown state or a report past a cap changes nothing', () => {
    for (const s of PROGRAM_STATES) assert.equal(programStatus(`state=${s}`), s);
    assert.equal(programStatus('state=clear'), 'none');
    assert.equal(programStatus('state=blocked:kind=permission:msg=QWxsb3cgcm0/'), 'blocked');
    assert.equal(programStatus('state=working:progress=40:app=cargo'), 'working');
    // The last of a repeated key wins; a malformed pair is skipped.
    assert.equal(programStatus('state=idle:state=done'), 'done');
    assert.equal(programStatus('STATE=x:state=working:bad pair:=y'), 'working');
    assert.equal(programStatus('?'), null, 'a query is never taken (or answered)');
    assert.equal(programStatus(''), null);
    assert.equal(programStatus('state=urgent'), null);
    assert.equal(programStatus('state=Working'), null);
    assert.equal(programStatus('app=cargo'), null);
    assert.equal(programStatus('state=done:id=build/test'), null, 'a child record');
    assert.equal(programStatus('state=clear:id=build'), null, 'a child record\'s clear');
    assert.equal(programStatus('state=done:id='), 'done');
    assert.equal(programStatus(`state=done:msg=${'A'.repeat(2733)}`), null);
    assert.equal(programStatus(`state=done:title=${'A'.repeat(257)}`), null);
    assert.equal(programStatus(`state=done:app=${'a'.repeat(33)}`), null);
    assert.equal(programStatus(`state=done:${'x'.repeat(4096)}`), null);
    assert.equal(programStatus(`state=done:${'k'.repeat(17)}=v`), 'done', 'a long key is a malformed pair');
    assert.equal(programStatus('state=done:msg=<b>'), 'done', 'a bad value is a skipped pair');
    assert.equal(programStatus(7501), null);
    for (const s of [...PROGRAM_STATES, 'none']) assert.equal(validateFrameMessage({ v: 1, t: 'status', s }), 'status');
});

// A fake clock for latestSender: later() runs once run() passes its time.
function fakeClock() {
    const c = { t: 0, timers: [] };
    c.now = () => c.t;
    c.later = (fn, ms) => c.timers.push({ at: c.t + ms, fn });
    c.run = (to) => {
        c.t = to;
        for (let i = 0; i < c.timers.length; i++) {
            if (c.timers[i].at <= c.t) {
                const [x] = c.timers.splice(i, 1);
                i--;
                x.fn();
            }
        }
    };
    return c;
}

test('latestSender: at most one send an interval, the last value made meanwhile, never the same value twice in a row', () => {
    const c = fakeClock();
    const sent = [];
    const send = latestSender((v) => sent.push(v), 300, c);
    send('a');
    assert.deepEqual(sent, ['a']);
    send('a');
    assert.deepEqual(sent, ['a'], 'the same value again');
    c.t = 10;
    send('b');
    send('c');
    send('d');
    assert.deepEqual(sent, ['a'], 'within the interval');
    c.run(300);
    assert.deepEqual(sent, ['a', 'd'], 'the last one made meanwhile');
    c.t = 400;
    send('d');
    c.run(700);
    assert.deepEqual(sent, ['a', 'd']);
    send('e');
    assert.deepEqual(sent, ['a', 'd', 'e'], 'after the interval, at once');
    // Back to the value last sent, within the interval.
    c.t = 710;
    send('f');
    send('e');
    c.run(1100);
    assert.deepEqual(sent, ['a', 'd', 'e']);
    const f = fakeClock();
    const flood = [];
    const fsend = latestSender((v) => flood.push(v), SIGNALS.every, f);
    for (let i = 0; i < 1000; i++) {
        f.run(i * 2);
        fsend(`t${i}`);
    }
    f.run(5000);
    assert.ok(flood.length <= Math.ceil(2000 / SIGNALS.every) + 1, `${flood.length} sends`);
    assert.equal(flood.at(-1), 't999');
    assert.ok(SIGNALS.every >= 250, 'more than 4 a second: the dashboard would drop some');
    assert.ok(SIGNALS.bellEvery >= 1000);
});

test('the frame never answers OSC 7501 or reports a title: its handler only posts, and windowOptions stay off', () => {
    const src = readFileSync(new URL('../term.js', import.meta.url), 'utf8');
    const at = src.indexOf('registerOscHandler(7501');
    const handler = src.slice(at, src.indexOf('});', at));
    assert.match(handler, /tellStatus\(s\)/);
    assert.doesNotMatch(handler, /send\(|input\(|swsp|post\(/);
    assert.match(src, /getWinTitle: false/);
    assert.match(src, /getIconTitle: false/);
    assert.match(src, /pushTitle: false, popTitle: false/);
});

test('taggedFrames: input of any size goes as frames the stream can carry, each with the tag, in order', () => {
    for (const n of [0, 1, 5, SWSP_CHUNK_SIZE - 2, SWSP_CHUNK_SIZE - 1, SWSP_CHUNK_SIZE, SWSP_CHUNK_SIZE + 1, 65534, 65535, 65536, 70 * 1024, 200 * 1024, 2 * 1024 * 1024]) {
        const bytes = new Uint8Array(n);
        for (let i = 0; i < n; i++) bytes[i] = (i * 31 + (i >> 8)) & 0xff;
        const frames = taggedFrames(3, bytes);
        assert.equal(frames.length, Math.max(1, Math.ceil(n / (SWSP_CHUNK_SIZE - 1))), `${n}: frames`);
        const back = new Uint8Array(n);
        let at = 0;
        for (const [flags, payload] of frames) {
            assert.equal(flags, FLAG_DAT, `${n}: flags`);
            assert.ok(payload.byteLength >= 1 && payload.byteLength <= SWSP_CHUNK_SIZE, `${n}: a payload of ${payload.byteLength}`);
            assert.equal(payload[0], 3, `${n}: the tag`);
            back.set(payload.subarray(1), at);
            at += payload.byteLength - 1;
        }
        assert.equal(at, n, `${n}: bytes carried`);
        assert.ok(Buffer.from(back).equals(Buffer.from(bytes)), `${n}: the bytes, in order`);
    }
});

test('taggedFrames: a multi-byte character may end one frame and begin the next; the bytes are whole', () => {
    const text = '😀'.repeat(SWSP_CHUNK_SIZE);
    const bytes = new TextEncoder().encode(text);
    const frames = taggedFrames(0, bytes);
    assert.notEqual((frames[0][1].byteLength - 1) % 4, 0, 'the first frame ends inside a character');
    const back = Buffer.concat(frames.map(([, p]) => Buffer.from(p.subarray(1))));
    assert.equal(back.toString('utf8'), text);
});

test('Durations: the last TRIP.keep, whole milliseconds, median and 95th percentile by rank', () => {
    const d = new Durations(4);
    assert.deepEqual(d.summary(), { n: 0, p50: 0, p95: 0 });
    for (const v of [10.4, 30, 20, 40, 50.6]) d.add(v);
    assert.deepEqual(d.summary(), { n: 4, p50: 30, p95: 51 }, 'the first went; 50.6 rounds');
    d.add(-5);
    d.add(TRIP.max + 1);
    d.add(NaN);
    assert.deepEqual(d.summary(), { n: 4, p50: 40, p95: TRIP.max }, 'clamped to 0..max; NaN dropped');
    const big = new Durations();
    for (let i = 1; i <= 100; i++) big.add(i);
    assert.deepEqual(big.summary(), { n: 100, p50: 50, p95: 95 });
});

test('TripTimes: a key typed at rest is timed from its event to the frame after its echo is drawn', () => {
    const t = new TripTimes(false);
    t.drawn(0);
    t.input(1000);
    t.sent(1002);
    assert.equal(t.output(1030), true, 'its echo: a draw to watch for');
    assert.equal(t.output(1031), false, 'more output: already watched');
    t.drawn(1050);
    assert.deepEqual(t.key.summary(), { n: 1, p50: 50, p95: 50 });
});

test('TripTimes: no figure from a flood, a second key outstanding, a key with no event, or a page hidden', () => {
    const t = new TripTimes(false);
    t.drawn(0);
    // Output still arriving when the key goes.
    t.output(1000);
    t.input(1100);
    t.sent(1101);
    assert.equal(t.output(1110), false);
    t.drawn(1120);
    // Two keys, the first unanswered: neither counts.
    t.input(2000);
    t.sent(2001);
    t.input(2050);
    t.sent(2051);
    t.output(2060);
    t.drawn(2070);
    // Bytes with no key or input event just before (a mouse report, the key bar).
    t.sent(3000);
    t.output(3010);
    t.drawn(3020);
    // Hidden between the key and its draw.
    t.input(4000);
    t.sent(4001);
    t.output(4010);
    t.hidden();
    t.drawn(4020);
    // An echo that comes past TRIP.keyGive.
    t.input(5000);
    t.sent(5001);
    t.output(5001 + TRIP.keyGive + 10);
    t.drawn(5001 + TRIP.keyGive + 20);
    assert.equal(t.key.summary().n, 0);
});

test('TripTimes: out of sight, an opening and a reconnect are not timed; laid out before it is in sight, an opening is', () => {
    const laid = new TripTimes(true);
    laid.hidden(false);
    assert.equal(laid.output(400, true), true);
    laid.drawn(430);
    assert.deepEqual(laid.open.summary(), { n: 1, p50: 430, p95: 430 });
    // Its first screen came out of sight: it is drawn whenever it is shown.
    const behind = new TripTimes(true);
    behind.hidden(false);
    assert.equal(behind.output(400, false), false);
    behind.drawn(9000);
    assert.equal(behind.open.summary().n, 0);
    // Seen, and then put away before its first screen.
    const away = new TripTimes(true);
    away.hidden();
    away.output(400, true);
    away.drawn(430);
    assert.equal(away.open.summary().n, 0);
    // A reconnect out of sight, and one that was going on when it went out of sight.
    laid.reconnect(1000, false);
    laid.output(1100, false);
    laid.drawn(5000);
    laid.reconnect(6000, true);
    laid.hidden();
    laid.output(6100, false);
    laid.drawn(9000);
    assert.equal(laid.back.summary().n, 0);
});

test('TripTimes: the opening in steps, once, the last offer before the session, nothing out of sight', () => {
    const t = new TripTimes(true);
    assert.equal(t.figures().opening, undefined);
    t.reached('ready', 300.4);
    t.reached('offer', 400);
    // A second attempt before any session: its offer is the one the connection came from.
    t.reached('offer', 520);
    assert.deepEqual(t.figures().opening, { files: 300, signal: 220 });
    t.reached('session', 780);
    t.output(800);
    t.drawn(830);
    assert.deepEqual(t.figures().opening, { files: 300, signal: 220, connect: 260, screen: 50 });
    // A reconnect is no opening, and starting over keeps it.
    t.reached('ready', 2000);
    t.reached('offer', 5000);
    t.reached('session', 5100);
    t.reset();
    assert.deepEqual(t.figures().opening, { files: 300, signal: 220, connect: 260, screen: 50 });
    // A first screen out of sight is no measure of the opening.
    const away = new TripTimes(true);
    away.reached('ready', 100);
    away.reached('offer', 200);
    away.reached('session', 300);
    away.hidden();
    away.output(400, false);
    away.drawn(9000);
    assert.deepEqual(away.figures().opening, { files: 100, signal: 100, connect: 100 });
});

test('TripTimes: a key that got no echo in its time does not cost the next one its figure', () => {
    const t = new TripTimes(false);
    t.drawn(0);
    t.input(1000);
    t.sent(1001);
    const later = 1001 + TRIP.keyGive + 500;
    t.input(later);
    t.sent(later + 1);
    t.output(later + 20);
    t.drawn(later + 30);
    assert.deepEqual(t.key.summary(), { n: 1, p50: 30, p95: 30 });
});

test('TripTimes: opening once if shown from the start; back from shown again and from a reconnect', () => {
    const t = new TripTimes(true);
    assert.equal(t.shown(10), null, 'nothing drawn yet: there is nothing to come back to');
    t.reconnect(20);
    assert.equal(t.output(500), true);
    t.drawn(520);
    assert.deepEqual(t.open.summary(), { n: 1, p50: 520, p95: 520 });
    assert.equal(t.back.summary().n, 0);
    // Shown again, and drawn.
    t.hidden();
    assert.notEqual(t.shown(1000), null);
    t.drawn(1040);
    // Shown again with nothing to draw: the first animation frame after.
    const b = t.shown(2000);
    t.quiet(b, 2016);
    // A reconnect: from its start to the new stream's first output drawn.
    t.reconnect(3000);
    t.drawn(3010);
    t.output(3200);
    t.drawn(3230);
    assert.deepEqual(t.back.summary(), { n: 3, p50: 40, p95: 230 });
    t.use('rows');
    assert.deepEqual([t.back.summary().n, t.open.summary().n], [0, 1], "a renderer's figures are its own");
    t.reset();
    assert.deepEqual(t.figures(), { r: 'rows', key: { n: 0, p50: 0, p95: 0 }, open: { n: 0, p50: 0, p95: 0 }, back: { n: 0, p50: 0, p95: 0 } });
});

test('lookOf: the page\'s own look is what the page drew before looks', () => {
    const l = lookOf(PAGE_LOOK);
    assert.equal(l.fontFamily, LOOK_FONTS);
    assert.equal(l.theme.background, '#000000');
    assert.equal(l.theme.foreground, '#ffffff');
    assert.equal(l.theme.brightWhite, '#eeeeec');
    assert.deepEqual(l.colours, XTERM_COLOURS.map((c) => [...c]));
    assert.equal(l.size, null);
    assert.equal(l.pad, 4);
    assert.equal(l.lineHeight, 1);
});

test('lookOf: a font goes in quotes before the page\'s own, its size, weight and height as numbers', () => {
    const l = lookOf({ ...PAGE_LOOK, font: 'JetBrainsMono Nerd Font', size: 16, weight: 350, lh: 120, shape: 'bar' });
    assert.equal(l.fontFamily, `"JetBrainsMono Nerd Font", ${LOOK_FONTS}`);
    assert.equal(l.size, 16);
    assert.equal(l.fontWeight, 400);
    assert.equal(l.lineHeight, 1.2);
    assert.equal(l.cursorStyle, 'bar');
});

test('lookOf: nothing that could leave a font name or a colour reaches xterm.js or a style property', () => {
    const bad = [
        { font: 'x", monospace; } .xterm { display: none } *{ font-family: "' },
        { font: 'x\\" } body { color: red' },
        { font: 'Menlo;background:url(//evil.test)' },
        { font: 'a)' },
        { font: '' },
        { font: 'a'.repeat(65) },
        { font: 7 },
        { bg: 'red' },
        { bg: '#fff' },
        { fg: '#ffffff; color: red' },
        { cursor: 'var(--x)' },
        { sel: '#ffffff4d0' },
        { ansi: PAGE_LOOK.ansi.slice(1) },
        { ansi: [...PAGE_LOOK.ansi.slice(1), 'red'] },
        { size: 5 }, { size: 29 }, { size: 14.5 },
        { lh: 99 }, { weight: 1000 }, { pad: -1 }, { pad: '4px' },
        { shape: 'blink' },
    ];
    for (const b of bad) assert.equal(lookOf({ ...PAGE_LOOK, ...b }), null, JSON.stringify(b));
    assert.equal(lookOf(null), null);
    assert.equal(lookOf('look'), null);
});

test('lookOf: the Agent view is the app\'s light at 14 px unless the look names another', () => {
    assert.deepEqual(lookOf(PAGE_LOOK).agent, { scheme: 'light', size: 14, mono: false });
    for (const scheme of ['light', 'dark', 'terminal']) {
        assert.deepEqual(lookOf({ ...PAGE_LOOK, agent: { scheme, size: 20, mono: true } }).agent, { scheme, size: 20, mono: true });
    }
});

test('lookOf: an Agent view\'s look is names and numbers, never a colour or CSS', () => {
    const ok = { scheme: 'dark', size: 14, mono: false };
    const bad = [
        null, 'dark', [],
        { ...ok, scheme: 'url(//evil.test/x)' },
        { ...ok, scheme: '#000000' },
        { ...ok, scheme: 'Dark' },
        { ...ok, bg: '#000000' },
        { ...ok, bg: 'url(//evil.test/x)' },
        { ...ok, size: '14px' }, { ...ok, size: 11 }, { ...ok, size: 21 }, { ...ok, size: 14.5 },
        { ...ok, mono: 'yes' },
        { scheme: 'dark', size: 14 },
    ];
    for (const agent of bad) assert.equal(lookOf({ ...PAGE_LOOK, agent }), null, JSON.stringify(agent));
    assert.throws(() => validateFrameMessage({ v: 1, t: 'look', look: { ...PAGE_LOOK, ansi: [...PAGE_LOOK.ansi], agent: { ...ok, scheme: 'url(x)' } } }));
    assert.equal(validateFrameMessage({ v: 1, t: 'look', look: { ...PAGE_LOOK, ansi: [...PAGE_LOOK.ansi], agent: ok } }), 'look');
});

test('the look message: the schema takes a look and refuses a font name that is CSS', () => {
    const look = { ...PAGE_LOOK, ansi: [...PAGE_LOOK.ansi], font: 'Fira Code', size: 15 };
    assert.equal(validateFrameMessage({ v: 1, t: 'look', look }), 'look');
    assert.throws(() => validateFrameMessage({ v: 1, t: 'look', look: { ...look, font: 'x"; } * { color: red' } }));
    assert.throws(() => validateFrameMessage({ v: 1, t: 'look', look: { ...look, bg: 'red' } }));
});

test('localLink: http to the machine itself, by any loopback name, bare or with a scheme', () => {
    assert.deepEqual(localLink('http://localhost:5173/admin'), { href: 'http://localhost:5173/admin', port: 5173, path: '/admin' });
    assert.deepEqual(localLink('http://127.0.0.1:8080/'), { href: 'http://127.0.0.1:8080/', port: 8080 });
    assert.deepEqual(localLink('http://127.4.5.6:3000/x?y=1'), { href: 'http://127.4.5.6:3000/x?y=1', port: 3000, path: '/x?y=1' });
    assert.equal(localLink('http://[::1]:9000/').port, 9000);
    assert.equal(localLink('http://0.0.0.0:8000').port, 8000);
    assert.equal(localLink('http://LOCALHOST:8000').port, 8000);
    assert.equal(localLink('http://localhost/').port, 80);
    assert.deepEqual(localLink('localhost:5173/admin'), { href: 'http://localhost:5173/admin', port: 5173, path: '/admin' });
    assert.equal(localLink('127.0.0.1:4000').port, 4000);
});

test('localLink: anything else is an ordinary link', () => {
    for (const uri of ['https://localhost:8443/', 'http://example.com:5173/', 'http://localhost.example.com:5173/',
        'http://user@localhost:5173/', 'http://10.0.0.1:80/', 'ftp://localhost:21/', 'localhost', 'not a url', 'javascript:alert(1)']) {
        assert.equal(localLink(uri), null, uri);
    }
});

test('localLink: a path that is not an app path is left out, so the app opens at /', () => {
    assert.equal(localLink('http://localhost:5173/__lem/tab/start').path, undefined);
    assert.equal(localLink('http://localhost:5173/__bb/term').path, undefined);
    assert.equal(localLink('http://localhost:5173/a#frag').path, '/a');
});

test('localLink: the fragment goes with the link when it fits app_hash, and is left out when it does not', () => {
    assert.deepEqual(localLink('http://localhost:5173/chat?r=1#msg-42'),
        { href: 'http://localhost:5173/chat?r=1#msg-42', port: 5173, path: '/chat?r=1', hash: '#msg-42' });
    assert.deepEqual(localLink('localhost:5173/#/settings'), { href: 'http://localhost:5173/#/settings', port: 5173, hash: '#/settings' });
    assert.equal(localLink('http://localhost:5173/a#').hash, undefined);
    assert.equal(localLink(`http://localhost:5173/a#${'x'.repeat(512)}`).hash, undefined);
    // The URL parser encodes a space; what it gives back is printable.
    assert.equal(localLink('http://localhost:5173/a#b c').hash, '#b%20c');
    // userinfo, https and other hosts stay refused, fragment or not.
    for (const uri of ['http://user@localhost:5173/#x', 'https://localhost:5173/#x', 'http://evil.example:5173/#x']) {
        assert.equal(localLink(uri), null, uri);
    }
    const m = linkMessage(localLink('http://localhost:5173/chat#msg'), { trusted: true, now: 10, pressedAt: 0 });
    assert.deepEqual(m, { v: 1, t: 'link', port: 5173, path: '/chat', hash: '#msg' });
    assert.equal(validateFrameMessage(m), 'link');
});

test('CarriedPress: repeats of an Enter, Space or ` that did not go down here are dropped, and no other key', () => {
    const c = new CarriedPress();
    const down = (k, repeat = false) => c.down({ key: k, repeat });
    for (const k of ['Enter', ' ', '`']) {
        assert.equal(down(k, true), true);
        c.up({ key: k });
        assert.equal(down(k), false);
        assert.equal(down(k, true), false, 'a key held here stopped repeating');
        c.up({ key: k });
        assert.equal(down(k, true), true);
        down(k);
        c.blur();
        assert.equal(down(k, true), true, 'held since before the keys left and came back');
    }
    assert.equal(down('a', true), false);
    assert.equal(down('ArrowUp', true), false);
    down(' ');
    assert.equal(down('Enter', true), true);
});

test('viewKey: a trusted Ctrl+` going down, by its character, and nothing near it', () => {
    const e = { type: 'keydown', isTrusted: true, isComposing: false, key: '`', code: 'Backquote', ctrlKey: true, shiftKey: false, altKey: false, metaKey: false };
    assert.equal(viewKey(e), true);
    assert.equal(viewKey({ ...e, code: 'IntlBackslash' }), true, 'the character elsewhere on the keyboard');
    for (const not of [{ isTrusted: false }, { isTrusted: undefined }, { type: 'keyup' }, { isComposing: true }, { ctrlKey: false },
        { shiftKey: true }, { altKey: true }, { metaKey: true }, { key: '~' }, { key: '^' }, { key: 'Dead' }, { key: ' ' }]) {
        assert.equal(viewKey({ ...e, ...not }), false, JSON.stringify(not));
    }
});

test('viewKeyStep: the program\'s with no Agent view, dropped while held or under what lies over both views', () => {
    const e = { type: 'keydown', isTrusted: true, isComposing: false, key: '`', code: 'Backquote', ctrlKey: true, shiftKey: false, altKey: false, metaKey: false, repeat: false };
    const step = (over = {}, layout = 'terminal', covered = false) => viewKeyStep({ ...e, ...over }, layout, () => covered);
    for (const layout of ['agent', 'terminal', 'both', 'asking']) assert.equal(step({}, layout), 'flip', layout);
    assert.equal(step({}, null), 'pass');
    assert.equal(step({ repeat: true }, null), 'pass');
    assert.equal(step({ repeat: true }), 'take');
    assert.equal(step({}, 'agent', true), 'take');
    assert.equal(step({ ctrlKey: false }, 'agent', true), 'pass', 'a plain ` under a panel is typing');
    assert.equal(step({ isTrusted: false }), 'pass');
});

test('linkMessage: only for a trusted event right after a trusted press', () => {
    const local = localLink('http://localhost:5173/admin');
    const now = 10_000;
    const m = linkMessage(local, { trusted: true, now, pressedAt: now - 50 });
    assert.deepEqual(m, { v: 1, t: 'link', port: 5173, path: '/admin' });
    assert.equal(validateFrameMessage(m), 'link');
    assert.equal(validateFrameMessage(linkMessage(localLink('localhost:3000'), { trusted: true, now, pressedAt: now })), 'link');
    // Not caused by a press: no message.
    assert.equal(linkMessage(local, { trusted: false, now, pressedAt: now - 50 }), null);
    assert.equal(linkMessage(local, { trusted: undefined, now, pressedAt: now - 50 }), null);
    assert.equal(linkMessage(local, { trusted: true, now, pressedAt: -Infinity }), null);
    assert.equal(linkMessage(local, { trusted: true, now, pressedAt: now - LINK_PRESS_MS }), null);
    assert.equal(linkMessage(null, { trusted: true, now, pressedAt: now }), null);
});

test('linkKey: only a trusted, unrepeated, bare Enter going down', () => {
    const e = { type: 'keydown', isTrusted: true, key: 'Enter', repeat: false, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false };
    assert.equal(linkKey(e), true);
    for (const not of [{ isTrusted: false }, { isTrusted: undefined }, { repeat: true }, { type: 'keyup' }, { type: 'click' }, { key: ' ' },
        { key: 'a' }, { ctrlKey: true }, { altKey: true }, { metaKey: true }, { shiftKey: true }]) {
        assert.equal(linkKey({ ...e, ...not }), false, JSON.stringify(not));
    }
    assert.equal(linkKey(null), false);
});

test('the link message carries a port and an app path, nothing else', () => {
    assert.throws(() => validateFrameMessage({ v: 1, t: 'link', port: 5173, host: 'evil.example' }));
    assert.throws(() => validateFrameMessage({ v: 1, t: 'link', port: 0 }));
    assert.throws(() => validateFrameMessage({ v: 1, t: 'link', port: 5173, path: '//evil.example/' }));
});

test('bareLocalLinks: localhost:PORT as dev servers print it, not inside a longer name or URL', () => {
    assert.deepEqual(bareLocalLinks('  ➜  Local:   localhost:5173/admin'), [{ start: 14, end: 34, uri: 'localhost:5173/admin' }]);
    assert.deepEqual(bareLocalLinks('serving on 127.0.0.1:8000.').map((l) => l.uri), ['127.0.0.1:8000']);
    assert.deepEqual(bareLocalLinks('(localhost:3000)').map((l) => l.uri), ['localhost:3000']);
    for (const t of ['http://localhost:5173/', 'api.localhost:5173', 'user@localhost:22', 'localhost:', 'localhost:51734444', 'localhostx:80']) {
        assert.deepEqual(bareLocalLinks(t), [], t);
    }
});

test('EarlyHooks: what comes before the terminal binds reaches it in order, offer and prepare at their own time', () => {
    const e = new EarlyHooks();
    e.hooks.onInit({ look: 1 });
    e.hooks.onPrepare(10);
    e.hooks.onOffer(20);
    e.hooks.onFocus();
    e.hooks.onWheel({ dy: 1 });
    e.hooks.onSession('s1');
    assert.equal(e.hooks.onTimings(false), null);
    e.hooks.onStreamFrame({ streamId: 1 });
    e.hooks.onStreamReset(1, 'x', 0);
    const got = [];
    const real = {};
    for (const n of ['onInit', 'onLook', 'onCopy', 'onFocus', 'onWheel', 'onPrepare', 'onOffer', 'onSession', 'onSessionEnd', 'onStreamFrame', 'onStreamReset']) {
        real[n] = (...a) => got.push([n, ...a]);
    }
    real.onTimings = () => 'figures';
    e.bind(real, () => true);
    // The wheel before a screen went; the held focus comes last, once.
    assert.deepEqual(got, [['onInit', { look: 1 }], ['onPrepare', 10], ['onOffer', 20], ['onSession', 's1'], ['onFocus']]);
    got.length = 0;
    e.hooks.onSession('s2');
    e.hooks.onStreamFrame({ streamId: 2 });
    e.hooks.onWheel({ dy: 2 });
    assert.equal(e.hooks.onTimings(true), 'figures');
    assert.deepEqual(got, [['onSession', 's2'], ['onStreamFrame', { streamId: 2 }], ['onWheel', { dy: 2 }]]);
    // A second bind changes nothing.
    e.bind({}, () => true);
    e.hooks.onFocus();
    assert.deepEqual(got.at(-1), ['onFocus']);
});

test('EarlyHooks: that the pane has the bar is told before the terminal is built, and reaches it, the latest only', () => {
    const e = new EarlyHooks();
    e.hooks.onInit({});
    e.hooks.onAgentBar(false);
    e.hooks.onAgentBar(true);
    const got = [];
    e.bind({ onAgentBar: (on) => got.push(on) }, () => true);
    assert.deepEqual(got, [true]);
    e.hooks.onAgentBar(false);
    assert.deepEqual(got, [true, false]);
});

test('EarlyHooks: a session that ended before the bind is not given to the terminal', () => {
    const e = new EarlyHooks();
    e.hooks.onInit({});
    e.hooks.onSession('s1');
    e.hooks.onSessionEnd();
    const got = [];
    e.bind({ onInit: () => got.push('init'), onSession: () => got.push('session'), onSessionEnd: () => got.push('end') }, () => true);
    assert.deepEqual(got, ['init']);
});

test('EarlyHooks: a held focus is given only if the window kept the focus: never after a blur, never without it', () => {
    const run = (blur, has) => {
        const e = new EarlyHooks();
        e.hooks.onFocus();
        e.hooks.onFocus();
        if (blur) e.blurred();
        let n = 0;
        e.bind({ onFocus: () => n++ }, () => has);
        return n;
    };
    assert.equal(run(false, true), 1, 'one focus, however many were held');
    assert.equal(run(true, true), 0, 'the person moved on');
    assert.equal(run(false, false), 0, 'the window no longer has the focus');
    // A focus after a blur is the person's again.
    const e = new EarlyHooks();
    e.hooks.onFocus();
    e.blurred();
    e.hooks.onFocus();
    let n = 0;
    e.bind({ onFocus: () => n++ }, () => true);
    assert.equal(n, 1);
});

test('EarlyHooks: of each kind only the latest is held, where it last came, however many reconnects before the bind', () => {
    const e = new EarlyHooks();
    e.hooks.onInit({ i: 1 });
    for (let i = 0; i < 200; i++) {
        e.hooks.onPrepare(i);
        e.hooks.onOffer(i + 0.5);
        e.hooks.onSession(`s${i}`);
        e.hooks.onLook({ i });
        if (i < 199) e.hooks.onSessionEnd();
    }
    assert.ok(e.held.size <= 7, `held ${e.held.size}`);
    const got = [];
    const real = {};
    for (const n of ['onInit', 'onLook', 'onPrepare', 'onOffer', 'onSession']) real[n] = (...a) => got.push([n, ...a]);
    e.bind(real, () => true);
    assert.deepEqual(got, [['onInit', { i: 1 }], ['onLook', { i: 199 }], ['onPrepare', 199], ['onOffer', 199.5], ['onSession', 's199']]);
});

test('EarlyHooks: a copy setting that came before the session is applied before it, with its latest value', () => {
    const e = new EarlyHooks();
    e.hooks.onInit({});
    e.hooks.onCopy({ allow: false, off: true });
    e.hooks.onLook({ a: 1 });
    e.hooks.onSession('s1');
    e.hooks.onCopy({ allow: true, off: true });
    e.hooks.onLook({ a: 2 });
    const got = [];
    e.bind({ onInit: () => got.push('init'), onCopy: (m) => got.push(['copy', m]), onLook: (l) => got.push(['look', l]), onSession: (x) => got.push(['session', x]) }, () => true);
    assert.deepEqual(got, ['init', ['copy', { allow: true, off: true }], ['look', { a: 2 }], ['session', 's1']]);
});

test('the Files panel takes the theme\'s colours, and every word in it can be read', () => {
    const themes = [
        ['dark', '#000000', '#ffffff', '#3465a4'], ['light', '#fbfbfa', '#1d1f21', '#1f5fbf'],
        ['light', '#fdf6e3', '#657b83', '#268bd2'], ['dark', '#002b36', '#839496', '#268bd2'],
        ['dark', '#2e3440', '#d8dee9', '#81a1c1'], ['light', '#eff1f5', '#4c4f69', '#1e66f5'],
        ['dark', '#282828', '#ebdbb2', '#458588'], ['light', '#777777', '#888888', '#777777'],
    ];
    for (const [scheme, background, foreground, blue] of themes) {
        const c = panelColours({ background, foreground, blue });
        assert.equal(c.bg, background);
        assert.equal(c.scheme, scheme, background);
        for (const word of [c.text, c.muted, c.accent]) {
            for (const ground of [c.bg, c.bar, c.hover]) {
                assert.ok(contrastOf(word, ground) >= 4.5, `${word} on ${ground}: ${contrastOf(word, ground)}`);
            }
        }
    }
    // A colour that can be read is the theme's own.
    assert.equal(panelColours({ background: '#000000', foreground: '#ffffff', blue: '#8ab4f8' }).accent, '#8ab4f8');
});
