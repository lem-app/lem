// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A terminal made as the frame makes its one, for the tests that hold the engine's terminal to
// xterm.js: the files the frame's page loads, the options that decide how output is parsed and
// kept, and the frame's two readers of what a program asks for.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { UNICODE, optionalAddon, programCopy, programStatus, tmuxWidths } from '../control/web/term.js';

// The files the frame's page loads, and the same builds: with no element to
// open in, xterm.js parses and keeps its buffers and draws nothing.
const require = createRequire(import.meta.url);
const vendor = new URL('../control/web/vendor/', import.meta.url).pathname;
const { Terminal } = require(`${vendor}xterm-6.0.0/lib/xterm.js`);
// The addon unpacks its width table as it loads. Where there is a Buffer it decodes the table
// into one, which Node cuts from a slab shared with other small buffers, and then reads the
// table's sizes from the start of that slab: memory that is not the table's, and differs from run
// to run. A page has no Buffer and the addon decodes into an array of its own, so the addon is
// loaded here as a page loads it.
function asPage(load) {
    const buffer = globalThis.Buffer;
    globalThis.Buffer = undefined;
    try {
        return load();
    } finally {
        globalThis.Buffer = buffer;
    }
}
const { UnicodeGraphemesAddon } = asPage(() => require(`${vendor}addon-unicode-graphemes-0.4.0/lib/addon-unicode-graphemes.js`));

// What of term.js's `new Terminal({...})` and the lines after it decides how
// output is parsed and kept. term.js builds its terminal inside main(), so
// these are a copy; the checks hold the copy to the source.
export const SCROLLBACK = 5000;
const frameSource = readFileSync(new URL('../control/web/term.js', import.meta.url), 'utf8');
for (const line of [
    `scrollback: ${SCROLLBACK},`,
    'convertEol: false,',
    'allowProposedApi: true,',
    'term.unicode.register(tmuxWidths(base));',
    // The frame lets its own 2026 through around a resync; a program's never.
    "term.parser.registerCsiHandler({ prefix: '?', final: 'h' }, (params) => !resyncing && params.length > 0 && params.every((p) => p === 2026));",
    'term.parser.registerOscHandler(52, (data) => {',
    'term.parser.registerOscHandler(7501, (data) => {',
]) {
    assert.ok(frameSource.includes(line), `term.js no longer has: ${line}`);
}

export function frameTerminal(cols, rows) {
    const term = new Terminal({
        cols,
        rows,
        scrollback: SCROLLBACK,
        convertEol: false,
        windowOptions: {
            restoreWin: false, minimizeWin: false, setWinPosition: false, setWinSizePixels: false,
            raiseWin: false, lowerWin: false, refreshWin: false, setWinSizeChars: false,
            maximizeWin: false, fullscreenWin: false, getWinState: false, getWinPosition: false,
            getWinSizePixels: false, getScreenSizePixels: false, getCellSizePixels: false,
            getWinSizeChars: false, getScreenSizeChars: false, getIconTitle: false,
            getWinTitle: false, pushTitle: false, popTitle: false, setWinLines: false,
        },
        allowProposedApi: true,
    });
    const graphemes = optionalAddon(term, () => new UnicodeGraphemesAddon());
    const base = graphemes?._provider15Graphemes;
    assert.equal(base?.version, UNICODE.base);
    term.unicode.register(tmuxWidths(base));
    term.unicode.activeVersion = UNICODE.version;
    term.parser.registerCsiHandler({ prefix: '?', final: 'h' }, (params) => params.length > 0 && params.every((p) => p === 2026));
    term.title = '';
    term.onTitleChange((t) => { term.title = t; });
    // The frame's two readers of what a program asks for, as far as their state goes: the state the
    // program last reported for the terminal, and each clipboard string that arrived, of any kind.
    term.status = 'none';
    term.clipboard = [];
    term.parser.registerOscHandler(7501, (data) => {
        const s = programStatus(data);
        if (s !== null) term.status = s;
        return true;
    });
    term.parser.registerOscHandler(52, (data) => {
        term.clipboard.push(programCopy(data).kind);
        return true;
    });
    return term;
}

export const write = (term, data) => new Promise((done) => term.write(data, done));
