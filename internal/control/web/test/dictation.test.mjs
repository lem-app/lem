// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DICTATION, Held, beyond, isIos, outgoing } from '../dictation.js';

/** A field edited as iOS edits it, and what the terminal is sent. */
function field() {
    const h = new Held();
    const f = {
        h, value: '', sent: '', now: 0,
        put(start, end, text, type = text === '' ? 'deleteContentBackward' : 'insertText') {
            f.now += 10;
            h.before(f.value, start, end);
            f.value = f.value.slice(0, start) + text + f.value.slice(end);
            return h.edit(type, f.value, f.now);
        },
        says: (text) => f.put(f.value.length, f.value.length, text),
        rewrites(old, text) {
            assert.ok(f.value.endsWith(old));
            return f.put(f.value.length - old.length, f.value.length, text);
        },
        flush() { f.sent += h.take(f.value.length); },
        enter() {
            f.flush();
            h.entered(f.value.length);
            f.sent += '\r';
        },
    };
    return f;
}

test('iOS is an iPhone, or a Mac with a touch screen', () => {
    assert.equal(isIos({ platform: 'iPhone', maxTouchPoints: 5 }), true);
    assert.equal(isIos({ platform: 'MacIntel', maxTouchPoints: 5 }), true);
    assert.equal(isIos({ platform: 'MacIntel', maxTouchPoints: 0 }), false);
    assert.equal(isIos({ platform: 'Linux armv8l', maxTouchPoints: 5 }), false);
    assert.equal(isIos({ platform: 'Win32', maxTouchPoints: 10 }), false);
});

test('what a later version says beyond the words typed', () => {
    assert.equal(beyond('git', 'git status'), ' status');
    assert.equal(beyond('Te', 'Test'), 'st');
    assert.equal(beyond('git status', 'Git status. Then'), '. Then');
    assert.equal(beyond('the quick fax', 'The quick fox jumps'), ' jumps');
    assert.equal(beyond('the quick fox', 'the quick'), '');
    assert.equal(beyond('the quick fox', ''), '');
    assert.equal(beyond('', 'all'), 'all');
    assert.equal(beyond(', ', 'all'), 'all');
});

test('held words are the field\'s, however they were rewritten', () => {
    const f = field();
    f.says('Get');
    assert.equal(f.h.rewritten, false);
    f.rewrites('Get', 'Get stat');
    assert.equal(f.h.rewritten, true);
    f.rewrites('Get stat', 'git status');
    f.says(' --short');
    f.rewrites('status --short', 'log');
    assert.equal(f.h.all, 'git log');
    f.flush();
    assert.equal(f.sent, 'git log');
    assert.equal(f.h.holding, false);
    f.says(' -1');
    assert.equal(f.h.rewritten, false);
    f.flush();
    assert.equal(f.sent, 'git log -1');
});

test('words typed and then rewritten: only what was added is new', () => {
    const f = field();
    f.says('the quick');
    f.flush();
    f.rewrites('the quick', 'The quick brown');
    assert.equal(f.h.all, ' brown');
    f.rewrites('The quick brown', 'The quick brown fox.');
    assert.equal(f.h.all, ' brown fox.');
    f.flush();
    f.rewrites('The quick brown fox.', 'The quick brown fox.');
    assert.equal(f.h.all, '');
    f.flush();
    assert.equal(f.sent, 'the quick brown fox.');
});

test('the rewrite in two edits, the words out and the next ones in; later, new words are new', () => {
    const f = field();
    f.says('Te');
    f.flush();
    assert.equal(f.rewrites('Te', ''), false);
    f.says('Test 1');
    assert.equal(f.h.all, 'st 1');
    f.flush();
    f.rewrites('Test 1', '');
    f.now += DICTATION.rewrite;
    f.says('Test');
    assert.equal(f.h.all, 'Test');
});

test('held and typed words taken out together come back without the typed ones', () => {
    const f = field();
    f.says('the');
    f.flush();
    f.says(' quick');
    f.rewrites('the quick', '');
    assert.equal(f.h.all, '');
    f.says('The quick fox');
    assert.equal(f.h.all, ' quick fox');
});

test('typed words rewritten in place, then added to', () => {
    const f = field();
    f.says('git status');
    f.flush();
    f.rewrites('git status', 'Get status');
    assert.equal(f.h.all, '');
    f.says(' now');
    assert.equal(f.h.all, ' now');
});

test('after an Enter a late full stop goes nowhere, and late words do', () => {
    const f = field();
    f.says('git status');
    f.enter();
    f.rewrites('git status', 'Git status.');
    assert.equal(f.h.all, '');
    f.flush();
    f.rewrites('Git status.', 'Git status. Then ls');
    assert.equal(f.h.all, 'Then ls');
    f.flush();
    f.says('.');
    assert.equal(f.h.all, '.');
});

test('a field another emptied, and what keys put in it', () => {
    const f = field();
    f.says('one');
    f.enter();
    f.value = '';
    f.says('two');
    assert.equal(f.h.all, 'two');
    f.flush();
    f.value += 'A B';
    f.says('three');
    assert.equal(f.h.all, 'three');
});

test('words with no way out wait for the next flush, before what came after them', () => {
    const f = field();
    f.says('kept');
    f.h.left();
    f.value = '';
    assert.equal(f.h.holding, true);
    f.says(' more');
    assert.equal(f.h.all, 'kept more');
    f.flush();
    assert.equal(f.sent, 'kept more');
    f.rewrites(' more', ' more.');
    assert.equal(f.h.all, '.');
});

test('words put in at a caret moved back come after all the others', () => {
    const f = field();
    f.says('hello world');
    f.flush();
    f.put(6, 6, 'big ');
    assert.equal(f.h.all, 'big ');
    f.says(' too');
    assert.equal(f.h.all, 'big  too');
    f.flush();
    assert.equal(f.sent, 'hello worldbig  too');
});

test('a correction that comes as a replacement counts like any other', () => {
    const f = field();
    f.says('helo');
    f.flush();
    f.put(0, 4, 'hello there', 'insertReplacementText');
    assert.equal(f.h.all, ' there');
});

test('an edit announced once and made in parts is held whole', () => {
    const { h } = field();
    h.before('', 0);
    assert.equal(h.edit('insertText', 'first', 0), true);
    assert.equal(h.edit('insertLineBreak', 'first\n', 0), true);
    assert.equal(h.edit('insertText', 'first\nsecond', 0), true);
    assert.equal(h.all, 'first\nsecond');
    assert.equal(h.rewritten, false);
});

test('a deletion with nothing held is not dictation\'s', () => {
    const f = field();
    f.value = 'AB';
    assert.equal(f.rewrites('B', ''), false);
    assert.equal(f.h.holding, false);
});

test('a composition is dictation\'s only over held words or ones just taken out', () => {
    const f = field();
    assert.equal(f.h.composes(f.value, f.now), false);
    f.says('Te');
    assert.equal(f.h.composes(f.value, f.now), true);
    f.flush();
    assert.equal(f.h.composes(f.value, f.now), false);
    f.rewrites('Te', '');
    assert.equal(f.h.composes(f.value, f.now + DICTATION.rewrite + 1), false);
    assert.equal(f.h.composes(f.value, f.now), true);
});

test('no control goes out, and a new line only inside a paste', () => {
    assert.deepEqual(outgoing('a\x1b[31mb\x7f\x03', true), { text: 'a[31mb', paste: false });
    assert.deepEqual(outgoing('a\r\nb', true), { text: 'a\nb', paste: true });
    assert.deepEqual(outgoing('a\tb', true), { text: 'a b', paste: false });
    assert.deepEqual(outgoing('bonjour\u00a0! \u00ab\u202fls\u202f\u00bb', true), { text: 'bonjour ! \u00ab ls \u00bb', paste: false });
    assert.deepEqual(outgoing('a \n\n b', false), { text: 'a b', paste: false });
});
