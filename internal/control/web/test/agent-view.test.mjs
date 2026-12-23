// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AgentView, KEPT, readKept, writeKept } from '../agent-view.js';

// The view the key goes to, and who then has the keys, of a view in `layout`.
function flipped(layout, { keys = false, inBox = false } = {}) {
    const did = [];
    globalThis.document = { activeElement: 'here' };
    AgentView.prototype.flip.call({
        layout,
        keys,
        choose: (l) => did.push(l),
        host: { focusTerminal: () => did.push('keys to the terminal') },
        boxEl: { contains: () => inBox },
        box: { focus: () => did.push('keys to the box') },
    });
    delete globalThis.document;
    return did;
}

test('flip: to the view the user is not in, which gets the keys', () => {
    assert.deepEqual(flipped('terminal'), ['agent', 'keys to the box']);
    assert.deepEqual(flipped('terminal', { inBox: true }), ['agent'], 'a field of the box that has them keeps them');
    assert.deepEqual(flipped('agent', { keys: true }), ['terminal', 'keys to the terminal']);
    // Both on the screen: `keys` is whether the conversation has them.
    assert.deepEqual(flipped('both', { keys: true }), ['terminal', 'keys to the terminal']);
    assert.deepEqual(flipped('both'), ['agent', 'keys to the box']);
    // The terminal is shown for its question, and answered there.
    assert.deepEqual(flipped('asking'), ['terminal', 'keys to the terminal']);
});

test('dropped: nothing of an old call stays, in its turn or in the open run it was in', () => {
    const turn = { edits: new Map(), cut: false, end: null };
    const main = { units: [], holder: null };
    const unit = { kind: 'run', ids: ['a', 'b'], lane: main, open: new Set(['a', 'b']), form: { rows: new Map([['a', {}], ['b', {}]]) } };
    main.units.push(unit);
    for (const id of unit.ids) turn.edits.set(id, null);
    const view = {
        main, a: 0, b: 1, seen: 1, lanes: new Map(), dirty: new Set(), at: new Map([['a', unit], ['b', unit]]), turnOf: new Map([['a', turn], ['b', turn]]),
        mine: new Set(), attached: new Map(), began: new Map([['a', {}]]), touch: AgentView.prototype.touch, panel: { soon() {} },
    };
    AgentView.prototype.dropped.call(view, ['a']);
    for (const kept of [unit.ids, unit.open, unit.form.rows.keys(), turn.edits.keys(), view.turnOf.keys(), view.at.keys()]) assert.deepEqual([...kept], ['b']);
    assert.equal(view.began.size, 0);
    assert.equal(turn.cut, true);
});

// What a browser's storage does, for as many characters as it has room for.
function storage(room = Infinity) {
    const own = (value) => ({ value, enumerable: false });
    return Object.defineProperties({}, {
        getItem: own(function (k) { return this[k] ?? null; }),
        removeItem: own(function (k) { delete this[k]; }),
        setItem: own(function (k, v) {
            if (v.length > room) throw new Error('QuotaExceededError');
            this[k] = v;
        }),
    });
}
const keyOf = (n) => `lem.term.agent.kept.v1 trm ${n}`;

test('kept: the last few conversations, each no longer than a message can be, and nothing for an empty one', (t) => {
    t.mock.timers.enable({ apis: ['Date'] });
    t.after(() => { delete globalThis.sessionStorage; });
    globalThis.sessionStorage = storage();
    sessionStorage.setItem('other', 'x');
    for (let n = 0; n < KEPT.talks + 3; n++) {
        t.mock.timers.tick(1);
        writeKept(keyOf(n), { draft: `draft ${n}`, seen: '' });
    }
    const held = () => Object.keys(sessionStorage).filter((k) => k !== 'other');
    assert.equal(held().length, KEPT.talks);
    assert.equal(sessionStorage.getItem('other'), 'x');
    assert.equal(readKept(keyOf(2)).draft, '');
    assert.equal(readKept(keyOf(3)).draft, 'draft 3');
    writeKept(keyOf(3), { draft: '', seen: '' });
    assert.equal(sessionStorage.getItem(keyOf(3)), null);
    writeKept(keyOf(4), { draft: 'x'.repeat(KEPT.draft), seen: 'a' });
    assert.equal(readKept(keyOf(4)).draft.length, KEPT.draft);
    writeKept(keyOf(4), { draft: 'x'.repeat(KEPT.draft + 1), seen: 'a' });
    assert.deepEqual([readKept(keyOf(4)).draft, readKept(keyOf(4)).seen], ['', 'a']);
});

test('kept: with no room for a draft, an older one does not stay in its place', (t) => {
    t.after(() => { delete globalThis.sessionStorage; });
    globalThis.sessionStorage = storage(100);
    writeKept(keyOf(1), { draft: 'short', seen: '' });
    assert.throws(() => writeKept(keyOf(1), { draft: 'x'.repeat(100), seen: '' }));
    assert.equal(readKept(keyOf(1)).draft, '');
});

test('kept: one more conversation takes the place of one with no draft, and of one that cannot be read', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1 });
    t.after(() => { delete globalThis.sessionStorage; });
    globalThis.sessionStorage = storage();
    writeKept(keyOf('draft'), { draft: 'the oldest', seen: 'a' });
    for (let n = 0; n < KEPT.talks + 3; n++) {
        t.mock.timers.tick(1);
        writeKept(keyOf(n), { draft: '', seen: 'a' });
    }
    assert.equal(readKept(keyOf('draft')).draft, 'the oldest');
    assert.equal(Object.keys(sessionStorage).length, KEPT.talks);
    for (const n of ['x', 'y']) sessionStorage.setItem(keyOf(n), '{oops');
    writeKept(keyOf('new'), { draft: 'kept?', seen: '' });
    assert.equal(readKept(keyOf('new')).draft, 'kept?');
    assert.deepEqual([keyOf('x'), keyOf('y')].map((k) => sessionStorage.getItem(k)), [null, null]);
    sessionStorage.removeItem(keyOf('draft'));
    sessionStorage.removeItem(keyOf(KEPT.talks + 2));
    sessionStorage.setItem(keyOf('x'), '{oops');
    writeKept(keyOf('newer'), { draft: 'and more', seen: '' });
    assert.equal(sessionStorage.getItem(keyOf('x')), null, 'with room for it too');
});

