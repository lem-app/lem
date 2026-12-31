// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The space between a terminal's grid and the edge of its pane, the padding and what is left of a
// cell, in the colours of the cells beside it: Ghostty's window-padding-color = extend.

const css = (rgb) => `#${rgb.toString(16).padStart(6, '0')}`;
const layer = (to, stops, place) => `linear-gradient(to ${to}, ${stops}) ${place} no-repeat`;

// stops is a gradient of flat bands, cells joined where their colour is the same.
function stops(colours, at) {
    const out = [];
    for (let i = 0; i < colours.length; i++) {
        let n = i;
        while (n + 1 < colours.length && colours[n + 1] === colours[i]) n++;
        out.push(`${css(colours[i])} ${at(i)}px ${at(n + 1)}px`);
        i = n;
    }
    return out.join(', ');
}

/**
 * The CSS background of a box that reaches pad past the grid at its top left, and the pane's edge on
 * the other sides; 'none' where every edge is in the page's own colour.
 *
 * cols, rows, width, height: the grid. colour(x, y): a cell's background, 0xrrggbb as the others.
 * base: that of a cell with none of its own. alternate: a full-screen program has the screen.
 * page: what is behind the box.
 *
 * On the primary screen the top and bottom rows reach out only when painted whole: a prompt with a
 * colour of its own is one row high.
 */
export function edgesOf({ cols, rows, width, height, pad, colour, base, alternate, page }) {
    const row = (y) => Array.from({ length: cols }, (_, x) => colour(x, y));
    const beyond = (cells) => (alternate || !cells.includes(base) ? cells : cells.fill(base));
    const top = beyond(row(0)), bottom = beyond(row(rows - 1));
    const side = (x) => [top[x], ...Array.from({ length: rows }, (_, y) => colour(x, y)), bottom[x]];
    const left = side(0), right = side(cols - 1);
    if ([top, bottom, left, right].every((cells) => cells.every((c) => c === page))) return 'none';
    const across = (i) => i * width / cols;
    const down = (i) => (i === 0 ? 0 : pad + (i - 1) * height / rows);
    return [
        layer('right', stops(top, across), `${pad}px 0 / ${width}px ${pad}px`),
        layer('right', stops(bottom, across), `${pad}px ${pad + height}px / ${width}px 100%`),
        layer('bottom', stops(left, down), `0 0 / ${pad}px 100%`),
        layer('bottom', stops(right, down), `${pad + width}px 0 / 100% 100%`),
    ].join(', ');
}

/** The edges of xterm.js's screen. Its dimensions and its colours, with those a program set, are not public. */
export function xtermEdges(term) {
    const { canvas } = term._core._renderService.dimensions.css;
    const { background, foreground, ansi } = term._core._themeService.colors;
    const rgb = (c) => c.rgba >>> 8;
    const base = rgb(background);
    const b = term.buffer.active;
    const lines = Array.from({ length: term.rows }, (_, y) => b.getLine(b.viewportY + y));
    const reused = b.getNullCell();
    return {
        cols: term.cols, rows: term.rows, width: canvas.width, height: canvas.height, base, alternate: b.type === 'alternate',
        colour(x, y) {
            const cell = lines[y]?.getCell(x, reused);
            if (cell === undefined) return base;
            if (cell.isInverse()) return cell.isFgRGB() ? cell.getFgColor() : rgb(cell.isFgPalette() ? ansi[cell.getFgColor()] : foreground);
            if (cell.isBgRGB()) return cell.getBgColor();
            return cell.isBgPalette() ? rgb(ansi[cell.getBgColor()]) : base;
        },
    };
}
