// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mock, test } from 'node:test';
import { ADAPT, FLAG_DAT, FLAG_FIN, FLAG_MORE, FLAG_SYN, PROXY_MAX_STREAMS, ProxyRequests, RELAY_BURST, RELAY_RATE, RelayPace, StreamCredit, SWSP_CHUNK_SIZE, SocketBridge, SwspChannel, firstPage, keepPage, startLabelWorker } from '../connection.js';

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
    for (const n of [0, 1, SWSP_CHUNK_SIZE, 65527]) {
        const f = SwspChannel.createFrame(7, FLAG_DAT, new Uint8Array(n));
        assert.equal(f.byteLength, 8 + n);
        assert.equal(new DataView(f).getUint16(6, true), n);
    }
});

test('parseFrame takes a message as a frame exactly when the engine does', () => {
    const { frames } = JSON.parse(readFileSync(new URL('../../../../protocol/vectors/swsp-frame-v1.json', import.meta.url), 'utf8'));
    assert.ok(frames.length > 0);
    for (const { id, hex, zeros = 0, ok } of frames) {
        const f = SwspChannel.parseFrame(new Uint8Array([...Buffer.from(hex, 'hex'), ...new Uint8Array(zeros)]).buffer);
        assert.deepEqual(f && { stream_id: f.streamId, flags: f.flags, length: f.payload.byteLength }, ok ?? null, id);
    }
});

// With its 8-byte header a frame is one message, kept under 64 KiB whichever way a peer counts.
test('createFrame: a payload that would make a message of 64 KiB or more is refused, though the length field could say it', () => {
    for (const n of [65528, 65529, 65535]) {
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
    // full: true, or which frames are refused, as a function of the frame.
    const state = { full: false, tried: 0 };
    const c = channel({});
    const sent = [];
    c.dc.send = (b) => {
        const f = SwspChannel.parseFrame(b);
        state.tried++;
        if (typeof state.full === 'function' ? state.full(f) : state.full) throw new Error('OperationError');
        sent.push(f);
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

test('a window update the channel would not take is offered again, ever later, and said once', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const warn = t.mock.method(console, 'warn', () => {});
    const c = fillable();
    c.swsp.openCredit(1);
    c.state.full = true;
    c.swsp.onConsumed(1, 600 * 1024);
    assert.equal(c.state.tried, 1);
    // 250 ms, then twice as long each time, up to 4 s.
    const tries = [];
    for (let ms = 250; ms <= 16000; ms += 250) {
        t.mock.timers.tick(250);
        if (c.state.tried > 1 + tries.length) tries.push(ms);
    }
    assert.deepEqual(tries, [250, 750, 1750, 3750, 7750, 11750, 15750]);
    assert.equal(warn.mock.callCount(), 1, 'a line per attempt');
    c.state.full = false;
    t.mock.timers.tick(4000);
    assert.deepEqual(c.controls(), [{ type: 'window_update', stream_id: 1, max_bytes: 600 * 1024 + (1 << 20) }]);
    // Once: the update that went is not owed again.
    const tried = c.state.tried;
    t.mock.timers.tick(60000);
    assert.equal(c.state.tried, tried);
});

test('a stream reset the open channel would not take ends the session: the device must hear of a stream\'s end', () => {
    const c = fillable();
    c.swsp.openCredit(1);
    c.state.full = true;
    c.swsp.resetStream(1, 'cancelled', 'x');
    assert.deepEqual(c.failed, [c.dc]);
    assert.equal(c.swsp.credit.size, 0);
    // One that goes ends nothing more, and with no channel there is nothing to end.
    const d = fillable();
    d.swsp.openCredit(1);
    d.swsp.resetStream(1, 'cancelled', 'x');
    assert.deepEqual(d.controls(), [{ type: 'stream_reset', stream_id: 1, code: 'cancelled', message: 'x' }]);
    d.swsp.detach();
    d.swsp.version = 4;
    d.swsp.resetStream(2, 'cancelled', 'x');
    assert.deepEqual(d.failed, []);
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
// What a request is told about its wait in the queue is kept apart from its answer.
function port() {
    const posted = [];
    const progress = [];
    return { posted, progress, postMessage: (m) => (m.type === 'proxy_queued' || m.type === 'proxy_begun' ? progress : posted).push(m), onmessage: null };
}
const get = (over = {}) => ({ method: 'GET', url: 'https://a.example/x', headers: {}, hasBody: false, attributed: false, ...over });
// Each header value may be 8192 bytes; together they pass one frame.
const manyHeaders = (bytes) => Object.fromEntries(Array.from({ length: Math.ceil(bytes / 8000) }, (_, i) => [`x-h${i}`, 'v'.repeat(8000)]));

test('a request that comes before the new session is agreed is held, and goes out once it is', () => {
    const sent = [];
    const swsp = new SwspChannel();
    swsp.attach({ readyState: 'open', bufferedAmount: 0, send: (f) => sent.push(f) });
    const r = requests(swsp);
    r.start(get(), port());
    assert.equal(sent.length, 0, 'sent before the session was agreed');
    swsp.version = 4;
    r.resume();
    assert.equal(sent.length, 1);
});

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

const dataOnly = (f) => f.streamId !== 0;
const resets = (c) => c.controls().filter((m) => m.type === 'stream_reset').map((m) => m.stream_id);

test('an upload chunk the channel would not take ends that upload: the device is sent a reset, or the session ends', async () => {
    for (const [full, wire, failed] of [[dataOnly, [1], 0], [true, [], 1]]) {
        const c = fillable();
        const r = requests(c.swsp);
        const p = port();
        r.start(get({ hasBody: true, method: 'POST', contentLength: 6 }), p);
        assert.equal(c.sent.length, 1);
        c.state.full = full;
        p.onmessage({ data: { type: 'upload_chunk', data: new Uint8Array(3) } });
        await tick();
        await tick();
        assert.deepEqual(p.posted, [{ type: 'proxy_error', message: 'Upload stopped by device' }]);
        assert.equal(r.pending.size, 0);
        assert.equal(c.swsp.credit.size, 0);
        assert.deepEqual(resets(c), wire, 'resets on the wire');
        assert.deepEqual(c.failed, failed ? [c.dc] : [], 'the session');
    }
});

// The SYNs on the wire, as [stream, path].
const syns = (c) => c.sent.filter((f) => f.streamId !== 0 && (f.flags & FLAG_SYN))
    .map((f) => [f.streamId, JSON.parse(new TextDecoder().decode(f.payload)).pathname]);
const answer = (r, streamId) => r.onFrame({ streamId, flags: FLAG_SYN | FLAG_FIN, payload: new TextEncoder().encode('{"status":200}').buffer });
// No worker here to keep alive.
const quiet = (r) => Object.assign(r, { keepWorkerAlive() {} });
// A burst of n GETs, /0 to /n-1, each with its own port.
function burst(r, n, over = {}) {
    return Array.from({ length: n }, (_, i) => {
        const p = port();
        r.start(get({ url: `https://a.example/${i}`, ...over }), p);
        return p;
    });
}

test('a burst of requests holds at most PROXY_MAX_STREAMS streams, and the rest go in order as streams end', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const c = fillable();
    const r = quiet(requests(c.swsp));
    const ports = burst(r, PROXY_MAX_STREAMS + 5);
    assert.equal(syns(c).length, PROXY_MAX_STREAMS);
    assert.equal(r.queue.length, 5);
    // An answer frees a slot, and so does an error: each lets the next waiting one go.
    answer(r, syns(c)[3][0]);
    r.onReset(syns(c)[7][0], 'not found', 'not_found');
    assert.deepEqual(syns(c).slice(PROXY_MAX_STREAMS).map(([, p]) => p), [`/${PROXY_MAX_STREAMS}`, `/${PROXY_MAX_STREAMS + 1}`]);
    assert.deepEqual(ports[3].posted.map((m) => m.type), ['proxy_headers', 'proxy_end']);
    assert.deepEqual(ports[7].posted, [{ type: 'proxy_error', message: 'not found' }]);
    // A request that waits is told it waits, and told when it goes: the worker's deadline counts
    // only from then.
    assert.deepEqual(ports[0].progress, []);
    assert.deepEqual(ports[PROXY_MAX_STREAMS].progress.map((m) => m.type), ['proxy_queued', 'proxy_begun']);
    // Nothing queued has been answered or refused: it waits, with no deadline of its own.
    t.mock.timers.tick(60_000);
    assert.deepEqual(ports.slice(PROXY_MAX_STREAMS + 2).map((p) => p.posted), [[], [], []]);
    for (const [id] of syns(c)) if (r.has(id)) answer(r, id);
    assert.equal(syns(c).length, PROXY_MAX_STREAMS + 5);
    assert.deepEqual(syns(c).map(([, p]) => p), Array.from({ length: PROXY_MAX_STREAMS + 5 }, (_, i) => `/${i}`));
    assert.equal(r.pending.size, 0);
});

test('a request the page gives up on while queued leaves the queue and never takes a stream', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const c = fillable();
    const r = quiet(requests(c.swsp));
    const ports = burst(r, PROXY_MAX_STREAMS + 2);
    ports[PROXY_MAX_STREAMS].onmessage({ data: { type: 'proxy_cancel' } });
    assert.equal(r.queue.length, 1);
    answer(r, syns(c)[0][0]);
    assert.deepEqual(syns(c).at(-1)[1], `/${PROXY_MAX_STREAMS + 1}`);
    assert.equal(syns(c).some(([, p]) => p === `/${PROXY_MAX_STREAMS}`), false);
    assert.equal(r.queue.length, 0);
});

test('an upload queued keeps its body until its stream opens, then sends it in order', async () => {
    const c = fillable();
    const r = quiet(requests(c.swsp));
    burst(r, PROXY_MAX_STREAMS);
    const p = port();
    r.start(get({ method: 'POST', hasBody: true, contentLength: 3, url: 'https://a.example/up' }), p);
    p.onmessage({ data: { type: 'upload_chunk', data: new Uint8Array([1, 2, 3]) } });
    p.onmessage({ data: { type: 'upload_end' } });
    assert.equal(syns(c).length, PROXY_MAX_STREAMS);
    answer(r, syns(c)[0][0]);
    const [id, path] = syns(c).at(-1);
    assert.equal(path, '/up');
    for (let i = 0; i < 5; i++) await tick();
    const body = c.sent.filter((f) => f.streamId === id && !(f.flags & FLAG_SYN));
    assert.deepEqual(body.map((f) => [f.flags, [...new Uint8Array(f.payload)]]), [[FLAG_DAT, [1, 2, 3]], [FLAG_FIN, []]]);
    // Its timers are the requests' own: not left to hold the run open.
    r.failAll('done');
});

test('a GET the engine refused busy goes again, first, once one of ours ends; an upload refused busy fails', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const c = fillable();
    const r = quiet(requests(c.swsp));
    const ports = burst(r, 4);
    const up = port();
    r.start(get({ method: 'POST', hasBody: true, contentLength: 3, url: 'https://a.example/up' }), up);
    const [[a], [b], , , [u]] = syns(c);
    r.onReset(u, 'busy', 'busy');
    assert.deepEqual(up.posted, [{ type: 'proxy_error', message: 'busy' }], 'the upload fails');
    r.onReset(b, 'busy', 'busy');
    assert.deepEqual(ports[1].posted, [], 'the GET does not');
    const [later] = burst(r, 1, { url: 'https://a.example/later' });
    // It waits for one of ours to end, not for a timer, then goes before what came after it.
    const before = syns(c).length;
    t.mock.timers.tick(1000);
    assert.equal(syns(c).length, before);
    assert.equal(r.limit, 3, 'what the engine took');
    // An answer frees its slot and raises the limit by one: two go, the refused one first.
    answer(r, a);
    assert.deepEqual(syns(c).slice(before).map(([, p]) => p), ['/1', '/later']);
    answer(r, syns(c).at(-2)[0]);
    assert.deepEqual(ports[1].posted.map((m) => m.type), ['proxy_headers', 'proxy_end']);
    assert.deepEqual(later.posted, []);
});

test('a GET refused busy with none of ours open goes again after a pause', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const c = fillable();
    const r = quiet(requests(c.swsp));
    const [p] = burst(r, 1);
    r.onReset(syns(c)[0][0], 'busy', 'busy');
    assert.equal(syns(c).length, 1);
    t.mock.timers.tick(250);
    assert.deepEqual(syns(c).map(([, x]) => x), ['/0', '/0']);
    answer(r, syns(c)[1][0]);
    assert.deepEqual(p.posted.map((m) => m.type), ['proxy_headers', 'proxy_end']);
});

test('a busy reset after the answer began is an error, not a retry', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const c = fillable();
    const r = quiet(requests(c.swsp));
    const [p] = burst(r, 1);
    const id = syns(c)[0][0];
    r.onFrame({ streamId: id, flags: FLAG_SYN, payload: new TextEncoder().encode('{"status":200}').buffer });
    r.onReset(id, 'busy', 'busy');
    assert.deepEqual(p.posted.map((m) => m.type), ['proxy_headers', 'proxy_error']);
    assert.equal(syns(c).length, 1);
});

test('the end of the session fails the queued requests too', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const c = fillable();
    const r = quiet(requests(c.swsp));
    const ports = burst(r, PROXY_MAX_STREAMS + 2);
    r.failAll('Connection lost');
    for (const p of ports) assert.deepEqual(p.posted, [{ type: 'proxy_error', message: 'Connection lost' }]);
    assert.equal(r.queue.length, 0);
    assert.equal(r.pending.size, 0);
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
    c.state.full = dataOnly;
    s.b.send({ type: 'ws_send', streamId: 1, isText: true, data: 'a'.repeat(3 * SWSP_CHUNK_SIZE) });
    await tick();
    c.state.full = false;
    assert.deepEqual(s.posted.filter((m) => m.type === 'ws_closed').map((m) => [m.streamId, m.code]), [[1, 1011]]);
    assert.deepEqual(resets(c), [1], 'resets on the wire');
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

test('a WebSocket message refused with the reset refused too ends the session', async () => {
    const c = fillable();
    const s = sockets(c.swsp);
    await s.b.open(wsOpen, s.page);
    c.state.full = true;
    s.b.send({ type: 'ws_send', streamId: 1, isText: true, data: 'a'.repeat(3 * SWSP_CHUNK_SIZE) });
    await tick();
    assert.deepEqual(resets(c), []);
    assert.deepEqual(c.failed, [c.dc]);
});

// The page's ws.send(big); ws.close(): the socket is gone here at once, and the device still has
// to hear that its stream is over.
test('a WebSocket closed behind a message the channel would not take: the device is sent a reset, or the session ends', async () => {
    for (const [full, wire, failed] of [[dataOnly, [1], 0], [true, [], 1]]) {
        const c = fillable();
        const s = sockets(c.swsp);
        await s.b.open(wsOpen, s.page);
        c.state.full = full;
        s.b.send({ type: 'ws_send', streamId: 1, isText: true, data: 'a'.repeat(3 * SWSP_CHUNK_SIZE) });
        s.b.close({ type: 'ws_close', streamId: 1, code: 1000, reason: '' });
        await tick();
        await tick();
        assert.deepEqual(s.posted.filter((m) => m.type === 'ws_closed').map((m) => [m.streamId, m.code]), [[1, 1000]]);
        assert.equal(c.swsp.credit.size, 0);
        assert.deepEqual(resets(c), wire, 'resets on the wire');
        assert.deepEqual(c.failed, failed ? [c.dc] : [], 'the session');
    }
});

test('a WebSocket whose closing FIN alone the channel would not take: the same', async () => {
    for (const [full, wire, failed] of [[dataOnly, [1], 0], [true, [], 1]]) {
        const c = fillable();
        const s = sockets(c.swsp);
        await s.b.open(wsOpen, s.page);
        c.state.full = full;
        s.b.close({ type: 'ws_close', streamId: 1, code: 1000, reason: '' });
        await tick();
        await tick();
        assert.deepEqual(resets(c), wire, 'resets on the wire');
        assert.deepEqual(c.failed, failed ? [c.dc] : [], 'the session');
        assert.equal(c.swsp.credit.size, 0);
    }
    // A close that goes is a FIN and nothing else.
    const c = fillable();
    const s = sockets(c.swsp);
    await s.b.open(wsOpen, s.page);
    s.b.close({ type: 'ws_close', streamId: 1, code: 1000, reason: '' });
    await tick();
    assert.deepEqual(c.sent.map((f) => [f.streamId, f.flags]), [[1, FLAG_SYN], [1, FLAG_FIN]]);
    assert.deepEqual(c.failed, []);
});

// A sender with more to send than it is granted, a link of so many bytes a millisecond each way
// after a delay, and a page that parses so many bytes a millisecond, a millisecond at a time.
// What comes out: what the page parsed in the last second, and how far behind the sender it was
// on average over that second, in milliseconds of its own rate.
function flow({ adaptive = true, link, delay, parse, ms, stall = null, frame = 0 }) {
    let t = 0;
    const c = new StreamCredit(adaptive, () => t);
    let sendLimit = 1 << 20;
    let sent = 0;
    let queued = 0;
    let parsed = 0;
    const wire = [];
    const grants = [];
    const late = [];
    // With frame, the sender sends whole frames only, and stops at the first that does not fit.
    let linkBudget = 0;
    for (t = 0; t < ms; t++) {
        while (grants.length > 0 && grants[0].at <= t) sendLimit = Math.max(sendLimit, grants.shift().max);
        if (frame > 0) {
            linkBudget = Math.min(linkBudget + link, Math.max(link, frame));
            while (linkBudget >= frame && sent + frame <= sendLimit) {
                sent += frame;
                linkBudget -= frame;
                wire.push({ at: t + delay, bytes: frame });
            }
        } else {
            const n = Math.min(link, sendLimit - sent);
            if (n > 0) {
                sent += n;
                wire.push({ at: t + delay, bytes: n });
            }
        }
        while (wire.length > 0 && wire[0].at <= t) {
            const w = wire.shift();
            c.arrived(w.bytes, 1);
            queued += w.bytes;
        }
        const p = stall !== null && t >= stall[0] && t < stall[1] ? 0 : Math.min(queued, parse);
        if (p > 0) {
            queued -= p;
            parsed += p;
            const max = c.consume(p);
            if (max) grants.push({ at: t + delay, max });
        }
        if (t >= ms - 1000) late.push({ parsed, behind: sent - parsed });
    }
    const rate = (late[late.length - 1].parsed - late[0].parsed) / 1000;
    const behind = late.reduce((a, x) => a + x.behind, 0) / late.length;
    return { rate, behindMs: behind / Math.min(link, parse), window: c.window };
}

test('an adaptive window: a page slower than its link is kept at its own pace, about one lag behind, not a megabyte', () => {
    // 8.5 MiB/s of parsing on a link far faster, as a browser on the direct path.
    const r = flow({ link: 100000, delay: 1, parse: 8900, ms: 5000 });
    assert.ok(r.rate >= 0.97 * 8900, `parsed ${r.rate} bytes a ms of 8900`);
    assert.ok(r.behindMs <= 2.5 * ADAPT.lagMs, `${r.behindMs} ms behind`);
    const fixed = flow({ adaptive: false, link: 100000, delay: 1, parse: 8900, ms: 5000 });
    assert.ok(fixed.behindMs > 1.5 * r.behindMs, `a fixed window is ${fixed.behindMs} ms behind, the adaptive ${r.behindMs}`);
});

for (const rtt of [80, 150]) {
    test(`an adaptive window over a relay of ${rtt} ms: the link stays full, and what waits is about two round trips`, () => {
        // 2 MiB/s, the page far faster.
        const r = flow({ link: 2100, delay: rtt / 2, parse: 50000, ms: 15000 });
        assert.ok(r.rate >= 0.95 * 2100, `parsed ${r.rate} bytes a ms of 2100`);
        assert.ok(r.behindMs <= 3 * rtt, `${r.behindMs} ms behind at a round trip of ${rtt} ms`);
        assert.ok(r.window < ADAPT.max, `the window stood at its most (${r.window})`);
    });
}

test('a sender that stops at the first frame that does not fit is never left waiting for a grant', () => {
    for (const frame of [8193, 32776]) {
        const direct = flow({ link: 100000, delay: 1, parse: 8900, ms: 4000, frame });
        assert.ok(direct.rate >= 0.9 * 8900, `frames of ${frame}: parsed ${direct.rate} bytes a ms of 8900`);
        const relay = flow({ link: 2100, delay: 50, parse: 50000, ms: 15000, frame });
        assert.ok(relay.rate >= 0.9 * 2100, `frames of ${frame} over a relay: parsed ${relay.rate} bytes a ms of 2100`);
    }
});

test('an adaptive window grows back after the page stalled', () => {
    const before = flow({ link: 100000, delay: 1, parse: 8900, ms: 3000 });
    // Five seconds of nothing parsed, then two of parsing as before.
    const r = flow({ link: 100000, delay: 1, parse: 8900, ms: 9000, stall: [2000, 7000] });
    assert.ok(r.rate >= 0.97 * before.rate, `after the stall it parsed ${r.rate} bytes a ms, before it ${before.rate}`);
    assert.ok(r.window >= ADAPT.min && r.window <= ADAPT.max);
});

test('a grant is whole bytes, whatever was consumed: the engine refuses one that is not', () => {
    let t = 0;
    const c = new StreamCredit(true, () => t);
    c.arrived(1 << 20, 1);
    for (t = 0; t < 3000; t += 7) {
        c.arrived(13107, 1);
        const max = c.consume(13107.2);
        if (max) assert.ok(Number.isInteger(max), `granted ${max}`);
    }
});

test('a probe whose grant finds the sender with nothing to send is no round trip', () => {
    let t = 0;
    const c = new StreamCredit(true, () => t);
    // Everything granted has come and is parsed: the probe's grant goes out.
    c.arrived(1 << 20, 1);
    assert.ok(c.consume(1 << 20) > 0);
    // Some seconds later a keystroke's echo comes.
    t = 5000;
    c.arrived(10, 1);
    assert.equal(c.rtt, 0, `an idle sender was taken for a round trip of ${c.rtt} ms`);
    // Bytes the old grant let through are no answer to the probe either.
    const d = new StreamCredit(true, () => t);
    d.arrived((1 << 20) - 100, 1);
    t += 1;
    assert.ok(d.consume((1 << 20) - 100) > 0);
    t += 2;
    d.arrived(100, 1);
    assert.equal(d.rtt, 0, `bytes of the old grant were taken for a round trip of ${d.rtt} ms`);
    t += 150;
    d.arrived(1000, 1);
    assert.equal(d.rtt, 152);
});

test('a window that is not adaptive is the protocol\'s: a megabyte, granted again each half of it', () => {
    const c = new StreamCredit();
    assert.equal(c.consume((1 << 19) - 1), 0);
    assert.equal(c.consume(1), (1 << 19) + (1 << 20));
    // An adaptive one never grants lower than it granted: a grant cannot be taken back.
    let t = 0;
    const a = new StreamCredit(true, () => t);
    a.arrived(1 << 20, 1);
    for (t = 0; t < 3000; t += 10) {
        const max = a.consume(1000);
        assert.ok(max === 0 || max >= 1 << 20, `granted ${max}`);
    }
});

test('a request that comes while the channel is not open waits, sending nothing, and goes in order once resumed', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const c = fillable();
    c.dc.readyState = 'connecting';
    const r = quiet(requests(c.swsp));
    const ports = burst(r, 2);
    // A resume while it still reads not open changes nothing.
    r.resume();
    assert.deepEqual(c.sent, []);
    assert.deepEqual(ports.map((p) => p.posted), [[], []]);
    c.dc.readyState = 'open';
    r.resume();
    assert.deepEqual(syns(c).map(([, p]) => p), ['/0', '/1']);
    // Its refusal timer went with it (the request's own deadline is longer).
    t.mock.timers.tick(10_000);
    assert.deepEqual(ports.map((p) => p.posted), [[], []]);
});

test('requests resumed past the stream cap are told they wait, as when the channel was open', () => {
    const c = fillable();
    c.dc.readyState = 'connecting';
    const r = quiet(requests(c.swsp));
    const ports = burst(r, PROXY_MAX_STREAMS + 2);
    c.dc.readyState = 'open';
    r.resume();
    assert.equal(syns(c).length, PROXY_MAX_STREAMS);
    assert.deepEqual(ports[0].progress, []);
    assert.deepEqual(ports.slice(PROXY_MAX_STREAMS).map((p) => p.progress.map((m) => m.type)), [['proxy_queued'], ['proxy_queued']]);
    answer(r, syns(c)[0][0]);
    assert.deepEqual(ports[PROXY_MAX_STREAMS].progress.map((m) => m.type), ['proxy_queued', 'proxy_begun']);
    // Its timers are the requests' own: not left to hold the run open.
    r.failAll('done');
});

test('a waiting request is refused if the channel does not open within its wait, and a cancelled one is forgotten', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const c = fillable();
    c.dc.readyState = 'connecting';
    const r = quiet(requests(c.swsp));
    const [kept, cancelled] = burst(r, 2);
    cancelled.onmessage({ data: { type: 'proxy_cancel' } });
    t.mock.timers.tick(9_999);
    assert.deepEqual(kept.posted, []);
    t.mock.timers.tick(1);
    assert.deepEqual(kept.posted, [{ type: 'proxy_error', message: 'Data channel not open' }]);
    assert.deepEqual(cancelled.posted, []);
    c.dc.readyState = 'open';
    r.resume();
    assert.deepEqual(c.sent, []);
});

test('a request the frame would refuse is refused at once, open channel or not', () => {
    const c = fillable();
    c.dc.readyState = 'connecting';
    const r = quiet(requests(c.swsp));
    const p = port();
    r.start(get({ url: 'https://b.example/x' }), p);
    assert.deepEqual(p.posted, [{ type: 'proxy_error', message: 'Refused request' }]);
    assert.equal(r.held.length, 0);
});

// A browser whose first registration hangs, and the storage two frames of one origin share.
function hungBrowser(t) {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    t.mock.method(console, 'warn', () => {});
    const asked = [];
    let registration;
    const kept = new Map();
    const globals = {
        localStorage: { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v), removeItem: (k) => kept.delete(k) },
        navigator: { serviceWorker: {
            register() {
                registration ??= { active: null, update: async () => {}, unregister: async () => { registration = undefined; return true; } };
                const reg = registration;
                return new Promise((resolve, reject) => asked.push({
                    up() { reg.active = {}; resolve(reg); },
                    fail() { registration = undefined; reject(new TypeError('no worker')); },
                }));
            },
            getRegistration: async () => registration,
            getRegistrations: async () => (registration ? [registration] : []),
            ready: Promise.resolve(),
        } },
    };
    for (const [k, value] of Object.entries(globals)) {
        const was = Object.getOwnPropertyDescriptor(globalThis, k);
        Object.defineProperty(globalThis, k, { value, configurable: true });
        t.after(() => (was ? Object.defineProperty(globalThis, k, was) : delete globalThis[k]));
    }
    const pass = async (ms) => {
        for (let i = 0; i < ms; i += 100) {
            t.mock.timers.tick(100);
            for (let n = 0; n < 10; n++) await Promise.resolve();
        }
    };
    return { asked, pass, kept };
}

test('a worker whose registration hangs is registered again once that one ended, not behind it', async (t) => {
    const b = hungBrowser(t);
    const started = startLabelWorker();
    await b.pass(50_000);
    assert.equal(b.asked.length, 1, 'asked for while the first is pending');
    b.asked[0].fail();
    await b.pass(100);
    assert.equal(b.asked.length, 2);
    b.asked[1].up();
    assert.ok((await started).active);
    assert.equal(b.kept.size, 0);
});

test("a registration that comes up late is used, not dropped", async (t) => {
    const b = hungBrowser(t);
    const started = startLabelWorker();
    await b.pass(20_000);
    b.asked[0].up();
    assert.ok((await started).active);
    assert.equal(b.asked.length, 1);
});

test('a reloaded frame asks for no worker while the registration of the frame before it is pending', async (t) => {
    const b = hungBrowser(t);
    void startLabelWorker().catch(() => {});
    await b.pass(5_000);
    const second = startLabelWorker();
    await b.pass(40_000);
    assert.equal(b.asked.length, 1);
    b.asked[0].up();
    await b.pass(200);
    assert.equal(b.asked.length, 2, 'asked for once the other is up');
    b.asked[1].up();
    assert.ok((await second).active);
});

test('a registration with no worker in it and none pending holds nobody up', async (t) => {
    const b = hungBrowser(t);
    void startLabelWorker().catch(() => {});
    await b.pass(100);
    b.kept.clear();
    void startLabelWorker().catch(() => {});
    await b.pass(100);
    assert.equal(b.asked.length, 2);
});

// The engine's test holds these two numbers to the relay's rate.
test('a relayed connection sends its burst and then its rate, whether or not the tab is shown', () => {
    for (const hidden of [false, true]) {
        let now = 5000;
        const pace = new RelayPace(() => now, () => hidden);
        const sent = [];
        while (sent.length < 200) {
            const wait = pace.take(SWSP_CHUNK_SIZE);
            // A hidden tab's timer fires at the next whole second.
            if (wait > 0) now = hidden ? Math.ceil((now + wait) / 1000) * 1000 : now + wait;
            sent.push(now);
        }
        const most = Math.max(...sent.map((at) => sent.filter((x) => x >= at && x < at + 1000).length)) * SWSP_CHUNK_SIZE;
        const rate = sent.length * SWSP_CHUNK_SIZE / (sent.at(-1) - 5000) * 1000;
        assert.ok(most <= RELAY_RATE + RELAY_BURST, `hidden ${hidden}: ${most} bytes in one second`);
        assert.ok(rate > 0.9 * RELAY_RATE, `hidden ${hidden}: ${rate} bytes a second`);
    }
});

test('only a relayed connection paces what it sends, and a stream ended meanwhile sends nothing', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const c = channel();
    c.swsp.relayPace = new RelayPace(() => 1000, () => false);
    c.swsp.openCredit(1);
    const half = new Uint8Array(RELAY_BURST / 2);
    for (let i = 0; i < 4; i++) assert.equal(await c.swsp.sendOnStream(1, FLAG_DAT, half), true);
    assert.equal(c.sent.length, 4);

    c.swsp.relayed = true;
    assert.equal(await c.swsp.sendOnStream(1, FLAG_DAT, half), true);
    const waits = c.swsp.sendOnStream(1, FLAG_DAT, new Uint8Array(3 * SWSP_CHUNK_SIZE));
    for (let i = 0; i < 5; i++) await null;
    assert.equal(c.sent.length, 5);
    c.swsp.dropCredit(1);
    t.mock.timers.tick(1000);
    assert.equal(await waits, false);
    assert.equal(c.sent.length, 5);
});

const APP = `https://a${'b'.repeat(20)}.u.lem.test`;
const KEY = 'AAAAAAAAAAAAAAAAAAAAAA';

function withStorage(t, over = {}) {
    const m = new Map();
    globalThis.sessionStorage = { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v), ...over };
    t.after(() => { delete globalThis.sessionStorage; });
    return m;
}

test('firstPage: the page kept under the key init names, unless the user chose one', (t) => {
    withStorage(t);
    keepPage(KEY, '/a?b=1#c#d');
    assert.equal(firstPage({ page_key: KEY }, APP), '/a?b=1#c#d');
    assert.equal(firstPage({ page_key: KEY, path: '/chosen', hash: '#x' }, APP), '/chosen#x');
    assert.equal(firstPage({ page_key: KEY, path: '/a/../b' }, APP), '/', 'a chosen page that is refused brought back the kept one');
    assert.equal(firstPage({ page_key: 'BBBBBBBBBBBBBBBBBBBBBA' }, APP), '/');
});

test('firstPage: an init without a key, as from a tab shell, keeps nothing and opens as before', (t) => {
    const m = withStorage(t);
    keepPage(undefined, '/a');
    assert.equal(m.size, 0);
    assert.equal(firstPage({}, APP), '/');
    assert.equal(firstPage({ path: '/a' }, APP), '/a');
});

test('firstPage: what is kept is held to the first path’s rule', (t) => {
    withStorage(t);
    for (const bad of ['https://evil.test/', '//evil.test/', '/\\evil.test/', 'javascript:alert(1)', '', 'a', '#c', '/a/../b', '/a b', '/%zz', '/__bb/start',
        `/${'a'.repeat(2048)}`, `/a#${'c'.repeat(512)}`]) {
        keepPage(KEY, bad);
        assert.equal(firstPage({ page_key: KEY }, APP), '/', bad.slice(0, 40));
    }
});

test('firstPage: storage that refuses opens the front page', (t) => {
    const refuse = () => { throw new Error('refused'); };
    withStorage(t, { getItem: refuse, setItem: refuse });
    keepPage(KEY, '/a');
    assert.equal(firstPage({ page_key: KEY }, APP), '/');
});
