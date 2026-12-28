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
 * cannot be asked, with others beside it or come late, a second registration, and a browser that
 * names its workers, is too slow to or refuses. `removing` is how an unregistration ends; `told` is
 * each word sent on a channel, and the caches there were then. */
async function clear({
    worker = null, waiting = null, installing = null, late = null, second = null, leftover = [], slow = false,
    refused = false, channels = true, removing = async () => true,
} = {}) {
    const stored = new Set(['bitbang-cookies']);
    const listeners = {};
    let unregistered = false;
    const wipes = [];
    const told = [];
    const said = [];
    const as = (state, does) => does && {
        postMessage(msg, [port]) {
            if (does === 'throws') throw new Error('InvalidStateError');
            if (msg.type !== 'wipe') return;
            wipes.push(state);
            if (does === 'answers') port.postMessage({ wiped: true });
        },
    };
    const reg = (worker || waiting || installing) && {
        active: as('active', worker), waiting: as('waiting', waiting), installing: as('installing', installing),
        unregister: async () => {
            unregistered = true;
            if (late) reg.installing = as('late', late);
            return removing();
        },
    };
    const regs = [reg, second && { active: as('second', second), waiting: null, installing: null, unregister: async () => true }].filter(Boolean);
    const store = { clear() {} };
    const named = (v) => (slow ? new Promise(() => {}) : refused ? Promise.reject(new Error('refused')) : Promise.resolve(v));
    const answer = new Promise((resolve) => {
        const parent = { postMessage: (m) => resolve(m.t) };
        const window = { parent, top: parent, addEventListener: (t, fn) => { listeners[t] = fn; } };
        vm.runInContext(SRC, vm.createContext({
            window, location: {}, document: { cookie: '' }, localStorage: store, sessionStorage: store,
            navigator: { serviceWorker: { getRegistration: async () => reg ?? undefined, getRegistrations: () => named(regs) } },
            caches: { keys: async () => [...stored, ...leftover], delete: async (n) => stored.delete(n) },
            indexedDB: { databases: async () => [] },
            MessageChannel: KeptChannel, BroadcastChannel: class {
                constructor(on) { if (!channels) throw new Error('SecurityError'); this.on = on; }
                postMessage() { told.push({ on: this.on, left: [...stored] }); }
                close() {}
            }, setTimeout: (fn) => setTimeout(fn, 20), console: { error: (line) => said.push(line) },
            acceptFrameEvent: (e) => e.data.t, WireError: class extends Error {}, frameParents: () => [D],
            CP_ORIGIN: D, ORIGIN_PORT: '', ORIGIN_SUFFIX: 'u.lem.test', OWN_TAB: '',
        }));
    });
    void listeners.message({ origin: D, data: { t: 'clear' } });
    return { answer: await answer, unregistered, wipes, told, said };
}

const verdict = async (o) => { const { answer, unregistered, wipes } = await clear(o); return { answer, unregistered, wipes }; };

test('an origin is cleared once its worker has answered the wipe and it reads back empty', async () => {
    assert.deepEqual(await verdict({ worker: 'answers' }), { answer: 'cleared', unregistered: true, wipes: ['active'] });
    assert.equal((await clear()).answer, 'cleared', 'an origin with no worker');
    assert.equal((await clear({ worker: 'answers', leftover: ['late'] })).answer, 'clear_failed');
});

test('a worker that does not answer the wipe leaves the origin uncleared, though it reads back empty, and is unregistered', async () => {
    assert.deepEqual(await verdict({ worker: 'silent' }), { answer: 'clear_failed', unregistered: true, wipes: ['active'] });
});

test('a worker the browser is too slow to name leaves the origin uncleared, and registered for the next try to ask', async () => {
    assert.deepEqual(await verdict({ worker: 'silent', slow: true }), { answer: 'clear_failed', unregistered: false, wipes: [] });
});

test('a worker that cannot be asked leaves the origin uncleared, and is unregistered', async () => {
    assert.deepEqual(await verdict({ worker: 'throws' }), { answer: 'clear_failed', unregistered: true, wipes: [] });
});

test('every worker of the origin is wiped once, and each has to answer', async () => {
    const all = { worker: 'answers', waiting: 'answers', installing: 'answers' };
    assert.deepEqual(await verdict(all), { answer: 'cleared', unregistered: true, wipes: ['active', 'waiting', 'installing'] });
    for (const state of Object.keys(all)) {
        for (const does of ['silent', 'throws']) {
            assert.equal((await clear({ ...all, [state]: does })).answer, 'clear_failed', `${state} ${does}`);
        }
    }
    assert.deepEqual(await verdict({ installing: 'answers' }), { answer: 'cleared', unregistered: true, wipes: ['installing'] });
});

test('a worker that comes while the others are wiped is wiped too, and has to answer', async () => {
    assert.deepEqual(await verdict({ worker: 'answers', late: 'answers' }), { answer: 'cleared', unregistered: true, wipes: ['active', 'late'] });
    assert.equal((await clear({ worker: 'answers', late: 'silent' })).answer, 'clear_failed');
});

test('workers the browser refuses to name leave the origin uncleared', async () => {
    assert.deepEqual(await verdict({ worker: 'answers', refused: true }), { answer: 'clear_failed', unregistered: false, wipes: [] });
});

test('the workers of every registration are wiped, and each has to answer', async () => {
    assert.deepEqual(await verdict({ worker: 'answers', second: 'answers' }), { answer: 'cleared', unregistered: true, wipes: ['active', 'second'] });
    assert.equal((await clear({ worker: 'answers', second: 'silent' })).answer, 'clear_failed');
});

test('a registration that is not known to be gone leaves the origin uncleared', async () => {
    const ends = { hangs: () => new Promise(() => {}), fails: () => Promise.reject(new Error('failed')), finds: async () => false };
    for (const [how, removing] of Object.entries(ends)) {
        assert.equal((await clear({ worker: 'answers', removing })).answer, 'clear_failed', how);
    }
});

test('an install that holds up the unregistration leaves the origin cleared, once its worker has answered', async () => {
    const removing = () => new Promise(() => {});
    assert.equal((await clear({ worker: 'answers', installing: 'answers', removing })).answer, 'cleared');
    assert.equal((await clear({ worker: 'answers', installing: 'silent', removing })).answer, 'clear_failed');
    assert.equal((await clear({ worker: 'answers', waiting: 'answers', removing })).answer, 'clear_failed', 'nothing installs');
});

test('workers that cannot be told leave the origin uncleared', async () => {
    assert.equal((await clear({ worker: 'answers', channels: false })).answer, 'clear_failed');
});

test('workers the browser does not name are told once the caches are gone', async () => {
    assert.deepEqual((await clear({ worker: 'answers' })).told, [{ on: 'lem-wipe', left: [] }]);
    assert.deepEqual((await clear({ refused: true })).told, [{ on: 'lem-wipe', left: [] }]);
});

test('a clear that failed says what was not done, and one that did not says nothing', async () => {
    const said = async (o) => (await clear(o)).said;
    assert.deepEqual(await said({ worker: 'answers' }), []);
    assert.deepEqual(await said({ worker: 'silent' }), ['clear: a worker did not answer']);
    assert.deepEqual(await said({ worker: 'answers', refused: true }), ['clear: the workers were not named']);
    assert.deepEqual(await said({ worker: 'answers', leftover: ['late'] }), ['clear: the origin did not read back empty']);
});
