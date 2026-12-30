// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { edgesOf, xtermEdges } from '../edges.js';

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

// What xterm.js holds of a screen: a cell's background and foreground, each 'default', { palette } or { rgb }.
function xterm(rows) {
    const cell = ({ bg = 'default', fg = 'default', inverse = false }) => ({
        isInverse: () => (inverse ? 1 : 0),
        isFgRGB: () => fg.rgb !== undefined, isFgPalette: () => fg.palette !== undefined, getFgColor: () => fg.rgb ?? fg.palette ?? -1,
        isBgRGB: () => bg.rgb !== undefined, isBgPalette: () => bg.palette !== undefined, getBgColor: () => bg.rgb ?? bg.palette ?? -1,
    });
    const colour = (rgb) => ({ rgba: rgb * 256 + 255 });
    return {
        cols: rows[0].length, rows: rows.length,
        buffer: { active: { type: 'normal', viewportY: 7, getNullCell: () => ({}), getLine: (y) => ({ getCell: (x) => cell(rows[y - 7][x]) }) } },
        _core: {
            _renderService: { dimensions: { css: { canvas: { width: 10, height: 20 } } } },
            _themeService: { colors: { background: colour(0xfdf6e3), foreground: colour(0x657b83), ansi: Array.from({ length: 256 }, (_, i) => colour(0xa00000 + i)) } },
        },
    };
}

test('a cell of xterm.js has the background it is drawn with', () => {
    const { colour } = xtermEdges(xterm([[
        {}, { bg: { rgb: 0x0a0b0c } }, { bg: { palette: 4 } },
        { inverse: true }, { inverse: true, fg: { palette: 2 } }, { inverse: true, fg: { rgb: 0x123456 }, bg: { rgb: 0x0a0b0c } },
    ]]));
    assert.deepEqual([0, 1, 2, 3, 4, 5].map((x) => colour(x, 0)), [0xfdf6e3, 0x0a0b0c, 0xa00004, 0x657b83, 0xa00002, 0x123456]);
});
