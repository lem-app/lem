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
