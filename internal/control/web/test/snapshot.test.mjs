// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import {
    NOTICE, NOTICE_SHORT, ParseWatch, SNAPSHOT, SNAPSHOT_END, SNAPSHOT_RESET, dragRoute, dropMarkers, keepDrawn, noticeDelay, noticeMessage, noticeName,
    noticeParts, noticeSummary, noticeText, resizePayload, sizeMessage, snapshotCredit, snapshotMessage, snapshotSends, snapshotStep, synFollow,
    synSnapshot, viewSends, XTERM_COLOURS, coloursPayload, synColours,
} from '../term.js';

const ROOT = new URL('../../../../', import.meta.url);
const vectors = (name) => JSON.parse(readFileSync(new URL(`protocol/vectors/wire/${name}.json`, ROOT), 'utf8'));
const bytes = (hex) => Uint8Array.from(hex.match(/../g) ?? [], (h) => parseInt(h, 16));
const text = (s) => new TextEncoder().encode(s);
const dat = (...parts) => {
    const all = parts.map((p) => (typeof p === 'string' ? text(p) : Uint8Array.of(p)));
    const out = new Uint8Array(all.reduce((n, p) => n + p.byteLength, 0));
    let at = 0;
    for (const p of all) {
        out.set(p, at);
        at += p.byteLength;
    }
    return out;
};

// The page's own build of xterm.js: with no element to open in, it parses and answers as it does there.
const require = createRequire(import.meta.url);
const XTERM = new URL('../vendor/xterm-6.0.0/lib/xterm.js', import.meta.url).pathname;
const { Terminal } = require(XTERM);
const write = (term, data) => new Promise((done) => term.write(data, done));

test('synSnapshot: a snapshot stream only when the reply says so, whatever else it says', () => {
    assert.equal(synSnapshot(text('{"snapshot":true}')), true);
    assert.equal(synSnapshot(text('{"snapshot":true,"copy":true,"cols":80,"rows":24}')), true);
    // What released engines reply: the tmux path.
    for (const old of ['', '{}', '{"scroll":true,"history":true,"copy":true}', '{"history":true,"copy":true,"cols":100,"rows":30}',
        '{"snapshot":false}', '{"snapshot":1}', '{"snapshot":"true"}', 'null', '[true]', '{"snapshot":true']) {
        assert.equal(synSnapshot(text(old)), false, old);
    }
});

test('synFollow: a typing frame follows the terminal\'s size only when the reply says so', () => {
    assert.equal(synFollow(text('{"snapshot":true,"copy":true,"follow":true}')), true);
    // Engines from before it, and anything else.
    for (const old of ['', '{}', '{"snapshot":true,"copy":true}', '{"follow":false}', '{"follow":1}', '{"follow":"true"}', 'null', '[true]', '{"follow":true']) {
        assert.equal(synFollow(text(old)), false, old);
    }
});

test('a resize carries cols and rows as tag 7 does', () => {
    const p = resizePayload(132, 50);
    assert.deepEqual([...p], [132, 0, 50, 0]);
    assert.deepEqual(sizeMessage(Uint8Array.of(7, ...p)), { cols: 132, rows: 50 });
});

test('a snapshot stream sends what is typed, its size and its colours, never a scroll or a history request; a view nothing', () => {
    for (let tag = 0; tag < 256; tag++) {
        assert.equal(snapshotSends(tag), tag === 0 || tag === 4 || tag === 14, String(tag));
        assert.equal(viewSends(tag) && snapshotSends(tag), false, String(tag));
    }
});

test('a snapshot stream has no screen of tmux\'s: a drag is never routed to it', () => {
    for (const mode of ['none', 'x10', 'vt200', 'drag', 'any']) {
        for (const buffer of ['normal', 'alternate']) assert.equal(dragRoute(mode, buffer, true), 'wheel', `${mode} ${buffer}`);
    }
    assert.equal(dragRoute('none', 'alternate', false), 'tmux');
});

test('tag 8: the frame accepts exactly the vectors marked ok, with their op and text', () => {
    const { cases } = vectors('terminal-snapshot');
    let ok = 0;
    for (const c of cases) {
        const m = snapshotMessage(bytes(c.hex));
        assert.equal(m !== null, c.ok, c.id);
        if (m === null) continue;
        ok++;
        assert.deepEqual({ op: m.op, text: new TextDecoder().decode(m.text) }, { op: c.op, text: c.text ?? '' }, c.id);
    }
    assert.ok(ok >= 4 && cases.length >= 8);
    assert.equal(SNAPSHOT.maxChunk, 32768);
});

test('snapshotStep: begin, chunks, end; output between them is dropped, and so is a piece with no begin', () => {
    const begin = Uint8Array.of(8, SNAPSHOT.begin);
    const chunk = dat(8, SNAPSHOT.chunk, 'row');
    const end = Uint8Array.of(8, SNAPSHOT.end);
    const output = dat(1, 'live');
    assert.equal(snapshotStep(false, begin), 'begin');
    assert.equal(snapshotStep(true, chunk), 'chunk');
    assert.equal(snapshotStep(true, end), 'end');
    assert.equal(snapshotStep(false, output), 'output');
    assert.equal(snapshotStep(false, dat(2, 'err')), 'output');
    // A second begin starts over: what came before it is not mixed with what follows.
    assert.equal(snapshotStep(true, begin), 'begin');
    assert.equal(snapshotStep(true, output), 'drop');
    assert.equal(snapshotStep(false, chunk), 'drop');
    assert.equal(snapshotStep(false, end), 'drop');
    for (const open of [false, true]) {
        assert.equal(snapshotStep(open, Uint8Array.of(8, 4, 0x61)), 'drop');
        assert.equal(snapshotStep(open, Uint8Array.of(8, SNAPSHOT.begin, 0x61)), 'drop');
        assert.equal(snapshotStep(open, Uint8Array.of(8)), 'drop');
        assert.equal(snapshotStep(open, Uint8Array.of(1)), 'drop');
        assert.equal(snapshotStep(open, new Uint8Array(0)), 'drop');
        assert.equal(snapshotStep(open, Uint8Array.of(7, 80, 0, 24, 0)), 'other');
        assert.equal(snapshotStep(open, Uint8Array.of(9, 1, 6, 0)), 'other');
        // tmux's tags mean nothing here.
        assert.equal(snapshotStep(open, new Uint8Array(17).fill(0).map((_, i) => (i === 0 ? 6 : 0))), 'other');
    }
});

// Every query the pinned xterm.js answers with no element: each of these makes it type.
const QUERIES = [
    ['DA1', '\x1b[c'], ['DA2', '\x1b[>c'], ['DSR', '\x1b[5n'], ['CPR', '\x1b[6n'], ['DECXCPR', '\x1b[?6n'],
    ['DECRQM private', '\x1b[?2026$p'], ['DECRQM ANSI', '\x1b[4$p'], ['DECRQSS SGR', '\x1bP$qm\x1b\\'],
    ['DECRQSS unknown', '\x1bP$qEVIL\x1b\\'],
];

test('the parse watch: an answer xterm.js gives to a query in the output comes while the parser runs, typing does not', async () => {
    // term.js relies on the vendored build calling its parser by this field.
    assert.ok(readFileSync(XTERM, 'utf8').includes('this._inputHandler.parse(e,t)'));
    const term = new Terminal({ cols: 80, rows: 24, allowProposedApi: true });
    const watch = new ParseWatch(term);
    assert.equal(watch.ok, false, 'ok before the watch has seen itself work');
    assert.equal(watch.done, false, 'done before the check has given the terminal back');
    assert.equal(await watch.checked, true);
    assert.equal(watch.ok, true);
    assert.equal(watch.done, true);
    const typed = [];
    const answers = [];
    term.onData((d) => (watch.parsing ? answers : typed).push(d));
    for (const [name, query] of QUERIES) {
        const before = answers.length;
        await write(term, `text ${query} more`);
        assert.equal(answers.length, before + 1, `${name}: xterm.js answers it`);
    }
    // In a snapshot's reset too, and cut across writes.
    await write(term, `${SNAPSHOT_RESET}\x1b[`);
    await write(term, 'c');
    assert.equal(answers.length, QUERIES.length + 1);
    assert.deepEqual(typed, [], 'an answer was taken for typing');
    assert.equal(watch.parsing, false);
    term.input('ls\r');
    term.input('\x1b[A');
    assert.deepEqual(typed, ['ls\r', '\x1b[A']);
    term.dispose();
});

test('the parse watch: without the parser, or where it cannot be wrapped, there is nothing to tell an answer by, and it says so', () => {
    const fixed = Object.defineProperty({}, 'parse', { value() {}, writable: false });
    const kept = { get parse() { return this.own; }, set parse(v) {}, own() {} };
    for (const none of [null, {}, { _core: {} }, { _core: { _inputHandler: {} } }, { _core: { _inputHandler: fixed } }, { _core: { _inputHandler: kept } }]) {
        const w = new ParseWatch(none);
        assert.equal(w.ok, false);
        assert.equal(w.parsing, false);
        assert.equal(w.answering, null);
    }
});

// The planted case: a build of xterm.js that took hold of its parser when it was made, so the
// wrap is in place and nothing ever passes through it.
test('the parse watch: ok only once it has seen a query parsed and answered under it, and the check leaves nothing behind and sends nothing', async () => {
    const term = new Terminal({ cols: 20, rows: 5, allowProposedApi: true });
    const sent = [];
    const watch = new ParseWatch(term);
    term.onData((d) => {
        if (!watch.ok || watch.parsing) return;
        sent.push(d);
    });
    assert.equal(await watch.checked, true);
    assert.equal(watch.ok, true);
    assert.deepEqual(sent, []);
    assert.equal(term.buffer.normal.length, 5);
    assert.equal(term.buffer.normal.getLine(0).translateToString(true), '');
    assert.equal(term.buffer.active.cursorX + term.buffer.active.cursorY, 0);
    term.dispose();

    const other = new Terminal({ cols: 20, rows: 5, allowProposedApi: true });
    const handler = other._core._inputHandler;
    const own = handler.parse.bind(handler);
    assert.equal(typeof other._core._writeBuffer._action, 'function');
    other._core._writeBuffer._action = (data, result) => own(data, result);
    const blind = new ParseWatch(other);
    assert.equal(blind.done, false);
    assert.equal(await blind.checked, false);
    assert.equal(blind.ok, false);
    assert.equal(blind.done, true, 'a check that found nothing is over all the same');
    // It does parse and answer, unseen: which is why ok must be false.
    const answers = [];
    other.onData((d) => answers.push([d, blind.parsing]));
    await write(other, '\x1b[c');
    assert.deepEqual(answers, [['\x1b[?1;2c', false]]);
    other.dispose();

    // A terminal that answers nothing proves nothing either.
    const mute = new Terminal({ cols: 20, rows: 5, allowProposedApi: true, disableStdin: true });
    assert.equal(await new ParseWatch(mute).checked, false);
    mute.dispose();

    // No parser to watch: nothing is checked, and nothing is waited for.
    const none = new ParseWatch({});
    assert.equal(none.done, true);
    assert.equal(await none.checked, false);

    // Output queued in the same turn as the check, behind a reset as a new session makes: the
    // check's own reset comes before any of it is parsed.
    const busy = new Terminal({ cols: 20, rows: 5, allowProposedApi: true });
    const first = new ParseWatch(busy);
    busy.reset();
    busy.write('$ kept');
    await first.checked;
    await write(busy, '');
    assert.equal(busy.buffer.normal.getLine(0).translateToString(true), '$ kept');
    busy.dispose();
});

// The planted cases: queries still queued in xterm from one stream when the next is already open.
// What decides is the bytes that asked and the stream they came on.
test('the parse watch: an answer is sent only for bytes marked answerable, and only into the stream they came on', async () => {
    const term = new Terminal({ cols: 80, rows: 24, allowProposedApi: true });
    const watch = new ParseWatch(term);
    await watch.checked;
    const first = { id: 1 };
    const second = { id: 2 };
    let stream = first;
    const sent = [];
    term.onData((d) => {
        if (watch.parsing && (stream === null || watch.answering !== stream)) return;
        sent.push([stream.id, d]);
    });
    // Never marked: a snapshot stream's bytes.
    const unmarked = [text('\x1b[c\x1b[6n\x1b]11;?\x07'), text('\x1b['), text('c')];
    // Marked for the first stream, and still queued when the second opens.
    const old = text('\x1b[c\x1b[5n');
    watch.answerable(old, first);
    const mine = text('\x1b[5n');
    const queued = [...unmarked.map((c) => term.write(c)), term.write(old)];
    stream = second;
    watch.answerable(mine, second);
    await Promise.all([...queued, write(term, mine)]);
    assert.deepEqual(sent, [[2, '\x1b[0n']], 'an answer went out for bytes of the stream before');
    // A string is no stream's bytes; the same bytes in another object are not the marked ones;
    // no owner is no mark.
    watch.answerable('\x1b[c', second);
    await write(term, '\x1b[c');
    await write(term, text('\x1b[5n'));
    const none = text('\x1b[5n');
    watch.answerable(none, null);
    await write(term, none);
    assert.deepEqual(sent, [[2, '\x1b[0n']]);
    term.input('typed');
    assert.deepEqual(sent, [[2, '\x1b[0n'], [2, 'typed']]);
    term.dispose();
});

test('a snapshot stream counts every piece it hands xterm when xterm has parsed it, a begin and an end too', () => {
    for (const piece of ['begin', 'chunk', 'end', 'output']) assert.equal(snapshotCredit(piece), true, piece);
    for (const piece of ['drop', 'other']) assert.equal(snapshotCredit(piece), false, piece);
});

test('a snapshot\'s reset: an open sequence ended, the screens and scrollback emptied, the cursor shown', async () => {
    const term = new Terminal({ cols: 20, rows: 5, scrollback: 100, allowProposedApi: true });
    let title = null;
    term.onTitleChange((t) => { title = t; });
    for (let i = 0; i < 30; i++) await write(term, `old ${i}\r\n`);
    // Cut inside a title, on the alternate screen, the cursor hidden.
    await write(term, '\x1b[?1049h\x1b[?25l\x1b[?1hALT\x1b]2;half a ti');
    await write(term, SNAPSHOT_RESET);
    await write(term, 'new');
    assert.equal(term.buffer.active.type, 'normal');
    assert.equal(term.buffer.normal.length, 5);
    assert.equal(term.buffer.normal.getLine(0).translateToString(true), 'new');
    assert.equal(term.modes.applicationCursorKeysMode, false);
    assert.equal(term._core.coreService.isCursorHidden, false);
    assert.equal(title, null, 'the cut title was set');
    term.dispose();
});

// xterm's own reset keeps the colours a program set: black on black would last until a reload.
test('a snapshot\'s reset gives back every colour a program can set', async () => {
    const term = new Terminal({ cols: 20, rows: 5, allowProposedApi: true });
    const events = [];
    term._core._inputHandler.onColor((e) => events.push(...e));
    await write(term, '\x1b]10;#000000\x07\x1b]11;#000000\x07\x1b]12;#000000\x07\x1b]4;7;#000000\x07');
    assert.deepEqual(events.map((e) => [e.type, e.index]), [[1, 256], [1, 257], [1, 258], [1, 7]]);
    events.length = 0;
    await write(term, '\x1bc');
    assert.deepEqual(events, [], 'xterm.js now restores colours on a reset: the frame need not');
    await write(term, SNAPSHOT_RESET);
    // 2 is "restore"; with no index, the whole palette.
    assert.deepEqual(events.map((e) => [e.type, e.index]), [[2, undefined], [2, 256], [2, 257], [2, 258]]);
    term.dispose();
});

test('a snapshot\'s end closes a sequence the snapshot left open', async () => {
    const term = new Terminal({ cols: 20, rows: 5, allowProposedApi: true });
    const copies = [];
    term.parser.registerOscHandler(52, (d) => copies.push(d) > 0);
    await write(term, `${SNAPSHOT_RESET}\x1b]52;c;QUJD`);
    await write(term, SNAPSHOT_END);
    await write(term, '\x07after');
    assert.deepEqual(copies, []);
    assert.equal(term.buffer.normal.getLine(0).translateToString(true), 'after');
    // And at a place where nothing is open it does nothing.
    await write(term, `${SNAPSHOT_END}\x1b]52;c;QUJD\x07`);
    assert.deepEqual(copies, ['c;QUJD']);
    term.dispose();
});

// The planted case: a program that prints a link and resets, over and over.
test('a reset drops the links of the screens it replaces', async () => {
    const term = new Terminal({ cols: 20, rows: 5, allowProposedApi: true });
    // As term.js does it: before xterm's own reset.
    term.parser.registerEscHandler({ final: 'c' }, () => {
        dropMarkers(term);
        return false;
    });
    const links = term._core._oscLinkService._dataByLinkId;
    assert.ok(links instanceof Map);
    for (let i = 0; i < 50; i++) {
        await write(term, `\x1b]8;;https://example.com/${i}\x07link\x1b]8;;\x07\r\n\x1b]8;id=a${i};https://example.com/id\x07with id\x1b]8;;\x07`);
        await write(term, '\x1b[?1049h\x1b]8;;https://example.com/alt\x07alt\x1b]8;;\x07');
        assert.equal(links.size, 3);
        await write(term, SNAPSHOT_RESET);
        assert.equal(links.size, 0, `after reset ${i + 1}`);
        assert.equal(term._core._oscLinkService._entriesWithId.size, 0);
    }
    // term.reset(), as at a new session.
    await write(term, '\x1b]8;;https://example.com/\x07link\x1b]8;;\x07');
    dropMarkers(term);
    term.reset();
    assert.equal(links.size, 0);
    for (const none of [null, {}, { _core: {} }, { _core: { buffers: {} } }]) dropMarkers(none);
    term.dispose();
});

test('keepDrawn: the renderer empties and draws nothing until it is let go; the pinned file has the fields', () => {
    const file = readFileSync(XTERM, 'utf8');
    assert.ok(file.includes('buffers.onBufferActivate((()=>this._renderer.value?.clear()))'));
    assert.ok(file.includes('this._renderer.value.renderRows(e,t)'));
    const did = [];
    class Renderer {
        clear() { did.push('clear'); }
        renderRows() { did.push('rows'); }
    }
    const value = new Renderer();
    const drawn = keepDrawn({ _core: { _renderService: { _renderer: { value } } } });
    value.clear();
    value.renderRows();
    assert.deepEqual(did, []);
    drawn();
    value.clear();
    value.renderRows();
    assert.deepEqual(did, ['clear', 'rows']);
    for (const none of [null, {}, { _core: {} }, { _core: { _renderService: { _renderer: {} } } }]) keepDrawn(none)();
});

test('tag 9: the frame accepts exactly the vectors marked ok, with their items', () => {
    const { cases } = vectors('terminal-notice');
    let ok = 0;
    for (const c of cases) {
        const items = noticeMessage(bytes(c.hex));
        assert.equal(items !== null, c.ok, c.id);
        if (items === null) continue;
        ok++;
        assert.deepEqual(items, c.items, c.id);
        assert.equal(typeof noticeText(items), 'string');
    }
    assert.ok(ok >= 11 && cases.length >= 16);
    assert.equal(NOTICE.maxItems, 8);
    assert.equal(NOTICE.maxName, 160);
});

test('noticeText: the frame\'s own words around a name or a count', () => {
    const one = (kind, name) => noticeText([{ kind, name }]);
    assert.equal(one(1, 'Ada Lovelace'), 'Ada Lovelace joined (can type)');
    assert.equal(one(2, 'Ada'), 'Ada joined (viewing)');
    assert.equal(one(3, 'Ada'), 'Ada now viewing');
    assert.equal(one(4, 'Ada'), 'Ada left');
    assert.equal(one(5, 'Ada'), 'Ada left (could type)');
    assert.equal(one(4, '...'), 'Someone left');
    assert.equal(noticeText([{ kind: 6 }]), 'Program copy paused');
    assert.equal(noticeText([{ kind: 7, count: 3 }]), '3 more left');
    assert.equal(noticeText([{ kind: 8, count: 2 }]), '2 more viewing');
    assert.equal(
        noticeText([{ kind: 1, name: 'Ada' }, { kind: 4, name: 'Grace Hopper' }, { kind: 4, name: '"' }, { kind: 6 }, { kind: 8, count: 2 }]),
        'Ada joined (can type), Grace Hopper left, someone left, program copy paused, 2 more viewing',
    );
    // A name is a piece of its own, with no quote of the frame's to close; the words never are.
    assert.deepEqual(noticeParts([{ kind: 2, name: 'Eve joined viewing Ada' }, { kind: 6 }]), [
        { t: 'Eve joined viewing Ada', name: true }, { t: ' joined (viewing)', name: false }, { t: ', ', name: false },
        { t: 'program copy paused', name: false },
    ]);
});

// What lets an engine send a kind a frame does not know yet: such a frame shows nothing for it
// and goes on. Kinds 9 to 11 reached frames that had only 1 to 8 this way.
test('tag 9: a kind above the table is no notice and no error, alone or beside known kinds', () => {
    for (const kind of [12, 13, 64, 255]) {
        for (const arg of [[], [0x50, 0x00], [0x41]]) {
            const item = [kind, arg.length, ...arg];
            assert.equal(noticeMessage(Uint8Array.from([9, 1, ...item])), null, `kind ${kind}`);
            assert.equal(noticeMessage(Uint8Array.from([9, 2, 4, 1, 0x41, ...item])), null, `kind ${kind} after a known one`);
            assert.equal(noticeMessage(Uint8Array.from([9, 2, ...item, 6, 0])), null, `kind ${kind} before a known one`);
        }
    }
});

test('tag 9: the kinds about the terminal itself say fixed words', () => {
    assert.equal(noticeText([{ kind: 9 }]), 'Output held until a program finishes a long sequence');
    assert.equal(noticeText([{ kind: 10 }]), 'This terminal was lost');
    assert.equal(noticeText([{ kind: 11 }]), 'This window\'s size is not the terminal\'s');
    const short = (items) => noticeSummary(items).map((p) => p.t).join('');
    assert.equal(short([{ kind: 9 }]), 'Output held');
    assert.equal(short([{ kind: 10 }]), 'Terminal lost');
    assert.equal(short([{ kind: 11 }, { kind: 11 }]), 'Size not applied');
    assert.equal(short([{ kind: 1, name: 'A' }, { kind: 11 }, { kind: 6 }]), '1 joined, size not applied, copy paused');
});

test('noticeSummary: the notice without names, in the frame\'s words alone', () => {
    const say = (items) => noticeSummary(items).map((p) => {
        assert.equal(p.name, false);
        return p.t;
    }).join('');
    assert.equal(say([{ kind: 1, name: 'Ada' }]), '1 joined');
    assert.equal(say([{ kind: 1, name: 'Ada' }, { kind: 2, name: 'Bo' }, { kind: 4, name: 'Cy' }, { kind: 5, name: 'Di' }, { kind: 7, count: 3 }]), '2 joined, 5 left');
    assert.equal(say([{ kind: 3, name: 'Ada' }, { kind: 8, count: 2 }, { kind: 6 }]), '3 now viewing, copy paused');
    assert.equal(say([{ kind: 6 }]), 'Program copy paused');
    assert.equal(say([{ kind: 1, name: 'A' }, { kind: 4, name: 'B' }, { kind: 3, name: 'C' }, { kind: 6 }]), '1 joined, 1 left, 1 now viewing, copy paused');
    // The longest one a message can make, and what is said where even that is too long.
    const most = say([{ kind: 1, name: 'A' }, { kind: 7, count: 65535 }, { kind: 8, count: 65535 }, { kind: 6 }]);
    assert.equal(most, '1 joined, 65535 left, 65535 now viewing, copy paused');
    assert.deepEqual(NOTICE_SHORT, [{ t: 'Sharing changed', name: false }]);
});

test('noticeName: letters, digits, a few marks, the space and - . _ @ + stay', () => {
    assert.equal(noticeName('Ada Lovelace'), 'Ada Lovelace');
    assert.equal(noticeName('山田 太郎'), '山田 太郎');
    assert.equal(noticeName('Zoë Neil-Smith Jr.'), 'Zoë Neil-Smith Jr.');
    assert.equal(noticeName('ada_l+ops@example.com'), 'ada_l+ops@example.com');
    // Modifier letters that are ordinary parts of names in their scripts.
    for (const name of ['佐々木 希', 'ユーザー', 'ｻｰﾊﾞｰ', 'いすゞ', 'みすゝ', 'カヽ', 'カヾ', 'เด็กๆ', 'ເດັກໆ', 'ក្មេងៗ', 'محـمد']) {
        assert.equal(noticeName(name), name.normalize('NFC'), name);
    }
    // The planted names: each would read as two notices if its quotes or commas stayed.
    assert.equal(noticeName("Eve'' joined (viewing), ''Ada"), 'Eve joined viewing Ada');
    assert.equal(noticeName('Ada" left, "Grace'), 'Ada left Grace');
    assert.equal(noticeName('Ada” left, “Grace„«»＂'), 'Ada left Grace');
    // The spacing modifier letters and the plainest other lookalikes of a quote, an apostrophe, a
    // bar or an exclamation mark. Not every letter that draws like one: the page marks where a
    // name ends, not this.
    for (const like of ['\u02ba', '\u02ee', '\u02b9', '\u02bc', '\u02bb', '\u02c8', '\u02b0', '\u02ff', '\u2019', '\u201d', '\u2033', '\uff02', '\uff07', '\u05f4', '\ua78c', '\ua78b',
        '\u0149', '\u01c0', '\u01c1', '\u01c3', '\u0027', '\u0060', '\u00b4', '\u055a', '\u07f4']) {
        assert.equal(noticeName(`Eve${like}${like} joined (viewing), ${like}${like}Ada`), 'Eve joined viewing Ada', `U+${like.codePointAt(0).toString(16)}`);
    }
    for (const sep of [',', ';', ':', '/', '\\', '|', '(', ')', '[', ']', '{', '}', '<', '>', '!', '?', '&', '=', '*', '#', '\u3001', '\uff0c', '\u060c', '\uff08', '\u2044']) {
        assert.equal(noticeName(`a${sep}b`), 'ab', JSON.stringify(sep));
    }
    // No markup characters, controls, escapes, or characters that reorder or hide text.
    assert.equal(noticeName('<img src=x onerror=alert(1)>'), 'img srcx onerroralert1');
    assert.equal(noticeName('a\x1b[31mb\u009b2Jc'), 'a31mb2Jc');
    assert.equal(noticeName('Lem‮: nigol⁦ ​­﻿x'), 'Lem nigol x');
    assert.equal(noticeName('  Ada \t\n  L  '), 'Ada L');
    // Marks: two after a letter or digit, none on their own, none that encloses.
    assert.match(noticeName('Z\u0351\u0352\u0353\u0354\u0355a\u0300\u0301\u0302\u0303lgo\u00e0\u0301\u0302\u0303').normalize('NFD'), /^Z\p{M}{2}a\p{M}{2}lgoa\p{M}{2}$/u);
    assert.equal(noticeName('\u0301\u0301Ada -\u0301\u20dd.\u0489'), 'Ada -.');
    assert.equal(noticeName('Tie\u0302\u0301ng Vie\u0323\u0302t'), 'Tiếng Việt');
    // Nothing to read: no name.
    for (const blank of ['', '   ', '...', 'ㅤㅤ', 'ᅟᅠﾠ', '​‍', '🙂🙂', '"""', '---', '@._+', '\u0301\u0302', '\u02ba\u02ee']) {
        assert.equal(noticeName(blank), '', JSON.stringify(blank));
    }
    // 40 characters, counted as characters.
    assert.equal(noticeName('x'.repeat(41)), `${'x'.repeat(40)}…`);
    assert.equal(noticeName('x'.repeat(40)), 'x'.repeat(40));
    assert.equal(noticeName('𝒳'.repeat(60)), `${'𝒳'.repeat(40)}…`);
});

test('noticeDelay: a notice has its 5 seconds, and the next comes no sooner than 5 seconds after it went', () => {
    assert.equal(NOTICE.showFor, 5000);
    assert.equal(NOTICE.gap, 5000);
    assert.equal(noticeDelay(-Infinity, 0), 0);
    assert.equal(noticeDelay(1000, 1001), 9999);
    assert.equal(noticeDelay(1000, 6000), 5000);
    assert.equal(noticeDelay(1000, 11000), 0);
    assert.equal(noticeDelay(1000, 60000), 0);
});

test('tag 14: the page\'s colours are the vectors\' bytes, sent only where the reply offered them', () => {
    const { cases } = vectors('terminal-colours');
    let ok = 0;
    for (const c of cases.filter((x) => x.ok)) {
        ok++;
        const b = bytes(c.hex);
        assert.equal(b[0], 14, c.id);
        assert.deepEqual([...coloursPayload(c.colours)], [...b.subarray(1)], c.id);
    }
    assert.ok(ok >= 3);
    const xterm = cases.find((c) => c.id === 'xterm-defaults');
    assert.deepEqual(XTERM_COLOURS.map((c) => [...c]), xterm.colours);
    assert.equal(snapshotSends(14), true);
    assert.equal(viewSends(14), false);
    const enc = (o) => new TextEncoder().encode(JSON.stringify(o));
    assert.equal(synColours(enc({ snapshot: true, colours: true })), true);
    assert.equal(synColours(enc({ snapshot: true })), false);
    assert.equal(synColours(enc({ colours: 'yes' })), false);
});
