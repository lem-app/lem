// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What a composition that something else cuts short leaves to type or to say. The browsers' own
// compositions are in web/tests-runtime (composition.spec.ts).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mountCompositions } from '../composition.js';

globalThis.CompositionEvent ??= class extends Event {};

function mounted({ ready = true } = {}) {
    // Node has no tree of elements: the field is its own ancestor.
    const field = Object.assign(new EventTarget(), { value: '' });
    const log = [];
    const term = {
        textarea: field,
        modes: { bracketedPasteMode: false },
        input: (d) => log.push(d),
        paste: (d) => log.push(d),
    };
    const c = mountCompositions({ term, el: field, ready: () => ready, type: ({ text }) => log.push(`words:${text}`), lost: () => log.push('lost') });
    const fire = (type, init = {}) => field.dispatchEvent(Object.assign(new Event(type), init));
    const composes = (text) => {
        fire('compositionstart');
        field.value += text;
    };
    return { c, term, field, log, fire, composes };
}

const turn = () => new Promise((r) => { setTimeout(r, 0); });

test('Shift, Ctrl, Alt, Caps Lock and a key the input method took leave a composition open', () => {
    const { log, field, fire, composes } = mounted();
    composes('ni');
    for (const keyCode of [16, 17, 18, 20, 229]) fire('keydown', { keyCode });
    assert.deepEqual([log, field.value], [[], 'ni']);
    fire('keydown', { keyCode: 13 });
    assert.deepEqual([log, field.value], [['words:ni'], '']);
});

test('with nothing composed, a key leaves the field to the keyboard that reads it', () => {
    const { log, field, fire } = mounted();
    field.value = 'typed';
    fire('keydown', { keyCode: 13 });
    assert.deepEqual([log, field.value], [[], 'typed']);
});

test('a composition that shows nothing yet has nothing to type, and nothing was lost', () => {
    for (const ready of [true, false]) {
        const { c, log, fire, composes } = mounted({ ready });
        composes('');
        fire('blur');
        composes('');
        assert.equal(c.drop(), false);
        assert.deepEqual(log, []);
    }
});

test('a session that ends takes the words of the composition with it, once, and no text typed before', async () => {
    const { c, log, field, composes } = mounted();
    field.value = 'typed';
    assert.equal(c.drop(), false);
    assert.equal(field.value, 'typed');
    composes('secret');
    assert.equal(c.drop(), true);
    assert.equal(c.drop(), false);
    await turn();
    assert.deepEqual([log, field.value], [[], '']);
});

test('what xterm.js puts in by itself cuts nothing', () => {
    const { term, log, composes } = mounted();
    composes('ni');
    term.input('\x1b[I', false);
    assert.deepEqual(log, ['\x1b[I']);
    term.input('/');
    assert.deepEqual(log, ['\x1b[I', 'words:ni', '/']);
});
