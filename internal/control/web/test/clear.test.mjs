// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import vm from 'node:vm';

const D = 'https://app.lem.test';
// Its imports are given as plain names; the wire's own checks have their tests.
const SRC = readFileSync(new URL('../clear.js', import.meta.url), 'utf8').replace(/^import .*;$/gm, '');

// Closed at the end, or the port of a worker that never answers keeps the test process alive.
const channels = [];
class KeptChannel extends MessageChannel {
    constructor() {
        super();
        channels.push(this);
    }
}
after(() => { for (const c of channels) c.port1.close(); });

/** The clear page's answer to a clear, with an app's worker that answers a wipe, stays silent or
 * cannot be asked, and a browser that names its workers or is too slow to. */
async function clear({ worker = null, leftover = [], slow = false } = {}) {
    const stored = new Set(['bitbang-cookies']);
    const listeners = {};
    let unregistered = false;
    const reg = worker && {
        active: {
            postMessage(msg, [port]) {
                if (worker === 'throws') throw new Error('InvalidStateError');
                if (msg.type === 'wipe' && worker === 'answers') port.postMessage({ wiped: true });
            },
        },
        unregister: async () => { unregistered = true; },
    };
    const store = { clear() {} };
    const named = (v) => (slow ? new Promise(() => {}) : Promise.resolve(v));
    const answer = new Promise((resolve) => {
        const parent = { postMessage: (m) => resolve(m.t) };
        const window = { parent, top: parent, addEventListener: (t, fn) => { listeners[t] = fn; } };
        vm.runInContext(SRC, vm.createContext({
            window, location: {}, document: { cookie: '' }, localStorage: store, sessionStorage: store,
            navigator: { serviceWorker: { getRegistration: () => named(reg ?? undefined), getRegistrations: () => named(reg ? [reg] : []) } },
            caches: { keys: async () => [...stored, ...leftover], delete: async (n) => stored.delete(n) },
            indexedDB: { databases: async () => [] },
            MessageChannel: KeptChannel, setTimeout: (fn) => setTimeout(fn, 20), console,
            acceptFrameEvent: (e) => e.data.t, WireError: class extends Error {}, frameParents: () => [D],
            CP_ORIGIN: D, ORIGIN_PORT: '', ORIGIN_SUFFIX: 'u.lem.test', OWN_TAB: '',
        }));
    });
    void listeners.message({ origin: D, data: { t: 'clear' } });
    return { answer: await answer, unregistered };
}

test('an origin is cleared once its worker has answered the wipe and it reads back empty', async () => {
    assert.deepEqual(await clear({ worker: 'answers' }), { answer: 'cleared', unregistered: true });
    assert.equal((await clear()).answer, 'cleared', 'an origin with no worker');
    assert.equal((await clear({ worker: 'answers', leftover: ['late'] })).answer, 'clear_failed');
});

test('a worker that does not answer the wipe leaves the origin uncleared, though it reads back empty, and is unregistered', async () => {
    assert.deepEqual(await clear({ worker: 'silent' }), { answer: 'clear_failed', unregistered: true });
});

test('a worker the browser is too slow to name leaves the origin uncleared', async () => {
    assert.deepEqual(await clear({ worker: 'silent', slow: true }), { answer: 'clear_failed', unregistered: false });
});

test('a worker that cannot be asked leaves the origin uncleared, and is unregistered', async () => {
    assert.deepEqual(await clear({ worker: 'throws' }), { answer: 'clear_failed', unregistered: true });
});
