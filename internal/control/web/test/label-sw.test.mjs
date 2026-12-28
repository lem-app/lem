// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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

function load({ scope = `${ORIGIN}/`, ownTab = null, origin = ORIGIN, timers = { setTimeout, clearTimeout }, store = new Map(), unread = null } = {}) {
    const listeners = {};
    const key = (k) => (typeof k === 'string' ? k : k.url);
    // Set to a promise, it holds back every cache opened from then on, as a busy disk does.
    const disk = { held: null };
    const caches = {
        open: async (n) => {
            await disk.held;
            if (!store.has(n)) store.set(n, new Map());
            const m = store.get(n);
            return { match: async (k) => m.get(key(k))?.clone(), put: async (k, r) => { m.set(key(k), r); } };
        },
        match: async (k, { cacheName }) => { reads++; if (k === unread) await new Promise(() => {}); return store.get(cacheName)?.get(key(k))?.clone(); },
        keys: async () => [...store.keys()],
        delete: async (n) => store.delete(n),
    };
    const windows = [];
    // The channels it listens on, and how often it had read what is kept as each was opened.
    const heard = {};
    let reads = 0;
    const calls = { unregister: 0, claim: 0, fetched: [] };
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
        ReadableStream, DecompressionStream, MessageChannel: UnrefChannel, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout, btoa,
        BroadcastChannel: class { constructor(name) { heard[name] = this; this.reads = reads; } postMessage() {} close() {} },
        fetch: async (...a) => { calls.fetched.push(a); return new Response('from the network'); },
    });
    vm.runInContext('const UPLOAD_CREDIT = 1 << 20;', ctx);
    vm.runInContext(ownTab === null ? SRC : SRC.replaceAll('__LEM_OWN_TAB__', ownTab).replaceAll('__LEM_ORIGIN_SUFFIX__', 'u.lem.test'), ctx);
    return { listeners, windows, heard, calls, store, disk, get: (expr) => vm.runInContext(expr, ctx) };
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

// A tab's connection frame: what it answers the worker's question (null: nothing), the documents it
// holds, and the paths it carried.
function tabFrame(w, id, { focused = true } = {}) {
    const f = {
        id, url: `${ORIGIN}/__bb/start`, focused, visibilityState: 'visible', connected: true, silent: false, words: 0, documents: [], carried: [],
        headers: { 'content-type': 'text/html' },
        postMessage(msg, ports) {
            if (msg.type === 'connection_state') {
                if (!f.silent) ports[0].postMessage({ connected: f.connected, nth: ++f.words, documents: f.documents });
                return;
            }
            if (msg.type !== 'proxy_request') return;
            f.carried.push(new URL(msg.url).pathname);
            ports[0].postMessage({ type: 'proxy_headers', status: 200, headers: { ...f.headers } });
            ports[0].postMessage({ type: 'proxy_end' });
        },
        // What the event of a document's preamble brings about (app-frame.js).
        tell: (...documents) => {
            f.documents = documents;
            w.listeners.message({ data: { type: 'documents', nth: ++f.words, documents }, source: { id } });
        },
    };
    // As matchAll lists them: the one focused last comes first.
    w.windows.unshift(f);
    return f;
}
async function ask(w, o) {
    const e = fetchEvent({ mode: 'cors', destination: '', ...o });
    e.resultingClientId = o.resultingClientId ?? '';
    w.listeners.fetch(e);
    return (await e.responded).text();
}
const navigation = (path, id, o = {}) => ({ mode: 'navigate', destination: 'iframe', path, resultingClientId: id, referrer: `${ORIGIN}/__bb/start`, ...o });

function twoTabs(w) {
    const t1 = tabFrame(w, 'conn-1'), t2 = tabFrame(w, 'conn-2');
    t1.tell('doc-1', 'doc-1-nested');
    t2.tell('doc-2');
    return [t1, t2];
}

test("with two tabs on one app, each tab's requests go over its own connection, whichever has the focus", async () => {
    const w = load();
    const [t1, t2] = twoTabs(w);
    for (const [a, b] of [[true, true], [false, true], [true, false], [false, false]]) {
        t1.focused = a;
        t2.focused = b;
        await ask(w, { path: '/d1', clientId: 'doc-1' });
        await ask(w, { path: '/n1', clientId: 'doc-1-nested' });
        await ask(w, { path: '/d2', clientId: 'doc-2' });
    }
    assert.deepEqual(t1.carried, Array(4).fill(['/d1', '/n1']).flat());
    assert.deepEqual(t2.carried, Array(4).fill('/d2'));
});

test('a tab too busy to answer the worker keeps its own requests', async () => {
    const w = load();
    const [t1, t2] = twoTabs(w);
    t1.silent = true;
    await ask(w, { path: '/d1', clientId: 'doc-1' });
    assert.deepEqual([t1.carried, t2.carried], [['/d1'], []]);
});

test('a page opened while its tab is busy and another still starts goes over the tab that is connected', async () => {
    const w = load();
    const t1 = tabFrame(w, 'conn-1'), t2 = tabFrame(w, 'conn-2');
    t2.silent = true;
    const answer = t1.postMessage;
    t1.postMessage = (msg, ports) => (msg.type === 'connection_state' ? setTimeout(answer, 500, msg, ports) : answer(msg, ports));
    await ask(w, navigation('/', 'doc-1'));
    assert.deepEqual([t1.carried, t2.carried], [['/'], []]);
});

test('with no tab connected, a request waits for no word once each has given its own', async () => {
    const w = load();
    const t1 = tabFrame(w, 'conn-1'), t2 = tabFrame(w, 'conn-2');
    t1.connected = t2.connected = false;
    const answer = t1.postMessage;
    t1.postMessage = (msg, ports) => (msg.type === 'connection_state' ? setTimeout(answer, 500, msg, ports) : answer(msg, ports));
    const began = Date.now();
    await ask(w, navigation('/', 'doc-1'));
    assert.ok(Date.now() - began < 5000, 'waited on after the last word');
    assert.deepEqual([t1.carried, t2.carried], [[], ['/']]);
});

test('a tab that reconnects while the other is silent holds its own requests', async () => {
    const w = load();
    const [t1, t2] = twoTabs(w);
    t1.connected = false;
    t2.silent = true;
    const began = Date.now();
    await ask(w, { path: '/d1', clientId: 'doc-1' });
    assert.ok(Date.now() - began < 1000, 'waited for the silent tab');
    assert.deepEqual([t1.carried, t2.carried], [['/d1'], []]);
});

test('a page opened while its tab reconnects and the other is silent goes over the tab once it is back', async () => {
    const w = load();
    const [t1, t2] = twoTabs(w);
    t1.connected = false;
    t2.silent = true;
    setTimeout(() => { t1.connected = true; }, 1000);
    const began = Date.now();
    await ask(w, navigation('/', 'doc-1b'));
    assert.ok(Date.now() - began < 2000, 'did not notice the tab that came back');
    assert.deepEqual([t1.carried, t2.carried], [['/'], []]);
});

test('a frame the worker cannot ask stops no request of another tab', async () => {
    const w = load();
    const t1 = tabFrame(w, 'conn-1'), t2 = tabFrame(w, 'conn-2');
    t2.postMessage = () => { throw new Error('gone'); };
    await ask(w, navigation('/', 'doc-1'));
    assert.deepEqual([t1.carried, t2.carried], [['/'], []]);
});

test('a tab whose connection is down has its requests carried by the other, and its own again once it is back', async () => {
    const w = load();
    const [t1, t2] = twoTabs(w);
    t1.connected = false;
    await ask(w, { path: '/down', clientId: 'doc-1' });
    t1.connected = true;
    await ask(w, { path: '/back', clientId: 'doc-1' });
    assert.deepEqual([t1.carried, t2.carried], [['/back'], ['/down']]);
});

test("a frame's late answer, from before a page of its came, takes nothing from that page", async () => {
    const w = load();
    const [t1, t2] = twoTabs(w);
    // The frame lists its documents when it is asked; its answer is held back here.
    t1.silent = true;
    let late;
    const answer = t1.postMessage;
    t1.postMessage = (msg, ports) => {
        if (msg.type === 'connection_state' && !late) late = { port: ports[0], nth: t1.words + 1, documents: t1.documents };
        return answer(msg, ports);
    };
    await ask(w, { path: '/to-1b', clientId: 'doc-1' });
    t1.words++;
    t1.tell('doc-1b');
    late.port.postMessage({ connected: true, nth: late.nth, documents: late.documents });
    t1.carried.length = 0;
    await ask(w, { path: '/d1b', clientId: 'doc-1b' });
    assert.deepEqual([t1.carried, t2.carried], [['/d1b'], []]);
});

test('a word with no number replaces a numbered one, and a number that is no safe integer is none', async () => {
    const w = load();
    const [t1] = twoTabs(w);
    const say = (o) => w.listeners.message({ data: { type: 'documents', ...o }, source: { id: 'conn-1' } });
    const kept = () => [...w.get(`documents.get('conn-1').ids`)];
    say({ documents: ['from-before-an-update'] });
    assert.deepEqual(kept(), ['from-before-an-update']);
    for (const nth of [Infinity, Number.MAX_VALUE, 2 ** 53, 1.5, NaN, '9', null]) {
        say({ nth, documents: ['odd'] });
        t1.tell('doc-1b');
        assert.deepEqual(kept(), ['doc-1b'], `a word numbered ${nth} outlasted the frame's next`);
    }
});

test('a worker that started again learns the documents from the answers to its question', async () => {
    const w = load();
    const t1 = tabFrame(w, 'conn-1'), t2 = tabFrame(w, 'conn-2');
    t1.documents = ['doc-1'];
    await ask(w, { path: '/d1', clientId: 'doc-1' });
    assert.deepEqual([t1.carried, t2.carried], [['/d1'], []]);
});

test('a worker that started again sends a busy tab its own requests, not the tab that answers', async () => {
    const before = load();
    const [t1, t2] = twoTabs(before);
    await settle();
    const w = load({ store: before.store });
    w.windows.push(...before.windows);
    t1.silent = true;
    t1.focused = false;
    await ask(w, { path: '/d1', clientId: 'doc-1' });
    assert.deepEqual([t1.carried, t2.carried], [['/d1'], []]);
});

const LIST = '/__bitbang__/documents';
const listed = async (store) => JSON.parse(await store.get('bitbang-cookies')?.get(LIST)?.clone().text() ?? 'null');

test('the kept list of documents drops a frame that is gone, before any tab is chosen by it', async () => {
    const before = load();
    const [t1, t2] = twoTabs(before);
    await settle();
    assert.deepEqual(await listed(before.store), { 'conn-1': ['doc-1', 'doc-1-nested'], 'conn-2': ['doc-2'] });
    const w = load({ store: before.store });
    const t3 = tabFrame(w, 'conn-3');
    w.windows.push(t1);
    t1.silent = true;
    t3.documents = ['doc-2'];
    await ask(w, { path: '/d2', clientId: 'doc-2' });
    await settle();
    assert.deepEqual([t1.carried, t2.carried, t3.carried], [[], [], ['/d2']]);
    assert.deepEqual(await listed(before.store), { 'conn-1': ['doc-1', 'doc-1-nested'], 'conn-3': ['doc-2'] });
    // No frame's own list changes here.
    w.windows.splice(w.windows.indexOf(t3), 1);
    await ask(w, { path: '/d1', clientId: 'doc-1' });
    await settle();
    assert.deepEqual(await listed(before.store), { 'conn-1': ['doc-1', 'doc-1-nested'] });
});

test('a kept list that is not one is none, and what is kept gives way to the frame', async () => {
    const id = 'x'.repeat(101);
    const crowd = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`gone-${i}`, []]));
    for (const kept of ['', '[]', '7', 'null', '{', ...[
        { 'conn-2': 'doc-1' }, { 'conn-2': { ids: ['doc-1'] } }, { 'conn-2': ['doc-1', 7] }, { 'conn-2': ['doc-1', id] },
        { 'conn-2': ['doc-1', ...Array(500).fill('d')] }, { ...crowd, 'conn-2': ['doc-1'] },
    ].map((o) => JSON.stringify(o))]) {
        const w = load({ store: new Map([['bitbang-cookies', new Map([[LIST, new Response(kept)]])]]) });
        await settle();
        assert.equal(w.get(`documents.has('conn-2')`), false, kept.slice(0, 80));
    }
    // Well formed and false: the frame answers for itself.
    const w = load({ store: new Map([['bitbang-cookies', new Map([[LIST, new Response('{"conn-2":["doc-1"]}')]])]]) });
    const t1 = tabFrame(w, 'conn-1'), t2 = tabFrame(w, 'conn-2');
    t1.documents = ['doc-1'];
    t2.documents = ['doc-2'];
    await settle();
    assert.equal(w.get(`documents.has('conn-2')`), true);
    await ask(w, { path: '/d1', clientId: 'doc-1' });
    assert.deepEqual([t1.carried, t2.carried], [['/d1'], []]);
});

test('a document that takes the ID of one in another tab takes none of its requests: the focus decides, as for one with no ID', async () => {
    const w = load();
    const [t1, t2] = twoTabs(w);
    t2.tell('doc-2', 'doc-1');
    t2.focused = false;
    await ask(w, { path: '/d1', clientId: 'doc-1' });
    assert.deepEqual([t1.carried, t2.carried], [['/d1'], []]);
    // Only a connection frame of this origin carries anything, whoever names the document.
    w.listeners.message({ data: { type: 'documents', documents: ['doc-2'] }, source: { id: 'page' } });
    w.windows.unshift({ id: 'page', url: `${ORIGIN}/`, focused: true, visibilityState: 'visible', postMessage() { throw new Error('asked'); } });
    await ask(w, { path: '/d2', clientId: 'doc-2' });
    assert.deepEqual(t2.carried, ['/d2']);
});

test('what is kept of the documents is what the frames last said, and nothing of a frame that is gone', async () => {
    const w = load();
    const [t1] = twoTabs(w);
    t1.tell('doc-1b');
    assert.deepEqual([...w.get(`documents.get('conn-1').ids`)], ['doc-1b']);
    w.windows.splice(w.windows.indexOf(t1), 1);
    await ask(w, { path: '/d2', clientId: 'doc-2' });
    assert.deepEqual([...w.get('documents.keys()')], ['conn-2']);
    for (const bad of [undefined, 'doc-2', { length: 1 }]) w.listeners.message({ data: { type: 'documents', documents: bad }, source: { id: 'conn-2' } });
    assert.deepEqual([...w.get(`documents.get('conn-2').ids`)], ['doc-2']);
});

test("a document's first request waits for its frame to name it, and no longer", async () => {
    // Its clock stands still: only the claim can end the wait.
    const w = load({ timers: clock() });
    const [t1, t2] = twoTabs(w);
    const html = await ask(w, navigation('/next', 'doc-3'));
    assert.match(html, /'__bbClient',\{value:"doc-3"\}/);
    t1.carried.length = t2.carried.length = 0;
    const early = ask(w, { path: '/early', clientId: 'doc-3' });
    await settle();
    assert.deepEqual([t1.carried, t2.carried], [[], []], 'sent before the claim');
    t1.tell('doc-3');
    await early;
    assert.deepEqual([t1.carried, t2.carried], [['/early'], []]);
});

test('a document whose preamble did not run waits once, for a second, and then goes by focus', async () => {
    const c = clock();
    const w = load({ timers: c });
    const [t1, t2] = twoTabs(w);
    await ask(w, navigation('/next', 'doc-3'));
    t1.carried.length = t2.carried.length = 0;
    const early = [ask(w, { path: '/early', clientId: 'doc-3' }), ask(w, { path: '/early', clientId: 'doc-3' })];
    await settle();
    c.advance(999);
    await settle();
    assert.deepEqual([t1.carried, t2.carried], [[], []]);
    c.advance(1);
    await Promise.all(early);
    await ask(w, { path: '/later', clientId: 'doc-3' });
    assert.deepEqual([t1.carried, t2.carried], [[], ['/early', '/early', '/later']]);
});

test('one tab alone waits for nothing', async () => {
    const c = clock();
    const w = load({ timers: c });
    const t = tabFrame(w, 'conn-1');
    await ask(w, navigation('/', 'doc'));
    await ask(w, { path: '/early', clientId: 'doc' });
    assert.deepEqual(t.carried, ['/', '/early']);
});

test('no ID, and no wait, for a file that is not HTML, a sealed document or one another site framed', async () => {
    const w = load();
    const t = tabFrame(w, 'conn-1');
    for (const [headers, o] of [
        [{ 'content-type': 'image/png' }, {}],
        [{ 'content-type': 'text/html', 'content-security-policy': 'sandbox allow-scripts' }, {}],
        [{ 'content-type': 'text/html' }, { referrer: 'https://evil.test/' }],
    ]) {
        t.headers = headers;
        assert.doesNotMatch(await ask(w, navigation('/x', 'doc', o)), /__bbClient/);
        assert.equal(w.get('unclaimed.size'), 0);
    }
});

test('the documents no frame named are bounded', () => {
    const w = load();
    w.get('for (let i = 0; i < 600; i++) expectClaim(`d${i}`)');
    assert.equal(w.get('unclaimed.size'), 500);
    assert.equal(w.get('unclaimed.has("d99")'), false);
});

test('Lem pages and runtime are never answered by the worker, navigations included', () => {
    const w = load();
    for (const e of [
        fetchEvent({ path: '/__bb/start' }), fetchEvent({ path: '/__bb/clear' }),
        fetchEvent({ path: '/__bitbang__/app-frame.js', mode: 'cors', destination: 'script' }),
        fetchEvent({ path: '/__bb/start', destination: 'document' }),
    ]) {
        w.listeners.fetch(e);
        assert.equal(e.responded, null, e.request.url);
    }
});

test('an app address opened at top level is answered from one fixed path, and neither the network nor the app is told it', async () => {
    const w = load();
    const asked = connectionFrame(w, { headers: { 'content-type': 'text/html' } });
    const e = fetchEvent({ path: '/canary-path?canary=query', destination: 'document' });
    w.listeners.fetch(e);
    assert.equal(await (await e.responded).text(), 'from the network');
    const post = fetchEvent({ path: '/canary-path', destination: 'document', method: 'POST' });
    w.listeners.fetch(post);
    const refused = await post.responded;
    assert.equal(refused.status, 403);
    assert.equal(refused.headers.get('content-security-policy'), "default-src 'none'; frame-ancestors 'none'");
    assert.deepEqual(w.calls.fetched.map(([to, o]) => [to, o?.referrerPolicy]), [['/__bb/open', 'no-referrer']]);
    assert.deepEqual(asked, []);
});

test('an unattributed navigation keeps none of the Set-Cookie it gets; an attributed one does', async () => {
    const w = load();
    const asked = connectionFrame(w, { headers: { 'content-type': 'text/plain', 'Set-Cookie': ['planted=1; Path=/'] } });
    const foreign = fetchEvent({ path: '/set-evil' });
    w.listeners.fetch(foreign);
    await (await foreign.responded).text();
    await settle();
    assert.equal(asked[0].attributed, false);
    assert.equal(w.get('JSON.stringify(cookieJar.get(JAR_KEY) ?? [])'), '[]', 'an unattributed response planted a cookie');
    page(w, '/');
    const own = fetchEvent({ path: '/set-mine', clientId: 'page-/' });
    w.listeners.fetch(own);
    await (await own.responded).text();
    await settle();
    assert.equal(asked[1].attributed, true);
    assert.match(w.get('JSON.stringify(cookieJar.get(JAR_KEY) ?? [])'), /planted/);
});

// A worker's request carries no Accept-Encoding of the browser's: the worker offers the encodings
// it decodes itself, so an app compresses its answers over the link. Cookies and the referrer go
// exactly as before: the jar's only to an attributed request.
test('every request offers gzip and deflate, and only an attributed one carries the jar and the referrer', async () => {
    const w = load();
    const asked = connectionFrame(w, { headers: { 'content-type': 'text/plain', 'Set-Cookie': ['mine=1; Path=/'] } });
    const foreign = fetchEvent({ path: '/a' });
    foreign.request.headers = new Headers({ 'accept-encoding': 'br' });
    w.listeners.fetch(foreign);
    await (await foreign.responded).text();
    page(w, '/');
    for (const path of ['/b', '/c']) {
        const own = fetchEvent({ path, mode: 'cors', destination: 'script', clientId: 'page-/', referrer: `${ORIGIN}/` });
        w.listeners.fetch(own);
        await (await own.responded).text();
        await settle();
    }
    assert.deepEqual(asked.map((m) => m.headers['accept-encoding']), ['gzip, deflate', 'gzip, deflate', 'gzip, deflate']);
    assert.deepEqual(asked.map((m) => Object.keys(m.headers).filter((k) => k.toLowerCase() === 'accept-encoding').length), [1, 1, 1]);
    assert.deepEqual(asked.map((m) => m.attributed), [false, true, true]);
    assert.equal(asked[0].headers.cookie, undefined);
    assert.equal(asked[0].headers.referer, undefined);
    assert.equal(asked[2].headers.cookie, 'mine=1');
    assert.equal(asked[2].headers.referer, `${ORIGIN}/`);
});

// What the app compressed reaches the page as the app wrote it. An encoding the worker does not
// decode (br, from an app that ignores what was offered) is passed on as it is today: the bytes
// unchanged, with their Content-Encoding, which the page cannot read.
for (const [encoding, decoded] of [['gzip', true], ['deflate', true], ['br', false]]) {
    test(`a ${encoding} answer is ${decoded ? 'decoded for the page' : 'passed on as it came'}`, async () => {
        const text = 'export default "' + 'x'.repeat(5000) + '";\n';
        const raw = new TextEncoder().encode(text);
        const wire = decoded
            ? new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream(encoding))).arrayBuffer())
            : new Uint8Array([0x1b, 0x2a, 0x00, 0xf8, 0x8d, 0x94, 0x6e, 0xde]);
        const w = load();
        page(w, '/');
        w.windows.push({
            id: 'conn', url: `${ORIGIN}/__bb/start`, focused: true, visibilityState: 'visible',
            postMessage(msg, ports) {
                if (msg.type === 'connection_state') { ports[0].postMessage({ connected: true }); return; }
                if (msg.type !== 'proxy_request') return;
                const port = ports[0];
                port.postMessage({ type: 'proxy_headers', status: 200, upstream: 'http://127.0.0.1:8080',
                    headers: { 'Content-Type': 'text/javascript', 'Content-Encoding': encoding, 'Content-Length': String(wire.byteLength) } });
                port.postMessage({ type: 'proxy_chunk', data: wire.slice() });
                port.postMessage({ type: 'proxy_end' });
            },
        });
        const e = fetchEvent({ path: '/m.js', mode: 'cors', destination: 'script', clientId: 'page-/' });
        w.listeners.fetch(e);
        const r = await e.responded;
        const got = new Uint8Array(await r.arrayBuffer());
        if (decoded) {
            assert.equal(new TextDecoder().decode(got), text);
            assert.equal(r.headers.get('content-encoding'), null);
            assert.equal(r.headers.get('content-length'), null);
        } else {
            assert.deepEqual(got, wire);
            assert.equal(r.headers.get('content-encoding'), 'br');
        }
    });
}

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
    // It submits no form: Firefox trims its referrer to the bare origin.
    assert.match(served.headers.get('content-security-policy'), /^sandbox allow-scripts allow-forms\b.*, form-action 'none'$/);
    await settle();
    // A window at that URL stands for an engine that counted it anyway.
    page(w, '/upload/x');
    const post = fetchEvent({ path: '/api', method: 'POST', referrer: `${ORIGIN}/upload/x` });
    w.listeners.fetch(post);
    assert.equal((await post.responded).status, 403, 'the sandboxed document was attributed');
});

test('wipe drops the jar and the worker stops answering', async () => {
    const w = load();
    w.get(`cookieJar.set(JAR_KEY, [{ name: 'sid', value: 'x', path: '/', expires: null, httpOnly: true }])`);
    // Still waiting for the jar to be read when the wipe comes.
    w.listeners.message({ data: { type: 'cookie_write', value: 'late=1; Path=/' }, waitUntil() {} });
    w.listeners.message({ data: { type: 'wipe' }, ports: [], waitUntil() {} });
    await settle();
    assert.equal(w.get('cookieJar.size'), 0);
    const e = fetchEvent({ path: '/x', mode: 'cors', destination: '' });
    w.listeners.fetch(e);
    assert.equal((await e.responded).status, 503, 'a wiped worker answered');
});

// A sign-out reads the origin back empty right after the wipe: a cookie written later would stay in
// the browser unseen.
const wipe = (w) => {
    const ch = new UnrefChannel();
    let answered = false;
    ch.port1.onmessage = () => { answered = true; };
    w.listeners.message({ data: { type: 'wipe' }, ports: [ch.port2], waitUntil() {} });
    return () => answered;
};

test('a wipe answers once a cookie being written has landed, and leaves nothing of it', async () => {
    const w = load();
    await settle();
    let land;
    w.disk.held = new Promise((r) => { land = r; });
    w.listeners.message({ data: { type: 'cookie_write', value: 'sid=1; Path=/' }, waitUntil() {} });
    await settle();
    const answered = wipe(w);
    await settle();
    assert.equal(answered(), false, 'the wipe answered with a write under way');
    land();
    await settle();
    assert.equal(answered(), true);
    assert.deepEqual([...w.store.keys()], []);
});

// The worker reads the jar as it starts, and a wipe can be what starts it.
const JAR = '/__bitbang__/cookie-jar';
const keptJar = () => new Map([['bitbang-cookies', new Map([[JAR, new Response(JSON.stringify({
    device: [{ name: 'sid', value: 'old', path: '/', expires: Date.now() + 3_600_000, httpOnly: true }],
}))]])]]);

test('a wipe that comes while the jar is read leaves no cookie in memory', async () => {
    const read = load({ store: keptJar() });
    await settle();
    assert.equal(read.get('cookieJar.size'), 1, 'the jar was not read at all');
    const w = load({ store: keptJar() });
    wipe(w);
    await settle();
    assert.equal(w.get('cookieJar.size'), 0);
});

test('a worker that nobody could ask hears of the clear, and writes nothing of the jar it had read', async () => {
    // Whatever starts it, and also when it has read the jar long since.
    const starts = {
        install: (w) => w.listeners.install(),
        activate: (w) => w.listeners.activate({ waitUntil() {} }),
        fetch: (w) => w.listeners.fetch(fetchEvent({ path: '/x', mode: 'cors', destination: '' })),
        message: (w) => w.listeners.message({ data: { type: 'cookie_write', value: 'first=1; Path=/' }, waitUntil() {} }),
        nothing: settle,
    };
    for (const [how, start] of Object.entries(starts)) {
        const w = load({ store: keptJar() });
        assert.equal(w.heard['lem-wipe'].reads, 0, 'it listens only after a read');
        await start(w);
        w.store.clear();
        w.heard['lem-wipe'].onmessage({ data: 'wipe' });
        w.listeners.message({ data: { type: 'cookie_write', value: 'late=1; Path=/' }, waitUntil() {} });
        await settle();
        assert.equal(w.get('cookieJar.size'), 0, how);
        assert.deepEqual([...w.store.keys()], [], how);
    }
});

test('a request begun just before a wipe that comes while the jar is read carries no cookie after it', async () => {
    const w = load({ store: keptJar() });
    const asked = connectionFrame(w, { headers: {} });
    const e = fetchEvent({ path: '/x', mode: 'cors', destination: '', clientId: 'p' });
    w.listeners.fetch(e);
    wipe(w);
    await e.responded;
    assert.deepEqual(asked.map((a) => a.headers.cookie), [undefined]);
});

test('every write to Cache Storage goes through the one place a wipe closes', () => {
    assert.equal(SRC.split('caches.open(').length - 1, 1);
    assert.equal(SRC.split('.put(').length - 1, 1);
});

test("a wipe leaves nothing of the kept list of documents, in what a sign-out reads back", async () => {
    const w = load();
    const [t1] = twoTabs(w);
    await settle();
    assert.ok(await listed(w.store), 'no list was kept');
    let land;
    w.disk.held = new Promise((r) => { land = r; });
    t1.tell('doc-1b');
    await settle();
    const answered = wipe(w);
    land();
    await settle();
    assert.equal(answered(), true);
    t1.tell('doc-1c');
    await settle();
    assert.deepEqual([...w.store.keys()], []);
});

test('a write asked for before a wipe, whose turn comes after it, does not begin', async () => {
    const w = load();
    let land;
    w.disk.held = new Promise((r) => { land = r; });
    tabFrame(w, 'conn-1').tell('doc-1');
    const answered = wipe(w);
    await settle();
    assert.equal(answered(), true);
    land();
    await settle();
    assert.deepEqual([...w.store.keys()], []);
});

test("an app's answer that sets a cookie after the wipe writes nothing", async () => {
    const w = load();
    page(w, '/');
    let port;
    w.windows.push({
        id: 'conn', url: `${ORIGIN}/__bb/start`, focused: true, visibilityState: 'visible',
        postMessage(msg, ports) {
            if (msg.type === 'connection_state') ports[0].postMessage({ connected: true });
            else if (msg.type === 'proxy_request') port = ports[0];
        },
    });
    const e = fetchEvent({ path: '/login', mode: 'cors', destination: '', clientId: 'page-/' });
    w.listeners.fetch(e);
    await settle();
    const answered = wipe(w);
    await settle();
    assert.equal(answered(), true);
    port.postMessage({ type: 'proxy_headers', status: 200, upstream: 'http://127.0.0.1:8080', headers: { 'set-cookie': 'sid=1; Path=/' } });
    port.postMessage({ type: 'proxy_end' });
    const got = (await e.responded).headers;
    await settle();
    assert.deepEqual([...w.store.keys()], []);
    assert.equal(w.get('cookieJar.size'), 0, 'the wiped worker keeps the cookie in memory');
    assert.deepEqual([got.get('set-cookie'), got.get('x-bb-set-cookie')], [null, null], 'the page was given the cookie');
});

// A browser started again: a session cookie of its last session is on the disk.
function restarted(o) {
    const jar = JSON.stringify({ device: [{ name: 'old', value: '1', path: '/', expires: null, httpOnly: false }] });
    const w = load({ store: new Map([['bitbang-cookies', new Map([['/__bitbang__/cookie-jar', new Response(jar)]])]]), ...o });
    const conn = tabFrame(w, 'conn');
    const sent = [];
    const { postMessage } = conn;
    conn.postMessage = (msg, ports) => {
        if (msg.type === 'proxy_request') sent.push(msg.headers.cookie);
        postMessage(msg, ports);
    };
    const kept = (key) => w.store.get('bitbang-cookies').get(`/__bitbang__/${key}`)?.clone().text();
    const say = (data, ports) => w.listeners.message({ data, ports, source: { id: 'conn' }, waitUntil() {} });
    return { w, conn, sent, kept, say, clients: w.get('self').clients, caches: w.get('caches') };
}
const settled = () => new Promise((resolve) => setTimeout(resolve, 20));
const NOT_CLEARED = /cookies of the last browser session could not be cleared/;

// Holds back what the sweep reads, until it is let go.
function slowSweep({ caches }) {
    const { match } = caches;
    let letGo;
    const gate = new Promise((resolve) => { letGo = resolve; });
    caches.match = async (...a) => { await gate; return match(...a); };
    return letGo;
}

test('an app opened as the sweep of session cookies still runs sends none of the old ones, and keeps those it is given', async () => {
    const r = restarted();
    r.conn.headers['set-cookie'] = 'sid=new; Path=/; HttpOnly';
    const letGo = slowSweep(r);
    r.say({ type: 'started' });
    const first = ask(r.w, navigation('/', 'doc'));
    await settled();
    letGo();
    await first;
    await ask(r.w, { path: '/me', clientId: 'doc' });
    assert.deepEqual(r.sent, [undefined, 'sid=new']);
});

test('page script reads none of the old cookies as the sweep still runs, and the cookie it writes then is kept', async () => {
    const r = restarted();
    await settled();
    const letGo = slowSweep(r);
    r.say({ type: 'started' });
    const { port1, port2 } = new UnrefChannel();
    const read = new Promise((resolve) => { port1.onmessage = (e) => resolve(e.data.cookies); });
    r.say({ type: 'get_cookies', path: '/' }, [port2]);
    r.say({ type: 'cookie_write', value: 'js=1' });
    await settled();
    letGo();
    assert.equal(await read, '');
    await ask(r.w, navigation('/', 'doc'));
    assert.deepEqual(r.sent, ['js=1']);
});

test('a jar that is never read holds no request for good: it is refused, and says so', { timeout: 5000 }, async () => {
    const timers = { setTimeout: (fn, ms, ...a) => setTimeout(fn, ms === 10_000 ? 10 : ms, ...a), clearTimeout };
    const r = restarted({ timers, unread: '/__bitbang__/cookie-jar' });
    r.say({ type: 'started' });
    assert.match(await ask(r.w, navigation('/', 'doc')), NOT_CLEARED);
    assert.deepEqual(r.sent, []);
});

test('requests wait for the sweep to drop the old cookies, not for the disk to have it', { timeout: 5000 }, async () => {
    const r = restarted();
    await settled();
    r.w.disk.held = new Promise(() => {});
    r.say({ type: 'started' });
    await ask(r.w, navigation('/', 'doc'));
    assert.deepEqual(r.sent, [undefined]);
});

for (const [what, breaks] of [
    ['fails', (r) => {
        const { matchAll } = r.clients;
        r.clients.matchAll = async () => { r.clients.matchAll = matchAll; throw new Error('gone'); };
    }],
    ['never ends', (r) => {
        const { match } = r.caches;
        r.caches.match = () => { r.caches.match = match; return new Promise(() => {}); };
    }],
]) {
    test(`a sweep that ${what} sends the app nothing and says so, and the next start page's sweeps the old cookies`, { timeout: 5000 }, async () => {
        const timers = { setTimeout: (fn, ms, ...a) => setTimeout(fn, ms === 10_000 ? 10 : ms, ...a), clearTimeout };
        const r = restarted({ timers });
        await settled();
        breaks(r);
        r.say({ type: 'started' });
        await settled();
        assert.match(await ask(r.w, navigation('/', 'doc')), NOT_CLEARED);
        r.say({ type: 'alive' });
        await settled();
        assert.equal(await r.kept('alive'), undefined, 'noted as alive, no sweep would come for 5 min');
        assert.deepEqual(r.sent, []);
        // Another tab is open now, and that spares no cookie the sweep still owes.
        tabFrame(r.w, 'conn-2', { focused: false });
        r.w.windows.push(r.w.windows.shift());
        r.say({ type: 'started' });
        await ask(r.w, navigation('/', 'doc'));
        await settled();
        assert.deepEqual(r.sent, [undefined]);
        assert.equal(await r.kept('cookie-jar'), '{}');
        assert.notEqual(await r.kept('alive'), undefined);
    });
}

test('a sweep the disk did not take is not noted as done, and the next start page writes it', async () => {
    const r = restarted();
    r.w.disk.held = Promise.reject(new Error('full'));
    r.w.disk.held.catch(() => {});
    r.say({ type: 'started' });
    await settled();
    r.w.disk.held = null;
    r.say({ type: 'alive' });
    await settled();
    assert.match(await r.kept('cookie-jar'), /old/);
    assert.equal(await r.kept('alive'), undefined);
    r.say({ type: 'started' });
    await settled();
    assert.equal(await r.kept('cookie-jar'), '{}');
    assert.notEqual(await r.kept('alive'), undefined);
});

// The browser stopped the idle worker: another starts with the same disk and the same pages open.
function again(r) {
    const next = restarted({ store: r.w.store });
    next.w.windows.splice(0, next.w.windows.length, next.conn, ...r.w.windows.filter((c) => c.id !== 'conn'));
    return next;
}
const failSweep = (r) => { r.clients.matchAll = async () => { throw new Error('gone'); }; };

for (const pings of [0, 1]) {
    test(`after a sweep that failed, a worker stopped and started ${pings ? 'by a ping ' : ''}sends none of the old cookies`, async () => {
        const first = restarted();
        failSweep(first);
        first.say({ type: 'started' });
        await settled();
        let r = again(first);
        if (pings) {
            r.say({ type: 'alive' });
            await settled();
            r = again(r);
        }
        await ask(r.w, navigation('/', 'doc'));
        assert.deepEqual(r.sent, [undefined]);
    });
}

test('a computer that slept keeps its session cookies: the page open then is still open', async () => {
    const first = restarted();
    first.say({ type: 'started' });
    first.say({ type: 'cookie_write', value: 'sid=1' });
    await settled();
    const cache = first.w.store.get('bitbang-cookies');
    const { headers } = cache.get('/__bitbang__/alive');
    cache.set('/__bitbang__/alive', new Response(String(Date.now() - 60 * 60 * 1000), { headers }));
    const r = again(first);
    await ask(r.w, navigation('/', 'doc'));
    assert.deepEqual(r.sent, ['sid=1']);
    r.w.windows.splice(r.w.windows.indexOf(r.conn), 1);
    const later = again(r);
    later.conn.id = 'conn-new';
    await ask(later.w, navigation('/', 'doc'));
    assert.deepEqual(later.sent, [undefined], 'precondition: with that page closed they are swept');
});

test('a cookie that a page writes after a sweep failed is kept', async () => {
    const r = restarted();
    const { matchAll } = r.clients;
    failSweep(r);
    r.say({ type: 'started' });
    r.say({ type: 'cookie_write', value: 'keep=1; Max-Age=600' });
    await settled();
    r.clients.matchAll = matchAll;
    r.say({ type: 'started' });
    await ask(r.w, navigation('/', 'doc'));
    assert.deepEqual(r.sent, ['keep=1']);
});

test('a worker that starts where nothing is kept writes nothing', async () => {
    const w = load();
    await settled();
    assert.deepEqual([...w.store.keys()], []);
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

test('a page that asks for a claim is told whether the worker controls it', async () => {
    const w = load();
    const conn = tabFrame(w, 'conn');
    const told = [];
    for (conn.controlled of [false, true]) {
        const waits = [];
        w.listeners.message({ data: { type: 'claim' }, source: { id: 'conn' }, ports: [{ postMessage: (m) => told.push(m.controls) }], waitUntil: (p) => waits.push(p) });
        await Promise.all(waits);
    }
    assert.deepEqual(told, [false, true]);
});

// WebKit hands a Blob body over as one chunk. Sent whole, it bypasses the
// upload credit, and a large upload over a slow relay times out.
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

// A clock the test moves: the worker's timers run only when it says.
function clock() {
    let now = 0;
    let next = 1;
    const due = new Map();
    return {
        setTimeout: (fn, ms = 0) => { due.set(next, { at: now + ms, fn }); return next++; },
        clearTimeout: (id) => { due.delete(id); },
        advance(ms) {
            now += ms;
            for (const [id, t] of [...due].sort((a, b) => a[1].at - b[1].at)) {
                if (t.at > now || !due.has(id)) continue;
                due.delete(id);
                t.fn();
            }
        },
    };
}

// The connection frame holds a page's requests past its stream cap; on a slow link the later ones
// wait there for the earlier ones' answers to end. That wait is no sign the machine is not
// answering: a request that waited 40 s and then went is answered, not given a 504.
for (const queued of [true, false]) {
    test(`the 30 s deadline for an answer counts from the request's start in the frame (${queued ? 'after a wait in its queue' : 'at once'})`, async () => {
        const c = clock();
        const w = load({ timers: c });
        page(w, '/');
        let port = null;
        w.windows.push({
            id: 'conn', url: `${ORIGIN}/__bb/start`, focused: true, visibilityState: 'visible',
            postMessage(msg, ports) {
                if (msg.type === 'connection_state') { ports[0].postMessage({ connected: true }); return; }
                if (msg.type !== 'proxy_request') return;
                port = ports[0];
                if (queued) port.postMessage({ type: 'proxy_queued' });
            },
        });
        const e = fetchEvent({ path: '/_app/chunk.js', mode: 'cors', destination: 'script', clientId: 'page-/' });
        w.listeners.fetch(e);
        let answered = null;
        e.responded.then((r) => { answered = r; });
        for (let i = 0; i < 10 && port === null; i++) await settle();
        assert.ok(port, 'the request reached the frame');
        if (queued) {
            c.advance(40_000);
            await settle();
            assert.equal(answered, null, 'given up while it waited its turn');
            port.postMessage({ type: 'proxy_begun' });
            await settle();
        }
        c.advance(29_000);
        await settle();
        assert.equal(answered, null, 'given up before 30 s of its start');
        c.advance(1_001);
        await settle();
        assert.equal(answered?.status, 504);
    });
}

// The wait in the queue has a bound of its own: an app that holds every stream open must not keep
// its later requests, and the worker, waiting for good.
test('a request that waits in the queue for 5 minutes is answered 504', async () => {
    const c = clock();
    const w = load({ timers: c });
    page(w, '/');
    let port = null;
    w.windows.push({
        id: 'conn', url: `${ORIGIN}/__bb/start`, focused: true, visibilityState: 'visible',
        postMessage(msg, ports) {
            if (msg.type === 'connection_state') { ports[0].postMessage({ connected: true }); return; }
            if (msg.type !== 'proxy_request') return;
            port = ports[0];
            port.postMessage({ type: 'proxy_queued' });
        },
    });
    const e = fetchEvent({ path: '/_app/chunk.js', mode: 'cors', destination: 'script', clientId: 'page-/' });
    w.listeners.fetch(e);
    let answered = null;
    e.responded.then((r) => { answered = r; });
    for (let i = 0; i < 10 && port === null; i++) await settle();
    c.advance(299_000);
    await settle();
    assert.equal(answered, null, 'given up before 5 minutes in the queue');
    c.advance(1_001);
    await settle();
    assert.equal(answered?.status, 504);
});

// A range counts identity bytes, so it asks for no compression.
test('a range request asks the app for identity', async () => {
    const w = load();
    const asked = connectionFrame(w, { headers: { 'content-type': 'video/mp4' } });
    page(w, '/');
    const e = fetchEvent({ path: '/v.mp4', mode: 'cors', destination: 'video', clientId: 'page-/' });
    e.request.headers = new Headers({ range: 'bytes=0-99' });
    w.listeners.fetch(e);
    await (await e.responded).arrayBuffer();
    assert.equal(asked[0].headers['accept-encoding'], 'identity');
});

// An empty answer marked as compressed (a HEAD, an empty file) reaches the page as an empty answer.
for (const method of ['GET', 'HEAD']) {
    test(`an empty gzip answer to ${method} is an empty answer, not an error`, async () => {
        const w = load();
        page(w, '/');
        w.windows.push({
            id: 'conn', url: `${ORIGIN}/__bb/start`, focused: true, visibilityState: 'visible',
            postMessage(msg, ports) {
                if (msg.type === 'connection_state') { ports[0].postMessage({ connected: true }); return; }
                if (msg.type !== 'proxy_request') return;
                ports[0].postMessage({ type: 'proxy_headers', status: 200, upstream: 'http://127.0.0.1:8080',
                    headers: { 'Content-Type': 'text/plain', 'Content-Encoding': 'gzip' } });
                ports[0].postMessage({ type: 'proxy_end' });
            },
        });
        const e = fetchEvent({ path: '/empty', mode: 'cors', destination: '', clientId: 'page-/', method });
        w.listeners.fetch(e);
        const r = await e.responded;
        assert.equal(r.status, 200);
        assert.equal((await r.arrayBuffer()).byteLength, 0);
    });
}

// The documents the worker builds (reframe, newTabPage) name the tab shell,
// t<core>, as one more frame ancestor only where own tabs are on.
const TAB = 'https://tsm3vct53mexzblbhcgon.u.lem.test';
const builtCsp = (w) => [
    w.get(`reframe({ 'Content-Security-Policy': "frame-ancestors 'none'; script-src 'self'" }, null)[0]`),
    w.get(`newTabPage('https://evil.test/').headers.get('Content-Security-Policy')`),
];

test("own tabs off: the worker's documents name the dashboard alone, as before", () => {
    for (const w of [load(), load({ ownTab: '' })]) {
        assert.deepEqual(builtCsp(w), ["frame-ancestors 'self' https://app.lem.test", "default-src 'none'; frame-ancestors 'self' https://app.lem.test"]);
    }
});

test("own tabs on: the worker's documents add exactly t<own core>", () => {
    assert.deepEqual(builtCsp(load({ ownTab: 'on' })), [`frame-ancestors 'self' https://app.lem.test ${TAB}`,
        `default-src 'none'; frame-ancestors 'self' https://app.lem.test ${TAB}`]);
    assert.equal(load({ ownTab: 'on', origin: `${ORIGIN}:8443` }).get('TAB_ORIGIN'), `${TAB}:8443`);
    // Only an a host under the suffix has a shell.
    for (const origin of ['https://rsm3vct53mexzblbhcgon.u.lem.test', 'https://tsm3vct53mexzblbhcgon.u.lem.test',
        'https://asm3vct53mexzblbhcgon.u.lem.test.evil.test', 'https://asm3vct53mexzblbhcgon.x.lem.test', 'https://evil.test']) {
        const w = load({ ownTab: 'on', origin });
        assert.equal(w.get('TAB_ORIGIN'), null, origin);
        assert.equal(w.get('FRAME_ANCESTORS'), "frame-ancestors 'self' https://app.lem.test", origin);
    }
});

// The shims come from the network, which is the control plane: an app page's own path and query,
// which the document's same-origin referrer would name, must not go with them.
test("the shims a page is given load with no referrer, so the app page's address never reaches the control plane", () => {
    const w = load();
    for (const nonce of ['', 'abc123']) {
        const html = w.get(`pagePreamble(${JSON.stringify(nonce)}, 'x')`);
        const tags = html.match(/<script [^>]*src=[^>]*>/g) ?? [];
        assert.equal(tags.length, 2, html);
        for (const tag of tags) assert.match(tag, /\breferrerpolicy="no-referrer"/, tag);
    }
});
