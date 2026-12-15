// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The xterm.js half of TestFidelity. Terminals are made as the frame makes
// its one. For each job one is fed what the engine's terminal handed on of a
// recording, resized where the recording was. At each attach a second one,
// used before and reset as the frame resets its own, is fed the snapshot and
// then the bytes handed on between the offset the snapshot was cut at and the
// attach, and the two are compared (phase "snapshot"). The second is then fed
// the rest, as a browser that attached there would be, and compared with one
// that was fed everything (phase "continued").
//
//   node xterm.mjs JOBS.json
//
// JOBS.json: [{ name, cols, rows, resizes: [{ at, cols, rows }], raw,
// snapshots: [{ at, from, cut, path }] }], raw and path naming files; from and
// cut count bytes of raw, at is the attach's name in the output. Output:
// [{ name, cells, continued, ms, diffs: [{ at, phase, kind, where, raw,
// snapshot }] }], cells and continued counting the cells compared in each
// phase.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { UNICODE, optionalAddon, programCopy, programStatus, tmuxWidths } from '../control/web/term.js';

// The files the frame's page loads, and the same builds: with no element to
// open in, xterm.js parses and keeps its buffers and draws nothing.
const require = createRequire(import.meta.url);
const vendor = new URL('../control/web/vendor/', import.meta.url).pathname;
const { Terminal } = require(`${vendor}xterm-6.0.0/lib/xterm.js`);
const { UnicodeGraphemesAddon } = require(`${vendor}addon-unicode-graphemes-0.4.0/lib/addon-unicode-graphemes.js`);

// What of term.js's `new Terminal({...})` and the lines after it decides how
// output is parsed and kept. term.js builds its terminal inside main(), so
// these are a copy; the checks hold the copy to the source.
const SCROLLBACK = 5000;
const frameSource = readFileSync(new URL('../control/web/term.js', import.meta.url), 'utf8');
for (const line of [
    `scrollback: ${SCROLLBACK},`,
    'convertEol: false,',
    'allowProposedApi: true,',
    'term.unicode.register(tmuxWidths(base));',
    "term.parser.registerCsiHandler({ prefix: '?', final: 'h' }, (params) => params.length > 0 && params.every((p) => p === 2026));",
    'term.parser.registerOscHandler(52, (data) => {',
    'term.parser.registerOscHandler(7501, (data) => {',
]) {
    assert.ok(frameSource.includes(line), `term.js no longer has: ${line}`);
}

function frameTerminal(cols, rows) {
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

const write = (term, data) => new Promise((done) => term.write(data, done));

// A snapshot is drawn on a terminal that has been used and was then reset, as the frame resets its
// one before each: whatever a reset leaves behind in xterm.js, the snapshot has to set right.
const USED = '\x1b]2;an earlier title\x07' + 'an earlier line\r\n'.repeat(60)
    + '\x1b[?1h\x1b=\x1b[?2004h\x1b[?1003h\x1b[?1006h\x1b[?1004h\x1b[3g\x1b[5;9r\x1b[?6h\x1b[4h\x1b[?7l\x1b[?45h'
    + '\x1b(0\x1b)0\x0e\x1b[2 q\x1b[4;7H\x1b[1;3;4;7;9;38;5;3;48;2;1;2;3;58;5;6m\x1b7\x1b[?25l'
    + '\x1b[?1049h\x1b[?5h\x1b[?12h\x1b[3;3Hon the alternate screen\x1b[s\x1b]8;;http://example.test/\x07link';
const SNAPSHOT_RESET = '\x18\x1bc\x1b[?25h';

async function usedTerminal(cols, rows) {
    const term = frameTerminal(cols, rows);
    await write(term, USED);
    await write(term, SNAPSHOT_RESET);
    // The frame empties what it keeps of the program itself.
    term.title = '';
    term.status = 'none';
    term.clipboard = [];
    // What xterm.js would send to the program from here on: its answers to queries.
    // Not its focus report, which it sends when focus reporting is turned on: that is the frame's
    // to send, and tells the program what is true.
    term.answers = [];
    term.onData((d) => { if (d !== '\x1b[I' && d !== '\x1b[O') term.answers.push(d); });
    return term;
}

// Feeds data[from:to], resizing where the recording was resized; a resize at `to` is left for the
// next call.
async function feed(term, data, resizes, from, to) {
    for (const r of resizes) {
        if (r.at < from || r.at >= to) continue;
        await write(term, data.subarray(from, r.at));
        term.resize(r.cols, r.rows);
        from = r.at;
    }
    await write(term, data.subarray(from, to));
}

const UNDERLINE = ['', 'single', 'double', 'curly', 'dotted', 'dashed'];

// One cell as a string: its text, width, colours, attributes and link.
// xterm's public cell has no underline style, underline colour or link, so
// those come from the buffer line's own cell.
function cellText(term, line, coreLine, x, scratch) {
    const c = line.getCell(x, scratch.cell);
    if (c === undefined) return '';
    const colour = (isDefault, isPalette, v) => (isDefault ? '-' : isPalette ? `p${v}` : `#${v.toString(16).padStart(6, '0')}`);
    let s = `${JSON.stringify(c.getChars())} w${c.getWidth()}`;
    s += ` fg=${colour(c.isFgDefault(), c.isFgPalette(), c.getFgColor())}`;
    s += ` bg=${colour(c.isBgDefault(), c.isBgPalette(), c.getBgColor())}`;
    let a = '';
    if (c.isBold()) a += ' bold';
    if (c.isDim()) a += ' dim';
    if (c.isItalic()) a += ' italic';
    if (c.isUnderline()) a += ' underline';
    if (c.isBlink()) a += ' blink';
    if (c.isInverse()) a += ' inverse';
    if (c.isInvisible()) a += ' invisible';
    if (c.isStrikethrough()) a += ' strike';
    if (c.isOverline()) a += ' overline';
    const core = coreLine.loadCell(x, scratch.core);
    if (c.isUnderline()) {
        const e = core.extended;
        a += `:${UNDERLINE[e.underlineStyle] ?? e.underlineStyle}`;
        if (!core.isUnderlineColorDefault()) a += `:${core.isUnderlineColorRGB() ? '#' : 'p'}${core.getUnderlineColor().toString(16)}`;
    }
    const url = core.extended.urlId;
    if (url) a += ` link=${term._core._oscLinkService.getLinkData(url)?.uri}`;
    return s + a;
}

// The attributes the next printed character would get.
function penText(a) {
    const colour = (isDefault, isPalette, v) => (isDefault ? '-' : isPalette ? `p${v}` : `#${v.toString(16).padStart(6, '0')}`);
    let s = `fg=${colour(a.isFgDefault(), a.isFgPalette(), a.getFgColor())} bg=${colour(a.isBgDefault(), a.isBgPalette(), a.getBgColor())}`;
    for (const [name, on] of [
        ['bold', a.isBold()], ['dim', a.isDim()], ['italic', a.isItalic()], ['underline', a.isUnderline()], ['blink', a.isBlink()],
        ['inverse', a.isInverse()], ['invisible', a.isInvisible()], ['strike', a.isStrikethrough()], ['overline', a.isOverline()],
    ]) {
        if (on) s += ` ${name}`;
    }
    if (a.isUnderline()) s += `:${UNDERLINE[a.extended.underlineStyle] ?? a.extended.underlineStyle}`;
    // The underline's colour is kept while nothing is underlined, for the next text that is.
    s += ` underline-colour=${a.isUnderlineColorDefault() ? '-' : (a.isUnderlineColorRGB() ? '#' : 'p') + a.getUnderlineColor().toString(16)}`;
    return s;
}

function kindOf(a, b) {
    const width = (s) => s.match(/ w(\d) fg=/)?.[1];
    const text = (s) => s.slice(0, s.indexOf(' fg='));
    const colours = (s) => s.match(/ fg=\S+ bg=\S+/)?.[0];
    if (width(a) !== width(b)) return 'cell-width';
    if (text(a) !== text(b)) return 'cell-text';
    if (colours(a) !== colours(b)) return 'cell-colour';
    if (a.replace(/ link=\S+/, '') === b.replace(/ link=\S+/, '')) return 'cell-link';
    return 'cell-attribute';
}

// Rows are counted from the bottom: the screen lines up in both, and a
// difference in how much scrollback there is shows as rows missing at the top.
function compareBuffer(name, a, b, diffs, stats) {
    const bufA = name === 'alternate' ? a.buffer.alternate : a.buffer.normal;
    const bufB = name === 'alternate' ? b.buffer.alternate : b.buffer.normal;
    const coreA = name === 'alternate' ? a._core.buffers.alt : a._core.buffers.normal;
    const coreB = name === 'alternate' ? b._core.buffers.alt : b._core.buffers.normal;
    if (bufA.length !== bufB.length) {
        diffs.push({ kind: 'rows', where: name, raw: `${bufA.length} rows`, snapshot: `${bufB.length} rows` });
    }
    const sa = { cell: bufA.getNullCell(), core: undefined };
    const sb = { cell: bufB.getNullCell(), core: undefined };
    sa.core = coreA.getNullCell();
    sb.core = coreB.getNullCell();
    const n = Math.min(bufA.length, bufB.length);
    for (let i = 1; i <= n; i++) {
        const ya = bufA.length - i, yb = bufB.length - i;
        const la = bufA.getLine(ya), lb = bufB.getLine(yb);
        const ca = coreA.lines.get(ya), cb = coreB.lines.get(yb);
        stats.rows++;
        if (la.isWrapped !== lb.isWrapped) {
            diffs.push({ kind: 'wrap', where: `${name} row -${i}`, raw: String(la.isWrapped), snapshot: String(lb.isWrapped) });
        }
        for (let x = 0; x < a.cols; x++) {
            stats.cells++;
            const ta = cellText(a, la, ca, x, sa), tb = cellText(b, lb, cb, x, sb);
            if (ta !== tb) diffs.push({ kind: kindOf(ta, tb), where: `${name} row -${i} col ${x}`, raw: ta, snapshot: tb });
        }
    }
}

// What one of the two screens holds beside its cells. A program on the
// alternate screen comes back to the primary one's, so both are read
// whichever is showing. The alternate screen's cursor means nothing while it
// is not showing: entering it sets the cursor again.
function bufferState(out, name, buf, active) {
    if (active || name === 'primary') out[`${name}-cursor`] = `${buf.x},${buf.y}`;
    // Where a restore would land: the saved row is kept counted from the top of the scrollback.
    out[`${name}-saved-cursor`] = `${buf.savedX || 0},${Math.max(buf.savedY - buf.ybase, 0)}`;
    out[`${name}-saved-pen`] = penText(buf.savedCurAttrData);
    out[`${name}-saved-charset`] = buf.savedCharset === undefined ? 'ascii' : 'special';
    out[`${name}-scroll-region`] = `${buf.scrollTop},${buf.scrollBottom}`;
}

// Everything else a program can leave set that changes what later output or
// input does. Most of it has no public reader.
function stateOf(term) {
    const core = term._core;
    const buf = core.buffer;
    const input = core._inputHandler;
    const charsets = core._charsetService;
    // Column 0 is no stop a program can reach: xterm.js marks it in a new terminal and a restored
    // set of stops does not, and nothing tells the two apart.
    const tabs = [];
    for (let x = 1; x < term.cols; x++) if (buf.tabs[x]) tabs.push(x);
    const alternate = term.buffer.active.type === 'alternate';
    const out = {
        'screen': term.buffer.active.type,
        'cursor-hidden': core.coreService.isCursorHidden,
        'mode-mouse': core.coreMouseService.activeProtocol,
        'mode-mouse-encoding': core.coreMouseService.activeEncoding,
        'tab-stops': tabs.join(','),
        'charset-in-use': `g${charsets.glevel} ${charsets.charset === undefined ? 'ascii' : 'special'}`,
        'pen': penText(input._curAttrData),
        'title': term.title,
        'status': term.status,
    };
    for (const g of [0, 1, 2, 3]) out[`charset-g${g}`] = charsets._charsets[g] === undefined ? 'ascii' : 'special';
    // Every mode xterm.js keeps, cursor style and blink among them, by its own name for it.
    for (const [k, v] of Object.entries(core.coreService.modes)) out[`mode-${k}`] = String(v);
    for (const [k, v] of Object.entries(core.coreService.decPrivateModes)) out[`mode-${k}`] = String(v);
    bufferState(out, 'primary', core.buffers.normal, !alternate);
    bufferState(out, 'alternate', core.buffers.alt, alternate);
    return out;
}

function compare(a, b, at, phase, diffs) {
    const found = [], stats = { rows: 0, cells: 0 };
    const sa = stateOf(a), sb = stateOf(b);
    for (const k of new Set([...Object.keys(sa), ...Object.keys(sb)])) {
        if (sa[k] !== sb[k]) found.push({ kind: k, where: '', raw: String(sa[k]), snapshot: String(sb[k]) });
    }
    compareBuffer('primary', a, b, found, stats);
    compareBuffer('alternate', a, b, found, stats);
    for (const d of found) diffs.push({ at, phase, ...d });
    return stats.cells;
}

async function run(job) {
    const raw = readFileSync(job.raw);
    const resizes = job.resizes ?? [];
    // One terminal is fed everything at once; another goes from attach to attach.
    const whole = frameTerminal(job.cols, job.rows);
    await feed(whole, raw, resizes, 0, raw.length);
    const a = frameTerminal(job.cols, job.rows);
    const diffs = [];
    let from = 0, ms = 0, cells = 0, continued = 0;
    for (const snap of job.snapshots) {
        await feed(a, raw, resizes, from, snap.cut);
        from = snap.cut;
        const b = await usedTerminal(a.cols, a.rows);
        const t0 = performance.now();
        await write(b, readFileSync(snap.path));
        ms = performance.now() - t0;
        // A snapshot is redrawn at every attach; a clipboard string in one would be a write, or a
        // question, the program never repeated.
        if (b.clipboard.length > 0) {
            diffs.push({ at: snap.at, phase: 'snapshot', kind: 'clipboard-in-snapshot', where: '', raw: '', snapshot: b.clipboard.join(',') });
        }
        // Nor does a snapshot ask anything: the answer would go to the program as if typed.
        if (b.answers.length > 0) {
            diffs.push({ at: snap.at, phase: 'snapshot', kind: 'query-in-snapshot', where: '', raw: '', snapshot: JSON.stringify(b.answers) });
        }
        // The snapshot is of the bytes before snap.from; the engine sends what came after.
        await feed(b, raw, resizes, snap.from, snap.cut);
        cells += compare(a, b, snap.at, 'snapshot', diffs);
        if (snap.cut < raw.length) {
            await feed(b, raw, resizes, snap.cut, raw.length);
            continued += compare(whole, b, snap.at, 'continued', diffs);
        }
        b.dispose();
    }
    return { name: job.name, cells, continued, ms: Math.round(ms), diffs };
}

const out = [];
for (const job of JSON.parse(readFileSync(process.argv[2], 'utf8'))) out.push(await run(job));
process.stdout.write(JSON.stringify(out));
