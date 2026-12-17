// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The output the renderer's tests and bench draw, made the same way each
// time (seeded), and the manifest that says where the recorder (record/)
// takes a frame. xterm.js is fed the same bytes, cut in the same places.
//
//   node gen.mjs <out dir>
import { mkdirSync, writeFileSync } from 'node:fs';

const out = process.argv[2] ?? '/corpus';
mkdirSync(out, { recursive: true });
const MiB = 1 << 20;
const COLS = 167, ROWS = 46;
const enc = new TextEncoder();
const items = [];

function rng(seed) {
    return () => {
        seed |= 0;
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
const WORDS = ('the of and to in is that for it as was with be by on not he this are or his from at which but have an they you were ' +
    'her she there been one all we their has would when if so no what up out into can do more about than other them time could these ' +
    'two may then first any my now such like our over man me even most made after also did many before must through back years where').split(' ');
const word = (r) => WORDS[(r() * WORDS.length) | 0];

function join(parts) {
    const bs = parts.map((p) => (typeof p === 'string' ? enc.encode(p) : p));
    const u = new Uint8Array(bs.reduce((n, b) => n + b.length, 0));
    let o = 0;
    for (const b of bs) {
        u.set(b, o);
        o += b.length;
    }
    return u;
}

function build(target, line) {
    const parts = [];
    let n = 0;
    for (let i = 0; n < target; i++) {
        const b = enc.encode(line(i));
        parts.push(b);
        n += b.length;
    }
    return join(parts);
}

// put writes a file and its manifest entry; cuts are byte offsets, or a
// list of the parts' ends.
function put(name, bytes, { cols = COLS, rows = ROWS, cuts = [], every = 0 } = {}) {
    writeFileSync(`${out}/${name}.vt`, bytes);
    items.push({ name, file: `${name}.vt`, cols, rows, cuts, every });
}

function cutsOf(parts) {
    const cuts = [];
    let n = 0;
    for (const p of parts) {
        n += enc.encode(p).length;
        cuts.push(n);
    }
    return cuts;
}

// Throughput: plain lines, a build log, syntax colours, wide characters.
{
    const r = rng(1);
    put('flood', build(8 * MiB, (i) => {
        let s = `${String(i).padStart(7, '0')} `;
        const len = 20 + ((r() * 98) | 0);
        while (s.length < len) s += word(r) + ' ';
        return s.slice(0, len) + '\r\n';
    }), { every: 16384 });
}
{
    const r = rng(2);
    put('mixed', build(4 * MiB, (i) => {
        const k = r();
        if (k < 0.1) return `\x1b[1;32m   Compiling\x1b[0m crate-${i % 97} v0.${i % 13}.${i % 7}\r\n`;
        if (k < 0.15) return `\x1b[1;33mwarning\x1b[0m: unused variable: \`${word(r)}_${i}\`\r\n  \x1b[1;34m-->\x1b[0m src/${word(r)}.rs:${i % 400}:${i % 80}\r\n`;
        if (k < 0.25) return `\r[${'#'.repeat(i % 40).padEnd(40, '.')}] ${i % 100}%\x1b[K`;
        if (k < 0.3) return `\r\n${word(r)}\t${word(r)}\t${(r() * 1e5) | 0}\tcafé naïve résumé\r\n`;
        let s = '';
        const len = 30 + ((r() * 80) | 0);
        while (s.length < len) s += word(r) + ' ';
        return s.slice(0, len) + '\r\n';
    }), { every: 16384 });
}
{
    const r = rng(3);
    const sgr = () => {
        const k = r();
        if (k < 0.3) return `\x1b[${30 + ((r() * 8) | 0)}m`;
        if (k < 0.5) return `\x1b[38;5;${(r() * 256) | 0}m`;
        if (k < 0.7) return `\x1b[38;2;${(r() * 256) | 0};${(r() * 256) | 0};${(r() * 256) | 0}m`;
        if (k < 0.8) return `\x1b[1;${90 + ((r() * 8) | 0)}m`;
        if (k < 0.87) return '\x1b[3;4m';
        if (k < 0.92) return `\x1b[48;5;${(r() * 256) | 0}m`;
        if (k < 0.96) return '\x1b[7m';
        return `\x1b[48;2;${(r() * 64) | 0};${(r() * 64) | 0};${(r() * 64) | 0}m`;
    };
    put('styled', build(4 * MiB, () => {
        let s = '', vis = 0;
        const len = 40 + ((r() * 70) | 0);
        while (vis < len) {
            const w = word(r);
            s += sgr() + w + '\x1b[0m ';
            vis += w.length + 1;
        }
        return s + '\r\n';
    }), { every: 16384 });
}
{
    const r = rng(4);
    const cjk = () => String.fromCodePoint(0x4e00 + ((r() * 2000) | 0));
    const kana = () => String.fromCodePoint(0x3041 + ((r() * 80) | 0));
    const EMOJI = ['😀', '🚀', '👍🏽', '👩‍💻', '👨‍👩‍👧‍👦', '🇯🇵', '🇩🇪', '❤️', '✅', '🧪', '🏳️‍🌈', '🎉'];
    const COMB = ['é', 'ä', 'ñ', 'ộ', 'กี', '각'];
    put('cjk', build(4 * MiB, (i) => {
        let s = '', cells = 0;
        while (cells < 100) {
            const k = r();
            if (k < 0.45) {
                s += cjk();
                cells += 2;
            } else if (k < 0.6) {
                s += kana();
                cells += 2;
            } else if (k < 0.72) {
                s += EMOJI[(r() * EMOJI.length) | 0];
                cells += 2;
            } else if (k < 0.8) {
                s += COMB[(r() * COMB.length) | 0];
                cells += 1;
            } else {
                s += `${word(r)} `;
                cells += 6;
            }
        }
        return `${i % 5 === 0 ? '\x1b[1;35m' : ''}${s}\x1b[0m\r\n`;
    }), { every: 16384 });
}

// A first screen: a shell after a few commands, then a prompt.
const first = (() => {
    const e = '\x1b[';
    let s = '';
    for (let i = 0; i < 30; i++) s += `${e}1;34mdir${i}${e}0m  ${e}32mscript${i}.sh${e}0m  notes-${i}.txt  ${e}1;36mlink${i}${e}0m  data_${i}.csv\r\n`;
    return s + `${e}1;32muser@host${e}0m:${e}1;34m~/project${e}0m$ `;
})();
// Keys typed at the prompt and echoed, a frame a key; and a full-screen
// program, every row new and coloured at each update: at a desktop's size
// and at a phone's.
for (const [suffix, cols, rows] of [['', COLS, ROWS], ['-phone', 45, 40]]) {
    put(`first${suffix}`, enc.encode(first), { cols, rows });
    const parts = [first];
    for (let i = 0; i < 400; i++) parts.push(i % 40 === 39 ? '\r\n$ ' : 'x');
    put(`echo${suffix}`, enc.encode(parts.join('')), { cols, rows, cuts: cutsOf(parts) });
    const r = rng(9);
    const screens = [];
    for (let k = 0; k < 240; k++) {
        let s = '\x1b[H';
        for (let y = 0; y < rows; y++) {
            s += `\x1b[${y + 1};1H\x1b[48;5;${(y * 7 + k) % 256}m\x1b[38;2;${(k * 3) % 256};${(y * 9) % 256};200m`;
            let line = '';
            while (line.length < cols) line += `${(r() * 1e6) | 0} `;
            s += line.slice(0, cols) + '\x1b[0m';
        }
        screens.push(s);
    }
    put(`redraw${suffix}`, enc.encode(screens.join('')), { cols, rows, cuts: cutsOf(screens) });
}

// "apps": full-screen repaints as ordinary programs make them (a monitor, a file manager): the
// 16 colours and a few of the 256, a title bar, borders, bars that move, a status line, most
// cells written each update, by cursor moves. "edit": what an editor does, a line changed and
// the cursor moved a key at a time, the status line, and a page scrolled now and then. A frame
// each update, 240 of them, at a desktop's size and at a phone's.
for (const [suffix, cols, rows] of [['', COLS, ROWS], ['-phone', 45, 40]]) {
    const r = rng(21);
    const e = '\x1b[';
    const screens = [];
    for (let k = 0; k < 240; k++) {
        let s = `${e}?25l${e}H${e}1;37;44m` + ` top - ${String(k).padStart(5, '0')} up 3 days, load ${(r() * 4).toFixed(2)}`.padEnd(cols).slice(0, cols) + `${e}0m`;
        for (let y = 2; y < rows; y++) {
            s += `${e}${y};1H${e}36m│${e}0m`;
            const w = cols - 2;
            if (y < 6) {
                // Bars: a label and a filled part in green, yellow or red.
                const v = (Math.sin((k + y * 7) / 9) + 1) / 2, n = Math.max(0, Math.round((w - 12) * v));
                const col = v < 0.5 ? 32 : v < 0.8 ? 33 : 31;
                s += `${e}1mcpu${y - 2}${e}0m [${e}${col}m${'|'.repeat(n)}${e}0m${' '.repeat(Math.max(0, w - 12 - n))}] `.padEnd(w);
            } else {
                const pid = 1000 + ((y * 37 + k) % 900);
                const cpu = (r() * 99).toFixed(1);
                const sel = y === 6 + (k % (rows - 8));
                const line = ` ${String(pid).padStart(6)} ${word(r).padEnd(8)} ${cpu.padStart(5)} ${(r() * 9).toFixed(1).padStart(4)} ${word(r)} ${word(r)}`;
                s += sel ? `${e}30;46m${line.padEnd(w).slice(0, w)}${e}0m` : `${e}${y % 2 ? 37 : 38}${y % 2 ? '' : ';5;250'}m${line.padEnd(w).slice(0, w)}${e}0m`;
            }
            s += `${e}36m│${e}0m`;
        }
        s += `${e}${rows};1H${e}30;47m` + ' F1 Help  F2 Setup  F3 Search  F9 Kill  F10 Quit'.padEnd(cols).slice(0, cols) + `${e}0m`;
        screens.push(s);
    }
    put(`apps${suffix}`, enc.encode(screens.join('')), { cols, rows, cuts: cutsOf(screens) });

    // An editor: a page of text, then keys that change the line under the cursor, the status
    // line after each, and every 40 updates a scroll of a page.
    const text = Array.from({ length: 400 }, (_, i) => `${e}33m${String(i + 1).padStart(4)}${e}0m ${Array.from({ length: 12 }, () => word(r)).join(' ')}`.slice(0, cols + 9));
    let top = 0, cy = 5, cx = 10;
    const page = () => {
        let s = `${e}?25l${e}H`;
        for (let y = 0; y < rows - 1; y++) s += `${e}${y + 1};1H${e}2K${text[top + y]}`;
        return s;
    };
    const status = (k) => `${e}${rows};1H${e}7m` + ` main.go  ${top + cy + 1}:${cx + 1}  [${k % 7 ? '+' : ' '}]  utf-8  go`.padEnd(cols).slice(0, cols) + `${e}0m${e}${cy + 1};${cx + 6}H${e}?25h`;
    const edits = [page() + status(0)];
    for (let k = 1; k < 240; k++) {
        if (k % 40 === 0) {
            top = Math.min(top + rows - 2, text.length - rows);
            edits.push(page() + status(k));
            continue;
        }
        const ch = String.fromCharCode(97 + (k % 26));
        cx = Math.min(cols - 8, cx + 1);
        if (cx >= cols - 8) {
            cx = 2;
            cy = (cy + 1) % (rows - 2);
        }
        edits.push(`${e}${cy + 1};${cx + 5}H${e}1;37m${ch}${e}0m${e}K${word(r)}` + status(k));
    }
    put(`edit${suffix}`, enc.encode(edits.join('')), { cols, rows, cuts: cutsOf(edits) });
}

// One line at a time at the bottom of a full screen: the screen scrolls by one line a frame.
{
    const r = rng(11);
    const parts = [];
    let fill = '';
    for (let i = 0; i < ROWS; i++) fill += `\x1b[3${i % 8}m${String(i).padStart(4, '0')}\x1b[0m ${word(r)} ${word(r)} ${word(r)}\r\n`;
    parts.push(fill);
    for (let i = 0; i < 300; i++) {
        let s = `\x1b[3${i % 8}m${String(ROWS + i).padStart(4, '0')}\x1b[0m`;
        while (s.length < 100) s += ` ${word(r)}`;
        parts.push(`${s}\r\n`);
    }
    put('scroll1', enc.encode(parts.join('')), { cuts: cutsOf(parts) });
}

// 10,000 lines of styled text, for memory.
{
    const r = rng(5);
    const lines = [];
    for (let i = 0; i < 10000; i++) {
        let s = `\x1b[38;5;${i % 256}m${String(i).padStart(5, '0')}\x1b[0m `;
        let vis = 6;
        while (vis < 100) {
            const w = word(r);
            s += r() < 0.3 ? `\x1b[1;3${(r() * 8) | 0}m${w}\x1b[0m ` : `${w} `;
            vis += w.length + 1;
        }
        lines.push(s + '\r\n');
    }
    put('lines10k', enc.encode(lines.join('')), { every: 16384 });
}

// The pictures the tests know: every attribute, colours, wide characters,
// emoji, links, and shapes that must join.
{
    const e = '\x1b[';
    const s = [
        `${e}1mbold${e}0m ${e}3mitalic${e}0m ${e}4munder${e}0m ${e}4:2mdouble${e}0m ${e}4:3mcurly${e}0m ${e}4:4mdotted${e}0m ${e}4:5mdashed${e}0m ${e}9mstrike${e}0m ${e}53mover${e}0m ${e}7minverse${e}0m ${e}2mfaint${e}0m ${e}8mhidden${e}0m.\r\n`,
        `${e}31mred ${e}32mgreen ${e}33myellow ${e}34mblue ${e}35mmagenta ${e}36mcyan${e}0m ${e}1;31mbright${e}0m ${e}38;5;208m208${e}0m ${e}38;2;255;128;0mtruecolor${e}0m ${e}48;5;24m bg 24 ${e}0m ${e}4;58;2;255;0;0mred line${e}0m\r\n`,
        '漢字かなカナ 한국어 | 😀🚀👍🏽👩‍💻🇯🇵 | café é ñ ộ | ❤️ ✅\r\n',
        '\x1b]8;;https://example.com/docs\x07a link\x1b]8;;\x07 and text, then https://lem.example/path?q=1 bare\r\n',
        '┌──┬──┐ ╔══╦══╗ ┏━━┳━━┓ ╭──╮ ▁▂▃▄▅▆▇█ ░▒▓ ▖▗▘▙▚▛▜▝▞▟ ⠁⠂⠄⡀⣿ \r\n',
        '├──┼──┤ ╠══╬══╣ ┣━━╋━━┫ │  │ ▀▐▌▔▕ ═║╒╓╘╙ ╪╫ ┄┆┈┊╌╎\r\n',
        '└──┴──┘ ╚══╩══╝ ┗━━┻━━┛ ╰──╯ ╱╲╳\r\n',
        '$ ',
    ];
    put('sample', enc.encode(s.join('')), { cols: 100, rows: 24 });
}
// Shapes in a block, for the seams: 20 rows of ┼ and █ side by side.
{
    let s = '';
    for (let y = 0; y < 10; y++) s += '┼'.repeat(20) + ' ' + '█'.repeat(20) + ' ' + '║'.repeat(10) + '═'.repeat(10) + '\r\n';
    s += '\x1b[?25l';
    put('seams', enc.encode(s), { cols: 80, rows: 12 });
}
// A long line wrapped over three rows, a word to double-click, and a
// line scrolled off by more output.
{
    let s = 'first line\r\n';
    s += 'wrapped:' + 'abcdefghij'.repeat(15) + '\r\n';
    s += 'some words to pick (here) and "there"\r\n';
    put('select', enc.encode(s), { cols: 60, rows: 10 });
}

// Pictures to look at against xterm.js's (borders, blocks, powerline): what a status bar, a
// prompt and a monitor draw with shapes, each next to backgrounds it must meet without a gap.
{
    const E = '\x1b[';
    const pl = (a, b, ch) => `${E}${a};${b}m${String.fromCodePoint(ch)}`;
    put('pic-borders', enc.encode([
        `${E}H${E}0m`,
        '┌─────────────┬──────────────┐ ╔══════════╦═════════╗ ┏━━━━━━┳━━━━━┓ ╭──────╮\r\n',
        '│ single      │ box          │ ║ double   ║ box     ║ ┃ heavy┃ box ┃ │round │\r\n',
        '├─────────────┼──────────────┤ ╠══════════╬═════════╣ ┣━━━━━━╋━━━━━┫ │      │\r\n',
        `│ ${E}44m blue bg   ${E}0m│ ${E}41m red bg      ${E}0m│ ║          ║         ║ ┃      ┃     ┃ │      │\r\n`,
        '└─────────────┴──────────────┘ ╚══════════╩═════════╝ ┗━━━━━━┻━━━━━┛ ╰──────╯\r\n',
        'left pane                       │ right pane\r\n',
        '────────────────────────────────┼────────────────────────────────────\r\n',
    ].join('')), { cols: 80, rows: 10 });
    put('pic-blocks', enc.encode([
        `${E}H${E}0m`,
        `full  ${E}32m████████████████████████████████${E}0m\r\n`,
        `eighth${E}32m█▉▊▋▌▍▎▏${E}0m |${E}33;44m█▉▊▋▌▍▎▏${E}0m|\r\n`,
        `shade ${E}36m░░░░░░▒▒▒▒▒▒▓▓▓▓▓▓██████${E}0m\r\n`,
        `half  ${E}31;44m▀▀▀▀▀▀▀▀${E}0m ${E}31;44m▄▄▄▄▄▄▄▄${E}0m ${E}35m▌▐▌▐▌▐▌▐${E}0m\r\n`,
        `tall  ${E}32m█${E}0m\r\n      ${E}32m█${E}0m\r\n      ${E}32m█${E}0m\r\n`,
        `quad  ▁▂▃▄▅▆▇█ ▖▗▘▙▚▛▜▝▞▟\r\n`,
        `sext  ${E}33m${Array.from({ length: 60 }, (_, i) => String.fromCodePoint(0x1fb00 + i)).join('')}${E}0m\r\n`,
    ].join('')), { cols: 80, rows: 12 });
    put('pic-powerline', enc.encode([
        `${E}H${E}0m`,
        `${E}30;44m user ${pl(34, 42, 0xe0b0)}${E}30;42m ~/dev/lem ${pl(32, 43, 0xe0b0)}${E}30;43m main ${pl(33, 49, 0xe0b0)}${E}0m\r\n`,
        `${pl(35, 49, 0xe0b2)}${E}30;45m left ${E}0m ${E}30;45m thin ${pl(30, 45, 0xe0b1)} a ${pl(30, 45, 0xe0b3)} b ${E}0m\r\n`,
        `${pl(36, 49, 0xe0b6)}${E}30;46m round ${pl(36, 49, 0xe0b4)}${E}0m ${E}30;46m ${pl(30, 46, 0xe0b5)} ${pl(30, 46, 0xe0b7)} ${E}0m\r\n`,
        `${E}30;42m slant ${pl(32, 49, 0xe0bc)}${E}0m ${pl(32, 49, 0xe0ba)}${E}30;42m back ${pl(32, 49, 0xe0b8)}${E}0m ${pl(32, 49, 0xe0be)}${E}30;42m up ${E}0m\r\n`,
        `${E}30;43m lines ${pl(30, 43, 0xe0b9)}${pl(30, 43, 0xe0bb)}${pl(30, 43, 0xe0bd)}${pl(30, 43, 0xe0bf)} ${E}0m ${pl(34, 49, 0xe0d2)}${E}30;44m trap ${pl(34, 49, 0xe0d4)}${E}0m\r\n`,
        `\r\nall: ${Array.from({ length: 16 }, (_, i) => String.fromCodePoint(0xe0b0 + i)).join(' ')} ${String.fromCodePoint(0xe0d2)} ${String.fromCodePoint(0xe0d4)}\r\n`,
    ].join('')), { cols: 80, rows: 10 });
}

writeFileSync(`${out}/manifest.json`, JSON.stringify({ items }, null, 1));
console.log(`corpus: ${items.length} items in ${out}`);
