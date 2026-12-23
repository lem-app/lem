// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AgentView } from '../agent-view.js';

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
