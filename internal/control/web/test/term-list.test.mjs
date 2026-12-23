// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { childOf, folderNote, homeShort, parentOf, sortedEntries } from '../folder.js';
import { FolderLister, LIST, filesChoices, listDoc, listFailure, paneSize, synList, whenText } from '../term.js';
import { FLAG_FIN, FLAG_SYN } from '../connection.js';

const enc = (v) => new TextEncoder().encode(typeof v === 'string' ? v : JSON.stringify(v));
const doc = (entries, more = false, unnamed = 0) => ({ path: '/home/u/dev', home: '/home/u', entries, more, unnamed });
const file = (name, size = 1, kind = 'file') => ({ name, kind, size, mtime: 1765000000 });

class FakeChannel {
    constructor() {
        this.next = 1;
        this.sent = [];
        this.resets = [];
        this.onSend = () => {};
    }
    newStreamId() { return this.next++; }
    openCredit() {}
    dropCredit() {}
    onArrived() {}
    send(id, flags, payload) {
        this.sent.push({ id, flags, payload });
        this.onSend(id, flags);
        return true;
    }
    resetStream(id, code) { this.resets.push({ id, code }); }
}

test('the engine offers listings only beside reads', () => {
    assert.equal(synList(enc({ files: true, read: true, list: true })), true);
    assert.equal(synList(enc({ files: true, list: true })), false);
    assert.equal(synList(enc({ list: true })), false);
    assert.equal(synList(enc({ files: true, read: true })), false);
    assert.equal(synList(new Uint8Array(0)), false);
});

test('a listing is checked again: a name that is not one plain step is left out and counted', () => {
    const v = listDoc(JSON.stringify(doc([file('ok.txt'), file('../x'), file('a/b'), file('.'), file('..'), file(''),
        file('evil‮txt.sh'), file('a\x1b[31m'), file('a\nrm'), file('a\tb'), file('x�'), file('d', 0, 'dir')], false, 2)));
    assert.deepEqual(v.entries.map((e) => e.name), ['ok.txt', 'd']);
    assert.equal(v.unnamed, 2 + 10);
    // Anything not of the shape is no listing at all.
    for (const bad of [
        'nope', 'null', '[]',
        JSON.stringify({ ...doc([]), path: 'rel' }),
        JSON.stringify({ ...doc([]), path: '/a‮' }),
        JSON.stringify({ ...doc([]), more: 'yes' }),
        JSON.stringify({ ...doc([]), unnamed: -1 }),
        JSON.stringify(doc([{ ...file('a'), kind: 'socket' }])),
        JSON.stringify(doc([{ ...file('a'), size: -1 }])),
        JSON.stringify(doc([{ ...file('a'), mtime: 1.5 }])),
        JSON.stringify(doc([{ name: 1, kind: 'file', size: 0, mtime: 0 }])),
        JSON.stringify(doc(Array.from({ length: LIST.maxEntries + 1 }, (_, i) => file(`f${i}`)))),
    ]) assert.equal(listDoc(bad), null, bad.slice(0, 80));
});

test('what is kept of the panel is read back, and anything else is the default', () => {
    const none = { hidden: false, dock: { medium: false, wide: false } };
    for (const bad of [null, '', 'nope', 'null', '[]', '{"hidden":"yes","dock":1}']) assert.deepEqual(filesChoices(bad), none);
    assert.deepEqual(filesChoices('{"hidden":true,"dock":{"wide":true}}'), { hidden: true, dock: { medium: false, wide: true } });
    assert.deepEqual([599, 600, 999, 1000].map(paneSize), [null, 'medium', 'medium', 'wide']);
});

test('folders first, then names as a person reads them', () => {
    const got = sortedEntries([file('f10'), file('B'), file('src', 0, 'dir'), file('f2'), file('a'), file('.env'), file('Docs', 0, 'dir')]);
    assert.deepEqual(got.map((e) => e.name), ['Docs', 'src', '.env', 'a', 'B', 'f2', 'f10']);
});

test('up and down a path', () => {
    assert.equal(parentOf('/'), null);
    assert.equal(parentOf('/home'), '/');
    assert.equal(parentOf('/home/u/dev'), '/home/u');
    assert.equal(parentOf('relative'), null);
    assert.equal(childOf('/', 'etc'), '/etc');
    assert.equal(childOf('/home/u', 'dev'), '/home/u/dev');
});

test('a time this year shows the hour, one before it the year', () => {
    const now = new Date(2026, 11, 18, 12, 0).getTime();
    assert.equal(whenText(new Date(2026, 11, 1, 9, 5).getTime() / 1000, now), 'Dec 1 09:05');
    assert.equal(whenText(new Date(2025, 2, 7, 9, 5).getTime() / 1000, now), 'Mar 7, 2025');
});

test('a refusal says what to do', () => {
    assert.equal(listFailure('permission_denied'), 'No permission to read this folder');
    assert.equal(listFailure('not_found'), 'No such folder');
    assert.equal(listFailure('whatever'), 'The folder could not be read');
});

test('a listing opens its own stream and comes whole across several DATs', async () => {
    const ch = new FakeChannel();
    const l = new FolderLister({ resource: () => 'trm_x' });
    const text = JSON.stringify(doc([file('a.txt', 3), file('src', 0, 'dir')]));
    ch.onSend = (id) => queueMicrotask(() => {
        l.onFrame({ streamId: id, flags: FLAG_SYN, payload: new Uint8Array(0) });
        l.onFrame({ streamId: id, flags: 0, payload: enc(text.slice(0, 20)) });
        l.onFrame({ streamId: id, flags: 0, payload: enc(text.slice(20)) });
        l.onFrame({ streamId: id, flags: FLAG_FIN, payload: new Uint8Array(0) });
    });
    const v = await l.list(ch).done;
    assert.deepEqual(JSON.parse(ch.sent[0].payload), { type: 'list', resource: 'trm_x' });
    assert.deepEqual(v.entries.map((e) => e.name), ['a.txt', 'src']);
    assert.equal(l.owns(1), false);
    l.list(ch, '~');
    assert.deepEqual(JSON.parse(ch.sent[1].payload), { type: 'list', resource: 'trm_x', path: '~' });
});

test('past the bound, or not a listing, is none: the stream is reset', async () => {
    const ch = new FakeChannel();
    const l = new FolderLister({ resource: () => 'trm_x' });
    ch.onSend = (id) => queueMicrotask(() => {
        l.onFrame({ streamId: id, flags: FLAG_SYN, payload: new Uint8Array(0) });
        l.onFrame({ streamId: id, flags: 0, payload: new Uint8Array(LIST.maxBytes) });
        l.onFrame({ streamId: id, flags: 0, payload: new Uint8Array(1) });
    });
    await assert.rejects(l.list(ch).done, (e) => e.code === 'unavailable');
    assert.equal(ch.resets.length, 1);
    ch.onSend = (id) => queueMicrotask(() => {
        l.onFrame({ streamId: id, flags: FLAG_SYN, payload: enc('{}') });
    });
    await assert.rejects(l.list(ch).done, (e) => e.code === 'unavailable');
    ch.onSend = (id) => queueMicrotask(() => {
        l.onFrame({ streamId: id, flags: FLAG_SYN, payload: new Uint8Array(0) });
        l.onFrame({ streamId: id, flags: FLAG_FIN, payload: enc('{"path":1}') });
    });
    await assert.rejects(l.list(ch).done, (e) => e.code === 'unavailable');
});

test('a refused listing says why; a cancelled one tells the engine; the session ending ends all', async () => {
    const ch = new FakeChannel();
    const l = new FolderLister({ resource: () => 'trm_x' });
    const a = l.list(ch, '/root');
    l.onReset(a.id, 'permission_denied');
    await assert.rejects(a.done, (e) => e.code === 'permission_denied');
    const b = l.list(ch);
    l.cancel(b.id);
    await assert.rejects(b.done, (e) => e.code === 'cancelled');
    assert.deepEqual(ch.resets.map((r) => r.id), [b.id]);
    const c = l.list(ch);
    l.endAll();
    await assert.rejects(c.done, (e) => e.code === 'disconnected');
});

test('what is not in sight of a folder is said', () => {
    const of = (n, more = false, unnamed = 0) => ({ entries: Array.from({ length: n }, (_, i) => file(`f${i}`)), more, unnamed });
    assert.equal(folderNote(of(0), 0), 'Empty folder');
    assert.equal(folderNote(of(2), 0), 'Only hidden files');
    assert.equal(folderNote(of(2), 2, 0), 'Nothing matches');
    assert.equal(folderNote(of(2), 2), '');
    assert.equal(folderNote(of(2000, true, 1), 2000), 'Showing the first 2,000: use the terminal for the rest. 1 name cannot be shown');
});
