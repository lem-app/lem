// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { edgesOf } from '../edges.js';

const PAGE = '#fdf6e3', BAR = '#3465a4', DARK = '#0a0a0a';
const rgb = (css) => parseInt(css.slice(1), 16);

// A grid of 10 by 20 px cells, a letter each.
const drawn = (rows, { base = PAGE, alternate = false } = {}) => edgesOf({
    cols: rows[0].length, rows: rows.length, width: 10 * rows[0].length, height: 20 * rows.length, pad: 4,
    colour: (x, y) => rgb({ '.': base, b: BAR, d: DARK }[rows[y][x]]), base: rgb(base), alternate, page: rgb(PAGE),
});

test('a grid in the page\'s own colour draws nothing, wherever a colour is inside it', () => {
    assert.equal(drawn(['...', '.b.', '...']), 'none');
});

test('each edge goes on in the colours of its own cells', () => {
    assert.deepEqual(drawn(['ddd', 'd.b', 'ddb'], { alternate: true }).split(/, (?=linear)/), [
        `linear-gradient(to right, ${DARK} 0px 30px) 4px 0 / 30px 4px no-repeat`,
        `linear-gradient(to right, ${DARK} 0px 20px, ${BAR} 20px 30px) 4px 64px / 30px 100% no-repeat`,
        `linear-gradient(to bottom, ${DARK} 0px 84px) 0 0 / 4px 100% no-repeat`,
        `linear-gradient(to bottom, ${DARK} 0px 24px, ${BAR} 24px 84px) 34px 0 / 100% 100% no-repeat`,
    ]);
});

test('on the primary screen a row painted in part does not reach up or down', () => {
    const [, bottom, left] = drawn(['...', 'b..']).split(/, (?=linear)/);
    assert.match(bottom, new RegExp(`right, ${PAGE} 0px 30px\\)`));
    assert.match(left, new RegExp(`bottom, ${PAGE} 0px 24px, ${BAR} 24px 44px, ${PAGE} 44px 64px\\)`));
    assert.match(drawn(['...', 'bbb']).split(/, (?=linear)/)[1], new RegExp(`right, ${BAR} 0px 30px\\)`));
});

test('a default background the program set is not the page\'s, and is drawn', () => {
    assert.match(drawn(['..', '..'], { base: DARK }), new RegExp(DARK));
});
