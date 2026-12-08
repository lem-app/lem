// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

// node --test internal/control/web/test/label-sw.test.mjs
//
// The app origin's worker (label-sw.js), run in a vm context with a fake
// service-worker global: which requests it answers (ADR-0003 §6.1, App. B),
// attribution (§6.2, CSP-sandboxed documents included), what it keeps of
// an unattributed response, the scope check (§6.5), wipe (§9.4), claim.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import vm from 'node:vm';

const ORIGIN = 'https://asm3vct53mexzblbhcgon.u.lem.test';
const SRC = readFileSync(new URL('../label-sw.js', import.meta.url), 'utf8').replaceAll('__LEM_PUBLIC_ORIGIN__', 'https://app.lem.test');
const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async () => { for (let i = 0; i < 30; i++) await tick(); };

// Every channel the worker makes is closed at the end, or its ports keep
// the test process alive.
const channels = [];
class UnrefChannel extends MessageChannel {
    constructor() {
        super();
        channels.push(this);
    }
}
after(() => { for (const c of channels) { c.port1.close(); c.port2.close(); } });

function load({ scope = `${ORIGIN}/`, ownTab = null, origin = ORIGIN } = {}) {
    const listeners = {};
    const store = new Map();
    const key = (k) => (typeof k === 'string' ? k : k.url);
    const caches = {
        open: async (n) => {
            if (!store.has(n)) store.set(n, new Map());
            const m = store.get(n);
            return { match: async (k) => m.get(key(k))?.clone(), put: async (k, r) => { m.set(key(k), r); } };
        },
        keys: async () => [...store.keys()],
        delete: async (n) => store.delete(n),
    };
    const windows = [];
    const calls = { unregister: 0, claim: 0 };
    const self = {
        addEventListener: (t, fn) => { listeners[t] = fn; },
        location: new URL(`${origin}/__bitbang__/label-sw.js`),
        registration: { scope, unregister: async () => { calls.unregister++; return true; } },
        clients: {
            get: async (id) => windows.find((w) => w.id === id),
            matchAll: async (o) => windows.filter((w) => o?.includeUncontrolled || w.controlled !== false),
            claim: async () => { calls.claim++; },
        },
        skipWaiting() {},
    };
    const ctx = vm.createContext({
        self, caches, importScripts() {}, console, URL, Response, Headers, Request, crypto, TextEncoder, TextDecoder,
        ReadableStream, DecompressionStream, MessageChannel: UnrefChannel, setTimeout, clearTimeout, btoa,
        BroadcastChannel: class { postMessage() {} close() {} },
        fetch: async () => new Response('from the network'),
    });
    vm.runInContext('const UPLOAD_CREDIT = 1 << 20;', ctx);
    vm.runInContext(ownTab === null ? SRC : SRC.replaceAll('__LEM_OWN_TAB__', ownTab).replaceAll('__LEM_ORIGIN_SUFFIX__', 'u.lem.test'), ctx);
    return { listeners, windows, calls, store, get: (expr) => vm.runInContext(expr, ctx) };
}

function fetchEvent({ path, mode = 'navigate', destination = 'iframe', method = 'GET', referrer = '', clientId = '' }) {
    const e = {
        request: {
            url: ORIGIN + path, mode, destination, method, referrer, headers: new Headers(), body: null,
            arrayBuffer: async () => new ArrayBuffer(0),
        },
        clientId,
        responded: null,
        respondWith(p) { this.responded = Promise.resolve(p); },
        waitUntil() {},
    };
    return e;
}

// A connection frame that answers every proxied request with `reply`, and
// records what it was asked.
function connectionFrame(w, reply) {
    const asked = [];
    w.windows.push({
        id: 'conn', url: `${ORIGIN}/__bb/start`, focused: true, visibilityState: 'visible',
        postMessage(msg, ports) {
            if (msg.type === 'connection_state') { ports[0].postMessage({ connected: true }); return; }
            if (msg.type !== 'proxy_request') return;
            asked.push(msg);
            const port = ports[0];
            port.postMessage({ type: 'proxy_headers', status: 200, upstream: 'http://127.0.0.1:8080', headers: reply.headers });
            port.postMessage({ type: 'proxy_end' });
        },
    });
    return asked;
}

const page = (w, path, id = `page-${path}`) => w.windows.push({ id, url: ORIGIN + path, focused: false, visibilityState: 'visible' });

test('Lem pages and runtime are never answered by the worker, navigations included (B1)', () => {
    const w = load();
    for (const e of [
        fetchEvent({ path: '/__bb/start' }), fetchEvent({ path: '/__bb/clear' }),
        fetchEvent({ path: '/__bitbang__/app-frame.js', mode: 'cors', destination: 'script' }),
        fetchEvent({ path: '/anything', destination: 'document' }),
    ]) {
        w.listeners.fetch(e);
        assert.equal(e.responded, null, e.request.url);
    }
});

test('an unattributed navigation keeps none of the Set-Cookie it gets; an attributed one does', async () => {
    const w = load();
    const asked = connectionFrame(w, { headers: { 'content-type': 'text/plain', 'Set-Cookie': ['planted=1; Path=/'] } });
    const foreign = fetchEvent({ path: '/set-evil' });
    w.listeners.fetch(foreign);
    await (await foreign.responded).text();
    await settle();
    assert.equal(asked[0].attributed, false);
    assert.equal(w.get('JSON.stringify(cookieJar.get(JAR_KEY) ?? [])'), '[]', '[secure] an unattributed response planted a cookie');
    page(w, '/');
    const own = fetchEvent({ path: '/set-mine', clientId: 'page-/' });
    w.listeners.fetch(own);
    await (await own.responded).text();
    await settle();
    assert.equal(asked[1].attributed, true);
    assert.match(w.get('JSON.stringify(cookieJar.get(JAR_KEY) ?? [])'), /planted/);
});

test('unattributed is GET only: a foreign POST is refused before any connection', async () => {
    const w = load();
    const asked = connectionFrame(w, { headers: {} });
    const e = fetchEvent({ path: '/post', method: 'POST' });
    w.listeners.fetch(e);
    assert.equal((await e.responded).status, 403);
    assert.equal(asked.length, 0);
});

test('a clientId that is not this worker\'s is foreign, whatever the referrer says', async () => {
    const w = load();
    connectionFrame(w, { headers: {} });
    page(w, '/');
    const e = fetchEvent({ path: '/post', method: 'POST', clientId: 'someone-else', referrer: `${ORIGIN}/` });
    w.listeners.fetch(e);
    assert.equal((await e.responded).status, 403);
});

test('a referrer counts only if it names a window this worker controls', async () => {
    const w = load();
    connectionFrame(w, { headers: { 'content-type': 'text/plain' } });
    const stale = fetchEvent({ path: '/post', method: 'POST', referrer: `${ORIGIN}/gone` });
    w.listeners.fetch(stale);
    assert.equal((await stale.responded).status, 403);
    page(w, '/live');
    const live = fetchEvent({ path: '/post', method: 'POST', referrer: `${ORIGIN}/live` });
    w.listeners.fetch(live);
    assert.equal((await live.responded).status, 200);
});

test('a document served with CSP sandbox (no allow-same-origin) is never a referrer', async () => {
    const w = load();
    connectionFrame(w, { headers: { 'content-type': 'text/html', 'Content-Security-Policy': 'sandbox allow-scripts allow-forms' } });
    page(w, '/');
    const serve = fetchEvent({ path: '/upload/x', clientId: 'page-/' });
    w.listeners.fetch(serve);
    const served = await serve.responded;
    await served.text();
    // It submits no form: Firefox trims its referrer to the bare origin (O-21).
    assert.match(served.headers.get('content-security-policy'), /^sandbox allow-scripts allow-forms\b.*, form-action 'none'$/, '[secure]');
    await settle();
    // Even with a window at that URL (an engine that counted it), its referrer is refused.
    page(w, '/upload/x');
    const post = fetchEvent({ path: '/api', method: 'POST', referrer: `${ORIGIN}/upload/x` });
    w.listeners.fetch(post);
    assert.equal((await post.responded).status, 403, '[secure] the sandboxed document was attributed');
});

test('wipe drops the jar and the worker stops answering', async () => {
    const w = load();
    w.get(`cookieJar.set(JAR_KEY, [{ name: 'sid', value: 'x', path: '/', expires: null, httpOnly: true }])`);
    w.listeners.message({ data: { type: 'wipe' }, ports: [], waitUntil() {} });
    await settle();
    assert.equal(w.get('cookieJar.size'), 0);
    const e = fetchEvent({ path: '/x', mode: 'cors', destination: '' });
    w.listeners.fetch(e);
    assert.equal((await e.responded).status, 503, '[secure] a wiped worker answered');
});

test('activation at any scope but / unregisters; claim claims', async () => {
    const odd = load({ scope: `${ORIGIN}/x/` });
    let p;
    odd.listeners.activate({ waitUntil: (x) => { p = x; } });
    await p;
    assert.equal(odd.calls.unregister, 1);
    const ok = load();
    ok.listeners.activate({ waitUntil: (x) => { p = x; } });
    await p;
    assert.equal(ok.calls.unregister, 0);
    ok.listeners.message({ data: { type: 'claim' }, ports: [], waitUntil: (x) => { p = x; } });
    await p;
    assert.equal(ok.calls.claim, 2);
});

// WebKit hands a Blob body over as one chunk. It goes out in credit-sized
// pieces, never whole: whole, it bypassed the upload credit, and
// connection.js, which counts progress per piece, timed a 40 MB upload
// over a 10 Mbit/s relay out at 30 s (found by e2e/, WebKit, relay).
test('a streamed body handed over as one large chunk goes out in credit-sized pieces', async () => {
    const w = load();
    page(w, '/');
    const size = 3 * 1024 * 1024 + 17;
    const body = new Uint8Array(size);
    for (let i = 0; i < size; i++) body[i] = (i * 31) & 0xff;
    const pieces = [];
    w.windows.push({
        id: 'conn', url: `${ORIGIN}/__bb/start`, focused: true, visibilityState: 'visible',
        postMessage(msg, ports) {
            if (msg.type === 'connection_state') { ports[0].postMessage({ connected: true }); return; }
            if (msg.type !== 'proxy_request') return;
            const port = ports[0];
            let sent = 0;
            port.onmessage = (m) => {
                if (m.data.type === 'upload_chunk') {
                    pieces.push(new Uint8Array(m.data.data));
                    sent += m.data.data.byteLength;
                    port.postMessage({ type: 'upload_credit', max: sent + (1 << 20) });
                } else if (m.data.type === 'upload_end') {
                    port.postMessage({ type: 'proxy_headers', status: 200, upstream: 'http://127.0.0.1:8080', headers: {} });
                    port.postMessage({ type: 'proxy_end' });
                }
            };
        },
    });
    const e = fetchEvent({ path: '/upload', method: 'POST', clientId: 'page-/' });
    e.request.body = new ReadableStream({ start(c) { c.enqueue(body.slice()); c.close(); } });
    w.listeners.fetch(e);
    assert.equal((await e.responded).status, 200);
    assert.ok(pieces.length >= 13, `${pieces.length} pieces`);
    assert.ok(pieces.every((p) => p.byteLength <= 256 * 1024), 'a piece larger than the credit allows');
    const got = new Uint8Array(size);
    let off = 0;
    for (const p of pieces) { got.set(p, off); off += p.byteLength; }
    assert.equal(off, size);
    assert.deepEqual(got, body);
});

// ADR-0014 §3.2: the documents the worker builds (app documents, through
// reframe, and the "open in a new tab" page) name the tab shell, its own
// t<core>, as one more ancestor where own tabs are on; off, as before.
const TAB = 'https://tsm3vct53mexzblbhcgon.u.lem.test';
const builtCsp = (w) => [
    w.get(`reframe({ 'Content-Security-Policy': "frame-ancestors 'none'; script-src 'self'" }, null)[0]`),
    w.get(`newTabPage('https://evil.test/').headers.get('Content-Security-Policy')`),
];

test("[secure] own tabs off: the worker's documents name the dashboard alone, as before", () => {
    for (const w of [load(), load({ ownTab: '' })]) {
        assert.deepEqual(builtCsp(w), ["frame-ancestors 'self' https://app.lem.test", "default-src 'none'; frame-ancestors 'self' https://app.lem.test"]);
    }
});

test("[secure] own tabs on: the worker's documents add exactly t<own core>", () => {
    assert.deepEqual(builtCsp(load({ ownTab: 'on' })), [`frame-ancestors 'self' https://app.lem.test ${TAB}`,
        `default-src 'none'; frame-ancestors 'self' https://app.lem.test ${TAB}`]);
    // With a port, the shell's is the worker's own.
    assert.equal(load({ ownTab: 'on', origin: `${ORIGIN}:8443` }).get('TAB_ORIGIN'), `${TAB}:8443`);
    // Only an a host under the suffix has a shell.
    for (const origin of ['https://rsm3vct53mexzblbhcgon.u.lem.test', 'https://tsm3vct53mexzblbhcgon.u.lem.test',
        'https://asm3vct53mexzblbhcgon.u.lem.test.evil.test', 'https://asm3vct53mexzblbhcgon.x.lem.test', 'https://evil.test']) {
        const w = load({ ownTab: 'on', origin });
        assert.equal(w.get('TAB_ORIGIN'), null, origin);
        assert.equal(w.get('FRAME_ANCESTORS'), "frame-ancestors 'self' https://app.lem.test", origin);
    }
});
