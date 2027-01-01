// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import assert from 'node:assert/strict';
import { homeShort } from '../folder.js';
import { quotePath } from '../paths.js';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import {
    FILES, FileSender, droppedFiles, fileFailure, insertedPath, noFilesNote, pastedPicture, synFiles, synFilesRestart,
    synFolderChecked, typeablePath, typedPaths,
} from '../term.js';
import { FLAG_FIN, FLAG_SYN, SWSP_CHUNK_SIZE } from '../connection.js';

const enc = (v) => new TextEncoder().encode(JSON.stringify(v));

test('a path is typed as one shell word: bare when nothing in it is special, else single-quoted', () => {
    assert.equal(quotePath('/home/u/.lem/pasted/paste-20261217-101010.png'), '/home/u/.lem/pasted/paste-20261217-101010.png');
    assert.equal(quotePath('/home/u/My Shots/a b.png'), `'/home/u/My Shots/a b.png'`);
    assert.equal(quotePath(`/tmp/it's $(rm -rf ~) \`x\`;|&*?`), `'/tmp/it'\\''s $(rm -rf ~) \`x\`;|&*?'`);
    assert.equal(quotePath('/tmp/日本.txt'), `'/tmp/日本.txt'`);
});

test('a path that could act as a key or hide what it is is never typed', () => {
    assert.ok(typeablePath('/home/u/a b.png'));
    for (const p of ['relative.png', '/a\nb', '/a\rb', '/a\x1b[201~b', '/a\x7fb', '/a\x9bb', '/a\u202eb', '/a\u2028b', '/a\u200bb', '', null]) {
        assert.equal(typeablePath(p), false, JSON.stringify(p));
    }
    assert.equal(typedPaths(['/a/x.png', '/a/y z.png']), `/a/x.png '/a/y z.png' `);
    assert.equal(typedPaths(['/a/x.png', '/a/\nrm']), null);
});

// Names planted to run something, or to be read as an option or an assignment.
const PLANTED = [`it's $(touch pwned).txt`, '$(touch pwned)', '`touch pwned`', `'; touch pwned; '`, `x\\'; touch pwned; '`, 'a\\',
    '"; touch pwned; "', '-rf', '--help', '; touch pwned', '& touch pwned', '| sh', '> pwned', 'PATH=x', '=ls', '~', '~root', '!!', '#x',
    '*', '{a,b}', '%1', ' lead', 'trail ', 'it\'s', '日本.txt'];

test('a name inserted is one word of itself to a shell, whatever it holds', () => {
    for (const name of PLANTED) {
        for (const [path, folder, want] of [[`/w/${name}`, '/w', name], [`/w/${name}/f`, '/w', `${name}/f`], [`/w/${name}`, '/other', `/w/${name}`],
            [`/w/${name}`, null, `/w/${name}`], [`/${name}`, '/', name]]) {
            const typed = insertedPath(path, folder);
            assert.ok(!/[\x00-\x1f]/.test(typed) && !typed.startsWith('-') && !typed.startsWith(`'-`), typed);
            const out = execFileSync('sh', ['-c', `set -- ${typed}\nprintf '%s|' "$#" "$@"`], { encoding: 'utf8' });
            assert.ok([`1|${want}|`, `1|./${want}|`].includes(out), `${typed} was read as ${out}`);
        }
    }
});

test('a backslash and a quote stay outside the quotes, where fish reads them as sh does', () => {
    assert.equal(quotePath(`/x\\'; rm`), `'/x'\\\\''\\''; rm'`);
    assert.equal(quotePath('/a!b'), `'/a'\\!'b'`);
});

test('Insert path is relative under the folder, whole elsewhere, and never an option or an assignment', () => {
    assert.equal(insertedPath('/w/src/app.ts', '/w'), 'src/app.ts ');
    assert.equal(insertedPath('/w2/app.ts', '/w'), '/w2/app.ts ');
    assert.equal(insertedPath('/w/app.ts', null), '/w/app.ts ');
    assert.equal(insertedPath('/w/-rf', '/w'), './-rf ');
    assert.equal(insertedPath('/w/PATH=x', '/w'), './PATH=x ');
    for (const name of ['a\nrm', 'a\rrm', 'a\tb', 'a\x1b[201~rm', 'a\x03', 'a\u202eb']) assert.equal(insertedPath(`/w/${name}`, '/w'), null);
});

test('only a paste without text is a picture', () => {
    const file = { name: 'image.png' };
    const cd = (text, items) => ({ getData: () => text, items });
    const picture = { kind: 'file', type: 'image/png', getAsFile: () => file };
    assert.equal(pastedPicture(cd('', [picture])), file);
    assert.equal(pastedPicture(cd('some text', [picture])), null);
    assert.equal(pastedPicture(cd('', [{ kind: 'file', type: 'application/pdf', getAsFile: () => file }])), null);
    assert.equal(pastedPicture(cd('', [{ kind: 'string', type: 'text/html', getAsFile: () => null }])), null);
    assert.equal(pastedPicture(null), null);
});

test('a drop gives its files and leaves out its folders', () => {
    const f = (name, dir = false) => ({ kind: 'file', webkitGetAsEntry: () => ({ isDirectory: dir }), getAsFile: () => ({ name }) });
    const { files, folders } = droppedFiles({ items: [f('a.txt'), f('src', true), f('b.txt'), { kind: 'string' }] });
    assert.deepEqual(files.map((x) => x.name), ['a.txt', 'b.txt']);
    assert.equal(folders, 1);
});

test('where a drop goes, as the user knows it', () => {
    assert.equal(homeShort('/home/u/dev/api', '/home/u'), '~/dev/api');
    assert.equal(homeShort('/home/u', '/home/u'), '~');
    assert.equal(homeShort('/home/user2/x', '/home/u'), '/home/user2/x');
    assert.equal(homeShort('/srv', '/'), '/srv');
});

test('only a reply that says files offers them', () => {
    assert.equal(synFiles(enc({ files: true })), true);
    for (const p of [enc({}), enc({ files: 'true' }), new Uint8Array(0), new TextEncoder().encode('{')]) assert.equal(synFiles(p), false);
});

test('a failure says what happened', () => {
    assert.equal(fileFailure('permission_denied', 'a', 0), 'No permission to write in this folder');
    assert.equal(fileFailure('disconnected', 'a.zip', 0.643), 'The connection dropped at 64%: a.zip was not sent');
    assert.equal(fileFailure('folder_changed', 'a', 0), "The terminal's folder changed: drop again");
});

// A channel as connection.js's SwspChannel looks to the sender.
class FakeChannel {
    constructor() {
        this.next = 1;
        this.sent = [];
        this.resets = [];
        this.bufferedAmount = 0;
        this.open = true;
        this.onSend = () => {};
    }
    newStreamId() { return this.next++; }
    openCredit() {}
    dropCredit() {}
    onArrived() {}
    send(id, flags, payload) {
        this.sent.push({ id, flags, payload: typeof payload === 'string' ? payload : new Uint8Array(payload) });
        this.onSend(id, flags);
        return true;
    }
    async sendOnStream(id, flags, payload) { return this.send(id, flags, payload); }
    resetStream(id, code) { this.resets.push({ id, code }); }
}

const blob = (n) => new Blob([new Uint8Array(n).fill(7)]);

test('a file goes on its own stream after the SYN is answered, and its path comes back', async () => {
    const ch = new FakeChannel();
    const fs = new FileSender({ resource: () => 'trm_01J0000000000000000000000A', sleep: async () => {} });
    ch.onSend = (id, flags) => {
        if (flags & FLAG_SYN) queueMicrotask(() => fs.onFrame({ streamId: id, flags: FLAG_SYN, payload: new Uint8Array(0) }));
        if (flags & FLAG_FIN) queueMicrotask(() => fs.onFrame({ streamId: id, flags: FLAG_FIN, payload: enc({ path: '/home/u/a.bin' }) }));
    };
    const file = new File([blob(SWSP_CHUNK_SIZE * 2 + 5)], 'a.bin');
    const progress = [];
    assert.equal(await fs.send(ch, file, 'here', '/home/u', (p) => progress.push(p)), '/home/u/a.bin');
    assert.deepEqual(JSON.parse(ch.sent[0].payload), { type: 'file', resource: 'trm_01J0000000000000000000000A', into: 'here', folder: '/home/u', name: 'a.bin', size: file.size });
    const dats = ch.sent.filter((s) => s.flags === 0);
    assert.deepEqual(dats.map((d) => d.payload.byteLength), [SWSP_CHUNK_SIZE, SWSP_CHUNK_SIZE, 5]);
    assert.equal(ch.sent.at(-1).flags, FLAG_FIN);
    assert.deepEqual(progress, [1]);
    assert.equal(fs.owns(1), false);
});

test('a refused file sends no bytes and says why', async () => {
    const ch = new FakeChannel();
    const fs = new FileSender({ resource: () => 'trm_x', sleep: async () => {} });
    ch.onSend = (id, flags) => {
        if (flags & FLAG_SYN) queueMicrotask(() => fs.onReset(id, 'permission_denied'));
    };
    await assert.rejects(fs.send(ch, new File([blob(10)], 'a'), 'here', '/home/u'), (e) => e.code === 'permission_denied');
    assert.equal(ch.sent.length, 1);
});

test('file bytes wait while the channel holds keys-first worth, and a session that ends stops them', async () => {
    const ch = new FakeChannel();
    let waits = 0;
    const fs = new FileSender({
        resource: () => 'trm_x',
        sleep: async () => {
            waits++;
            if (waits === 3) fs.endAll();
        },
    });
    ch.onSend = (id, flags) => {
        if (flags & FLAG_SYN) queueMicrotask(() => fs.onFrame({ streamId: id, flags: FLAG_SYN, payload: new Uint8Array(0) }));
    };
    ch.bufferedAmount = FILES.keysFirst + 1;
    await assert.rejects(fs.send(ch, new File([blob(100)], 'a'), 'here', '/home/u'), (e) => e.code === 'disconnected');
    assert.equal(waits, 3);
    assert.equal(ch.sent.filter((s) => s.flags === 0).length, 0, 'no byte went while the channel was full');
});

test('where a drop would go is asked on a stream of its own', async () => {
    const ch = new FakeChannel();
    const fs = new FileSender({ resource: () => 'trm_x' });
    ch.onSend = (id) => queueMicrotask(() => {
        fs.onFrame({ streamId: id, flags: FLAG_SYN, payload: new Uint8Array(0) });
        fs.onFrame({ streamId: id, flags: FLAG_FIN, payload: enc({ folder: '/home/u/dev', home: '/home/u' }) });
    });
    assert.deepEqual(await fs.folder(ch), { folder: '/home/u/dev', home: '/home/u', session: null });
    assert.deepEqual(JSON.parse(ch.sent[0].payload), { type: 'folder', resource: 'trm_x' });
});

test('a file for a session names it by its key, with the folder the engine said', async () => {
    const ch = new FakeChannel();
    const fs = new FileSender({ resource: () => 'trm_x', sleep: async () => {} });
    let end = { folder: '/home/u/web', home: '/home/u' };
    ch.onSend = (id) => queueMicrotask(() => fs.onFrame({ streamId: id, flags: FLAG_FIN, payload: enc(end) }));
    const at = await fs.folder(ch, 'fedcba9876543210');
    assert.deepEqual(at, { folder: '/home/u/web', home: '/home/u', session: 'fedcba9876543210' });
    assert.deepEqual(JSON.parse(ch.sent[0].payload), { type: 'folder', resource: 'trm_x', session: 'fedcba9876543210' });
    end = { path: '/home/u/web/a' };
    await fs.send(ch, new File([blob(1)], 'a'), 'here', at.folder, () => {}, null, at.session);
    assert.deepEqual(JSON.parse(ch.sent[1].payload), { type: 'file', resource: 'trm_x', into: 'here', session: 'fedcba9876543210', folder: '/home/u/web', name: 'a', size: 1 });
});

test('an engine that knows no session in a drop is asked for the terminal\'s folder; no other refusal is', async () => {
    const ch = new FakeChannel();
    const fs = new FileSender({ resource: () => 'trm_x' });
    let code = 'invalid_argument';
    ch.onSend = (id) => queueMicrotask(() => {
        if ('session' in JSON.parse(ch.sent.at(-1).payload)) fs.onReset(id, code);
        else fs.onFrame({ streamId: id, flags: FLAG_FIN, payload: enc({ folder: '/home/u/dev', home: '/home/u' }) });
    });
    assert.deepEqual(await fs.folder(ch, 'fedcba9876543210'), { folder: '/home/u/dev', home: '/home/u', session: null });
    for (code of ['not_found', 'unsupported', 'permission_denied']) {
        const n = ch.sent.length;
        await assert.rejects(fs.folder(ch, 'fedcba9876543210'), (e) => e.code === code);
        assert.equal(ch.sent.length, n + 1);
    }
});

test('a dropped file names the folder the user was shown, and a pasted picture none', async () => {
    const ch = new FakeChannel();
    const fs = new FileSender({ resource: () => 'trm_x', sleep: async () => {} });
    ch.onSend = (id, flags) => {
        if (flags & FLAG_SYN) queueMicrotask(() => fs.onReset(id, 'folder_changed'));
    };
    await assert.rejects(fs.send(ch, new File([blob(1)], 'a'), 'here', '/home/u/dev'), (e) => e.code === 'folder_changed');
    await assert.rejects(fs.send(ch, new File([blob(1)], 'a.png'), 'paste', '/home/u/dev'), (e) => e.code === 'folder_changed');
    assert.equal(JSON.parse(ch.sent[0].payload).folder, '/home/u/dev');
    assert.equal('folder' in JSON.parse(ch.sent[1].payload), false);
    assert.equal(ch.sent.length, 2, 'no bytes went for a refused file');
});

test('only an engine that says it checks the folder shown is sent one', async () => {
    assert.equal(synFolderChecked(enc({ files: true, folder_checked: true })), true);
    for (const v of [{ files: true }, { folder_checked: true }, { files: true, folder_checked: 'true' }]) assert.equal(synFolderChecked(enc(v)), false);
    const ch = new FakeChannel();
    const fs = new FileSender({ resource: () => 'trm_x', sleep: async () => {} });
    ch.onSend = (id, flags) => {
        if (flags & FLAG_SYN) queueMicrotask(() => fs.onReset(id, 'cancelled'));
    };
    // An engine from before: today's SYN, without the members it would refuse.
    await assert.rejects(fs.send(ch, new File([blob(1)], 'a'), 'here', null));
    await assert.rejects(fs.send(ch, new File([blob(1)], 'a'), 'here', null, () => {}, null, 'fedcba9876543210'));
    for (const { payload } of ch.sent) assert.deepEqual(JSON.parse(payload), { type: 'file', resource: 'trm_x', into: 'here', name: 'a', size: 1 });
    // An engine that checks it: the folder shown.
    await assert.rejects(fs.send(ch, new File([blob(1)], 'a'), 'here', '/home/u/dev'));
    assert.equal(JSON.parse(ch.sent.at(-1).payload).folder, '/home/u/dev');
});

test('files off behind an older terminal service point at lem status, not at an engine update', () => {
    assert.equal(synFilesRestart(enc({ files_restart: true })), true);
    for (const v of [{}, { files: true, files_restart: true }, { files_restart: 'true' }, null]) assert.equal(synFilesRestart(enc(v)), false);
    assert.equal(noFilesNote(true, true), "To browse files, update this machine's terminal service: lem status there says how");
    assert.equal(noFilesNote(true, false), 'Update Lem Engine on this machine to browse its files');
    assert.equal(noFilesNote(false, true), 'Files are not available here');
});
