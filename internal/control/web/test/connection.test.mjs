// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FLAG_DAT, FLAG_SYN, SWSP_CHUNK_SIZE, SwspChannel } from '../connection.js';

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
    for (const n of [0, 1, SWSP_CHUNK_SIZE, 65535]) {
        const f = SwspChannel.createFrame(7, FLAG_DAT, new Uint8Array(n));
        assert.equal(f.byteLength, 8 + n);
        assert.equal(new DataView(f).getUint16(6, true), n);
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

test('a send the channel refuses though it says open is reported the same way', () => {
    const c = channel({ send() { throw new Error('OperationError'); } });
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
