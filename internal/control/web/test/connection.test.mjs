// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FLAG_DAT, FLAG_FIN, FLAG_MORE, FLAG_SYN, ProxyRequests, SWSP_CHUNK_SIZE, SocketBridge, SwspChannel } from '../connection.js';

const tick = () => new Promise((r) => setTimeout(r, 0));

function channel({ version = 4, readyState = 'open', send } = {}) {
    const sent = [];
    const dc = { readyState, send: send ?? ((b) => sent.push(SwspChannel.parseFrame(b))), close() { this.readyState = 'closed'; } };
    const swsp = new SwspChannel();
    swsp.attach(dc);
    swsp.version = version;
    const failed = [];
    swsp.onSendFailed = (d) => failed.push(d);
    return { swsp, dc, sent, failed };
}

test('createFrame: the length field is the payload length, up to what it can hold', () => {
    for (const n of [0, 1, SWSP_CHUNK_SIZE, 65528]) {
        const f = SwspChannel.createFrame(7, FLAG_DAT, new Uint8Array(n));
        assert.equal(f.byteLength, 8 + n);
        assert.equal(new DataView(f).getUint16(6, true), n);
    }
});

// With its 8-byte header a frame is one message, and a peer may take none over 64 KiB.
test('createFrame: a payload that would make a message over 64 KiB is refused, though the length field could say it', () => {
    for (const n of [65529, 65530, 65535]) {
        assert.throws(() => SwspChannel.createFrame(7, FLAG_DAT, new Uint8Array(n)), RangeError, `${n} bytes`);
    }
});

test('createFrame: a payload the length field cannot hold is refused, never written wrapped', () => {
    for (const n of [65536, 65537, 70 * 1024, 2 * 1024 * 1024]) {
        assert.throws(() => SwspChannel.createFrame(7, FLAG_DAT, new Uint8Array(n)), RangeError, `${n} bytes`);
    }
    assert.throws(() => SwspChannel.createFrame(7, FLAG_SYN, 'é'.repeat(32768)), RangeError, 'a string is measured encoded');
    assert.throws(() => SwspChannel.createFrame(7, FLAG_DAT, new ArrayBuffer(65536)), RangeError);
});

test('a send on a channel that is not open is reported, once per send, and throws nothing', async () => {
    for (const state of ['closing', 'closed', 'connecting']) {
        const c = channel({
            readyState: state,
            send() { throw new Error("Failed to execute 'send' on 'RTCDataChannel': RTCDataChannel.readyState is not 'open'"); },
        });
        assert.equal(c.swsp.send(1, FLAG_SYN, '{}'), false, state);
        assert.deepEqual(c.failed, [c.dc], state);
        assert.equal(c.swsp.sendControl({ type: 'window_update', stream_id: 1, max_bytes: 9 }), false, state);
        c.swsp.openCredit(1);
        assert.equal(await c.swsp.sendOnStream(1, FLAG_DAT, new Uint8Array(3)), false, state);
        assert.equal(c.failed.length, 3, state);
    }
});

// A full send buffer: the browser throws, and the channel is as open as before.
test('a send the open channel refuses did not go, and is no sign the channel is gone', async () => {
    const c = channel({ send() { throw new Error('OperationError'); } });
    assert.equal(c.swsp.send(1, FLAG_SYN, '{}'), false);
    assert.equal(c.swsp.sendControl({ type: 'x' }), false);
    c.swsp.openCredit(1);
    assert.equal(await c.swsp.sendOnStream(1, FLAG_DAT, new Uint8Array(3)), false);
    assert.deepEqual(c.failed, []);
});

test('a send that finds the channel gone as it throws is reported', () => {
    const c = channel({ send() { this.readyState = 'closed'; throw new Error('InvalidStateError'); } });
    assert.equal(c.swsp.send(1, FLAG_SYN, '{}'), false);
    assert.deepEqual(c.failed, [c.dc]);
});

test('a send with no channel attached goes nowhere and reports nothing', async () => {
    const c = channel();
    c.swsp.detach();
    assert.equal(c.swsp.send(1, FLAG_SYN, '{}'), false);
    assert.equal(c.swsp.sendControl({ type: 'x' }), false);
    assert.equal(await c.swsp.sendOnStream(1, FLAG_DAT, new Uint8Array(3)), false);
    assert.deepEqual(c.failed, []);
});

test('a send that goes says so', () => {
    const c = channel();
    assert.equal(c.swsp.send(1, FLAG_SYN, '{}'), true);
    assert.equal(c.swsp.sendControl({ type: 'x' }), true);
    assert.equal(c.sent.length, 2);
    assert.deepEqual(c.failed, []);
});

test('queueOnStream: an event of many frames that waits for credit goes whole before the event queued behind it', async () => {
    const c = channel();
    const stream = {};
    c.swsp.openCredit(1);
    const piece = (fill) => new Uint8Array(SWSP_CHUNK_SIZE).fill(fill);
    // 100 pieces overrun the 1 MiB window after 64.
    const first = Array.from({ length: 100 }, (_, i) => [FLAG_DAT, piece(i)]);
    c.swsp.queueOnStream(stream, 1, first);
    const done = c.swsp.queueOnStream(stream, 1, [[FLAG_DAT, new Uint8Array([200, 201])]]);
    await tick();
    assert.equal(c.sent.length, 64, 'what the window lets through');
    c.swsp.raiseSendLimit(1, 4 << 20);
    await done;
    assert.equal(c.sent.length, 101);
    c.sent.slice(0, 100).forEach((f, i) => {
        assert.equal(f.payload.byteLength, SWSP_CHUNK_SIZE);
        assert.equal(new Uint8Array(f.payload)[0], i, `frame ${i}`);
    });
    assert.deepEqual([...new Uint8Array(c.sent[100].payload)], [200, 201]);
});

// A channel that takes frames until `full` says otherwise, staying open throughout.
function fillable() {
    const state = { full: false };
    const c = channel({});
    const sent = [];
    c.dc.send = (b) => {
        if (state.full) throw new Error('OperationError');
        sent.push(SwspChannel.parseFrame(b));
    };
    const controls = () => sent.filter((f) => f.streamId === 0).map((f) => JSON.parse(new TextDecoder().decode(f.payload)));
    return { ...c, sent, state, controls };
}

test('queueOnStream: after a frame the channel would not take, nothing queued behind it goes', async () => {
    const c = fillable();
    const stream = {};
    c.swsp.openCredit(1);
    assert.equal(await c.swsp.queueOnStream(stream, 1, [[FLAG_DAT, new Uint8Array([1])]]), true);
    c.state.full = true;
    const cut = c.swsp.queueOnStream(stream, 1, [[FLAG_DAT | FLAG_MORE, new Uint8Array([2])], [FLAG_DAT, new Uint8Array([3])]]);
    assert.equal(await cut, false);
    c.state.full = false;
    assert.equal(await c.swsp.queueOnStream(stream, 1, [[FLAG_DAT, new Uint8Array([4])]]), false);
    assert.deepEqual(c.sent.map((f) => [...new Uint8Array(f.payload)]), [[1]]);
    assert.deepEqual(c.failed, []);
});

test('a window update the channel would not take is offered again, so the device is not left at its limit', async () => {
    const c = fillable();
    c.swsp.openCredit(1);
    c.state.full = true;
    c.swsp.onConsumed(1, 600 * 1024);
    assert.deepEqual(c.controls(), []);
    c.state.full = false;
    await new Promise((r) => setTimeout(r, 400));
    assert.deepEqual(c.controls(), [{ type: 'window_update', stream_id: 1, max_bytes: 600 * 1024 + (1 << 20) }]);
    // Once: the update that went is not owed again.
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(c.controls().length, 1);
});

globalThis.location = { origin: 'https://a.example' };
globalThis.UPLOAD_CREDIT = 1 << 20;

// ProxyRequests keeps an interval for its whole life: not this test's.
function requests(swsp) {
    const real = globalThis.setInterval;
    globalThis.setInterval = () => 0;
    try {
        return new ProxyRequests(swsp, { resource: () => 'app_x', upstreamOrigin: () => 'http://127.0.0.1:8080' }, false);
    } finally {
        globalThis.setInterval = real;
    }
}
function port() {
    const posted = [];
    return { posted, postMessage: (m) => posted.push(m), onmessage: null };
}
const get = (over = {}) => ({ method: 'GET', url: 'https://a.example/x', headers: {}, hasBody: false, attributed: false, ...over });
// Each header value may be 8192 bytes; together they pass one frame.
const manyHeaders = (bytes) => Object.fromEntries(Array.from({ length: Math.ceil(bytes / 8000) }, (_, i) => [`x-h${i}`, 'v'.repeat(8000)]));

test('an HTTP request whose SYN is more than one frame holds is refused, and nothing of it is sent or kept', () => {
    for (const hasBody of [false, true]) {
        const c = fillable();
        const r = requests(c.swsp);
        const p = port();
        r.start(get({ headers: manyHeaders(70 * 1024), hasBody, method: hasBody ? 'POST' : 'GET', contentLength: 3 }), p);
        assert.deepEqual(p.posted, [{ type: 'proxy_error', message: 'Request headers too large' }], `body ${hasBody}`);
        assert.equal(r.pending.size, 0);
        assert.equal(c.swsp.credit.size, 0);
        assert.deepEqual(c.sent, []);
        assert.deepEqual(c.failed, []);
    }
});

test('an HTTP request whose SYN fits the length field but not a 64 KiB message is refused the same way', () => {
    const c = fillable();
    const r = requests(c.swsp);
    const p = port();
    // Sized so the SYN's JSON is 65,532 bytes.
    const base = JSON.stringify({ type: 'http', resource: 'app_x', method: 'GET', pathname: '/x', headers: manyHeaders(60000) }).length;
    const headers = { ...manyHeaders(60000), 'x-pad': 'p'.repeat(65532 - base - ',"x-pad":""'.length) };
    assert.equal(JSON.stringify({ type: 'http', resource: 'app_x', method: 'GET', pathname: '/x', headers }).length, 65532);
    r.start(get({ headers }), p);
    assert.deepEqual(p.posted, [{ type: 'proxy_error', message: 'Request headers too large' }]);
    assert.equal(r.pending.size, 0);
    assert.deepEqual(c.sent, []);
});

test('an HTTP request whose SYN the channel does not take is answered and forgotten there, with no session to end it', async () => {
    for (const hasBody of [false, true]) {
        const c = fillable();
        c.state.full = true;
        const r = requests(c.swsp);
        const p = port();
        r.start(get({ hasBody, method: hasBody ? 'POST' : 'GET', contentLength: 3 }), p);
        assert.deepEqual(p.posted, [{ type: 'proxy_error', message: 'Connection lost' }], `body ${hasBody}`);
        assert.equal(r.pending.size, 0, 'the pending entry');
        assert.equal(c.swsp.credit.size, 0, 'the credit');
        assert.deepEqual(c.failed, []);
    }
});

test('an upload chunk the channel would not take ends that upload and resets its stream', async () => {
    const c = fillable();
    const r = requests(c.swsp);
    const p = port();
    r.start(get({ hasBody: true, method: 'POST', contentLength: 6 }), p);
    assert.equal(c.sent.length, 1);
    c.state.full = true;
    p.onmessage({ data: { type: 'upload_chunk', data: new Uint8Array(3) } });
    await tick();
    await tick();
    assert.deepEqual(p.posted, [{ type: 'proxy_error', message: 'Upload stopped by device' }]);
    assert.equal(r.pending.size, 0);
    assert.equal(c.swsp.credit.size, 0);
    assert.deepEqual(c.failed, []);
});

function sockets(swsp, cookies = '') {
    const posted = [];
    const page = { postMessage: (m, origin) => posted.push({ ...m, origin }) };
    const b = new SocketBridge(swsp, { resource: () => 'app_x', cookies: async () => cookies }, false);
    return { b, page, posted, types: () => posted.map((m) => m.type) };
}
const wsOpen = { type: 'ws_open', openId: 5, pathname: '/ws', protocols: [] };

test('a WebSocket whose SYN is more than one frame holds is refused: assigned, then closed 1006, nothing kept', async () => {
    // The second: a SYN of 65,532 bytes, which the length field could say and a 64 KiB message cannot hold.
    const bare = JSON.stringify({ type: 'websocket', resource: 'app_x', pathname: '/ws', headers: { origin: 'https://a.example', cookie: '' } }).length;
    for (const bytes of [70 * 1024, 65532 - bare]) {
        const c = fillable();
        const s = sockets(c.swsp, 'c'.repeat(bytes));
        await s.b.open(wsOpen, s.page);
        assert.deepEqual(s.posted, [
            { type: 'ws_assign', openId: 5, streamId: 1, origin: 'https://a.example' },
            { type: 'ws_closed', streamId: 1, code: 1006, reason: '', origin: 'https://a.example' },
        ], `${bytes} bytes of cookies`);
        assert.equal(s.b.streams.size, 0);
        assert.equal(c.swsp.credit.size, 0);
        assert.deepEqual(c.sent, []);
        assert.deepEqual(c.failed, []);
    }
});

test('a WebSocket whose SYN the channel does not take is refused the same way, not left connecting', async () => {
    const c = fillable();
    c.state.full = true;
    const s = sockets(c.swsp);
    await s.b.open(wsOpen, s.page);
    assert.deepEqual(s.types(), ['ws_assign', 'ws_closed']);
    assert.equal(s.posted[1].code, 1006);
    assert.equal(s.b.streams.size, 0);
    assert.equal(c.swsp.credit.size, 0);
    assert.deepEqual(c.failed, []);
});

test('a WebSocket message the channel would not take closes that socket and resets its stream; the others go on', async () => {
    const c = fillable();
    const s = sockets(c.swsp);
    await s.b.open(wsOpen, s.page);
    await s.b.open({ ...wsOpen, openId: 6 }, s.page);
    c.state.full = true;
    s.b.send({ type: 'ws_send', streamId: 1, isText: true, data: 'a'.repeat(3 * SWSP_CHUNK_SIZE) });
    await tick();
    c.state.full = false;
    await tick();
    assert.deepEqual(s.posted.filter((m) => m.type === 'ws_closed').map((m) => [m.streamId, m.code]), [[1, 1011]]);
    assert.deepEqual([...s.b.streams.keys()], [2]);
    assert.deepEqual([...c.swsp.credit.keys()], [2]);
    assert.deepEqual(c.failed, []);
    // Nothing more of the cut message, and the other socket still sends.
    s.b.send({ type: 'ws_send', streamId: 1, isText: true, data: 'late' });
    s.b.send({ type: 'ws_send', streamId: 2, isText: true, data: 'hi' });
    await tick();
    const data = c.sent.filter((f) => f.streamId !== 0 && !(f.flags & FLAG_SYN) && !(f.flags & FLAG_FIN));
    assert.deepEqual(data.map((f) => f.streamId), [2]);
});
