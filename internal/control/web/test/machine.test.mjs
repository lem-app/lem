// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { FLAG_DAT, FLAG_SYN } from '../connection.js';
import { machineFrame } from '../machine.js';

const ROOT = new URL('../../../../', import.meta.url);
const origins = JSON.parse(readFileSync(new URL('protocol/vectors/origin-v1.json', ROOT), 'utf8'));
const CP = 'https://app.lem.test';
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };
const T1 = 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9T1';

const ID = origins.labels.find((l) => l.id === 'terminal');

function setup(ownTab = '') {
    const posted = [];
    const parent = { postMessage: (msg, origin) => posted.push({ msg, origin }) };
    let listener = null;
    const win = {
        location: { hostname: ID.host, port: '', protocol: 'https:', pathname: '/__bb/machine' },
        addEventListener: (type, fn) => { if (type === 'message') listener = fn; },
        parent, top: parent,
    };
    const frame = machineFrame({ win, rtc: {}, config: { cpOrigin: CP, suffix: origins.origin_suffix, port: '', build: '0123456789ab', ownTab } });
    const started = frame.start();
    const send = async (data, origin = CP) => {
        listener({ data, origin, source: parent, ports: [] });
        await settle();
    };
    return { frame, posted, send, started };
}
const INIT = { v: 1, t: 'init', kind: 'terminal', user_id: ID.user_id, machine_id: ID.machine_id, resource_id: ID.resource_id };

test('the page opens one kind of stream, only when asked, and never a terminal', async () => {
    const { frame, posted, send } = setup();
    await send(INIT);
    const sent = [];
    const swsp = {
        next: 1, newStreamId() { return this.next++; }, openCredit() {}, dropCredit() {}, onArrived() {}, resetStream() {},
        send: (id, flags, p) => { sent.push(JSON.parse(p)); return true; },
    };
    frame.hooks.onSession({ cid: 'c', swsp, mode: 'control' });
    assert.deepEqual(sent, []);
    await send({ v: 1, t: 'files' });
    await send({ v: 1, t: 'agent_push', endpoint: 'https://web.push.apple.com/a', p256dh: 'a', auth: 'b', key: 'c' });
    assert.deepEqual(sent, []);
    await send({ v: 1, t: 'sessions_ask', on: true });
    assert.deepEqual(sent, [{ type: 'sessions', resource: ID.resource_id, v: 1 }]);
    const b = new TextEncoder().encode(`{"sessions":[{"terminal":"${T1}","title":"a","folder":"/a","state":"idle","since":1}],"more":false}\n`);
    frame.hooks.onStreamFrame({ streamId: 1, flags: FLAG_SYN, payload: new ArrayBuffer(0) });
    frame.hooks.onStreamFrame({ streamId: 1, flags: FLAG_DAT, payload: b.buffer });
    const told = posted.filter((p) => p.msg.t === 'sessions');
    assert.deepEqual(told, [{ msg: { v: 1, t: 'sessions', s: 'list', sessions: [{ terminal: T1, title: 'a', folder: '/a', state: 'idle', since: 1 }], more: false }, origin: CP }]);
});

// Planted: own tabs are on, and a tab's shell plays the dashboard. It shows one resource, and is
// told nothing of a whole machine.
test('a tab\'s shell is no parent of the page', async () => {
    const shell = `https://t${ID.host.slice(1)}`;
    const { frame, posted, send } = setup('on');
    assert.deepEqual(posted.map((p) => p.origin), [CP]);
    await send(INIT, shell);
    assert.equal(frame.init, null);
});
