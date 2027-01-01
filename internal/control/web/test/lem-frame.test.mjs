// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { D_TO_F, MAX_ICE_PER_CID, ResourceFrame, iceServersFor, offerMode, relayTiers, relayUrlTier, selectedPath } from '../lem-frame.js';
import { FLAG_SYN, SwspChannel } from '../connection.js';
import { encodeBase64Url } from '../lem-protocol.js';
import { FRAME_CONTRACT } from '../lem-wire.js';

const ROOT = new URL('../../../../', import.meta.url);
const origins = JSON.parse(readFileSync(new URL('protocol/vectors/origin-v1.json', ROOT), 'utf8'));
const byId = (id) => origins.labels.find((l) => l.id === id);
const CP = 'https://app.lem.test';
const CONFIG = { cpOrigin: CP, suffix: origins.origin_suffix, port: '', build: '0123456789ab' };
const CID = encodeBase64Url(new Uint8Array(16).fill(7));

// Everything the frame waits for ends in this thread but the digests, which run on others and take
// as long as a busy machine makes them.
let digests = 0;
const { digest } = crypto.subtle;
crypto.subtle.digest = async (...args) => {
    digests++;
    try { return await digest.apply(crypto.subtle, args); } finally { digests--; }
};
/** Until the frame has nothing left to do: only then does what is not there stay away. Its timers
 * are not waited for. */
const settle = async () => {
    for (let idle = 0; idle < 3; idle++) {
        await new Promise((r) => setImmediate(r));
        if (digests > 0) idle = -1;
    }
};

const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, '0').toUpperCase()).join(':');
const sdpWith = (fp) => `v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=fingerprint:sha-256 ${hex(fp)}\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=mid:0\r\n`;

let certSeq = 0;
class FakePC {
    static instances = [];
    static answerFp = null;
    static sldGate = null;
    static gathers = 'complete';
    static async generateCertificate() {
        certSeq++;
        return { fp: new Uint8Array(32).fill(certSeq) };
    }
    constructor(cfg) {
        this.cfg = cfg;
        // As the browser: one made for the connection where none is given.
        this.cert = cfg.certificates?.[0] ?? { fp: new Uint8Array(32) };
        this.srd = [];
        this.added = [];
        this.closed = false;
        this.remoteDescription = null;
        this.connectionState = 'new';
        this.iceGatheringState = FakePC.gathers;
        FakePC.instances.push(this);
    }
    createDataChannel() {}
    getConfiguration() { return { ...this.cfg }; }
    setConfiguration(c) {
        // As the browser: the certificates cannot change.
        if (c.certificates !== undefined && c.certificates[0] !== this.cert) throw new Error('InvalidModificationError');
        (this.configured ??= []).push(c);
        this.cfg = { ...this.cfg, ...c };
    }
    async createOffer() { return { type: 'offer', sdp: sdpWith(this.cert.fp) }; }
    async setRemoteDescription(d) { this.srd.push(d); this.remoteDescription = d; }
    async createAnswer() { return { type: 'answer', sdp: sdpWith(FakePC.answerFp ?? this.cert.fp) }; }
    async setLocalDescription(d) { if (FakePC.sldGate) await FakePC.sldGate; this.localDescription = d; }
    async addIceCandidate(c) { this.added.push(c); }
    async getStats() {
        return new Map([
            ['t', { type: 'transport', selectedCandidatePairId: 'p' }],
            ['p', { type: 'candidate-pair', localCandidateId: 'l', remoteCandidateId: 'r' }],
            ['l', { type: 'local-candidate', candidateType: this.cfg.iceTransportPolicy === 'relay' ? 'relay' : 'host' }],
            ['r', { type: 'remote-candidate', candidateType: 'host' }],
        ]);
    }
    close() { this.closed = true; }
}

function setup({ kind = 'terminal', host = byId('terminal').host, topLevel = false, config = CONFIG, loc = {}, hooks = {}, relayFallbackMs, retireGraceMs, gathers = 'complete' } = {}) {
    FakePC.instances = [];
    FakePC.gathers = gathers;
    FakePC.answerFp = null;
    FakePC.sldGate = null;
    const posted = [];
    const parent = { postMessage: (msg, origin) => posted.push({ msg, origin }) };
    const listeners = [];
    const others = {};
    const win = {
        location: { hostname: host, port: '', protocol: 'https:', ...loc },
        addEventListener: (type, fn) => {
            if (type === 'message') listeners.push(fn);
            else (others[type] ??= []).push(fn);
        },
    };
    win.parent = topLevel ? win : parent;
    win.top = win.parent;
    const sessions = [];
    const frame = new ResourceFrame({
        kind, win, rtc: { RTCPeerConnection: FakePC }, config,
        hooks: { onSession: (s) => sessions.push(s), ...hooks },
        ...(relayFallbackMs === undefined ? {} : { relayFallbackMs }),
        ...(retireGraceMs === undefined ? {} : { retireGraceMs }),
    });
    const started = frame.start();
    const send = (data, { source = parent, origin = CP, ports = [] } = {}) => {
        for (const fn of listeners) fn({ data, source, origin, ports });
    };
    const fire = (type, event) => { for (const fn of others[type] ?? []) fn(event); };
    return { frame, posted, send, parent, started, sessions, fire, types: () => posted.map((p) => p.msg.t) };
}

const initFor = (id, kind = 'terminal') => {
    const v = byId(id);
    const m = { v: 1, t: 'init', kind, user_id: v.user_id, machine_id: v.machine_id, resource_id: v.resource_id };
    if (kind === 'app') m.upstream = { port: 8080, family: 'v4' };
    return m;
};

test('inert at top level: no ready, no listener', () => {
    const s = setup({ topLevel: true });
    assert.equal(s.started, false);
    assert.equal(s.posted.length, 0);
});

test('inert below anything but the top: parent must be top', () => {
    FakePC.instances = [];
    const posted = [];
    const top = { postMessage: () => {} };
    const parent = { postMessage: (msg, origin) => posted.push({ msg, origin }) };
    const win = { location: { hostname: byId('terminal').host, port: '', protocol: 'https:' }, addEventListener() {}, parent, top };
    const frame = new ResourceFrame({ kind: 'terminal', win, rtc: { RTCPeerConnection: FakePC }, config: CONFIG });
    assert.equal(frame.start(), false);
    assert.equal(frame.state, 'inert');
    assert.equal(posted.length, 0);
});

test('ready names the build and the exact dashboard origin', () => {
    const s = setup();
    assert.deepEqual(s.posted, [{ msg: { v: 1, t: 'ready', build: '0123456789ab' }, origin: CP }]);
});

test('init from the wrong origin, the wrong source, or with ports is ignored', async () => {
    const s = setup();
    s.send(initFor('terminal'), { origin: 'https://evil.test' });
    s.send(initFor('terminal'), { source: { postMessage() {} } });
    s.send(initFor('terminal'), { ports: [{}] });
    await settle();
    assert.equal(s.frame.state, 'waiting');
    s.send(initFor('terminal'));
    await settle();
    assert.equal(s.frame.state, 'ready');
});

test('unknown keys, own __proto__, wrong types and F->D types are dropped', async () => {
    const s = setup();
    s.send({ ...initFor('terminal'), extra: 1 });
    s.send(JSON.parse(`{"v":1,"t":"init","kind":"terminal","user_id":"u","machine_id":"m","resource_id":"${byId('terminal').resource_id}","__proto__":{}}`));
    s.send({ ...initFor('terminal'), v: 2 });
    for (const t of ['ready', 'fp', 'answer', 'state', 'cleared']) s.send({ v: 1, t });
    await settle();
    assert.equal(s.frame.state, 'waiting');
});

test('init for another resource leaves the frame inert for good', async () => {
    const s = setup();
    s.send(initFor('other-machine', 'app'));
    await settle();
    assert.equal(s.frame.state, 'inert');
    s.send(initFor('terminal'));
    s.send({ v: 1, t: 'prepare' });
    await settle();
    assert.equal(s.frame.state, 'inert');
    assert.deepEqual(s.types(), ['ready']);
});

test('an app init at a terminal host, and a terminal init at an app host, are refused', async () => {
    const a = setup({ kind: 'terminal', host: byId('base-app').host });
    a.send(initFor('base-app', 'app'));
    await settle();
    assert.equal(a.frame.state, 'inert');
    const b = setup({ kind: 'app', host: byId('base-app').host });
    b.send(initFor('base-app', 'app'));
    await settle();
    assert.equal(b.frame.state, 'ready');
    assert.equal(b.frame.upstreamOrigin, 'http://127.0.0.1:8080');
});

test('a second init is ignored', async () => {
    const s = setup();
    s.send(initFor('terminal'));
    await settle();
    // Another terminal's, so that the schema takes it and only the frame itself can refuse it.
    s.send(initFor('terminal-same-ulid'));
    await settle();
    assert.equal(s.frame.state, 'ready');
    assert.equal(s.frame.resourceId, byId('terminal').resource_id);
});

test('init only matches the configured port', async () => {
    const s = setup();
    s.frame.win.location.port = '8443';
    s.send(initFor('terminal'));
    await settle();
    assert.equal(s.frame.state, 'inert');
});

async function ready(opts = {}) {
    const s = setup(opts);
    s.send(initFor('terminal'));
    await settle();
    s.send({ v: 1, t: 'prepare' });
    await settle();
    return s;
}

const offer = (over = {}) => ({ v: 1, t: 'offer', cid: CID, sdp: sdpWith(new Uint8Array(32).fill(0xaa)), ice_servers: [], transport: 'auto', ...over });

test('a frame that failed answers every offer failed and makes no connection', async () => {
    const s = await ready();
    const pcs = FakePC.instances.length;
    s.frame.fail();
    s.send(offer());
    await settle();
    assert.equal(FakePC.instances.length, pcs, 'no peer connection for the offer');
    assert.deepEqual(s.posted.filter((p) => p.msg.t === 'state').map((p) => p.msg), [{ v: 1, t: 'state', cid: CID, s: 'failed' }]);
    assert.ok(!s.types().includes('answer'));
});

test('a frame that failed answers a prepare with no fingerprint, so no permit is asked for', async () => {
    const s = setup();
    s.send(initFor('terminal'));
    await settle();
    s.frame.fail();
    s.send({ v: 1, t: 'prepare' });
    await settle();
    assert.ok(!s.types().includes('fp'));
    assert.equal(s.frame.cert, null);
});

test('a frame that fails while its certificate is being made reports no fingerprint either', async (t) => {
    const make = FakePC.generateCertificate;
    let made;
    t.mock.method(FakePC, 'generateCertificate', () => new Promise((r) => { made = r; }));
    const s = setup();
    s.send(initFor('terminal'));
    await settle();
    s.send({ v: 1, t: 'prepare' });
    await settle();
    s.frame.fail();
    made(await make());
    await settle();
    assert.ok(!s.types().includes('fp'));
    assert.equal(s.frame.cert, null);
});

test('prepare reports the certificate fingerprint from a throwaway offer', async () => {
    const s = await ready();
    const fp = s.posted.find((p) => p.msg.t === 'fp');
    assert.ok(fp);
    assert.equal(fp.origin, CP);
    assert.equal(fp.msg.fp_b, encodeBase64Url(s.frame.fpB));
    assert.ok(FakePC.instances[0].closed, 'the throwaway PC is closed');
});

test('the first certificate is being made before the dashboard has answered ready; a later connection gets its own', async (t) => {
    const make = t.mock.method(FakePC, 'generateCertificate', FakePC.generateCertificate);
    const s = setup();
    assert.equal(make.mock.callCount(), 1);
    s.send(initFor('terminal'));
    s.send({ v: 1, t: 'prepare' });
    await settle();
    assert.equal(make.mock.callCount(), 1, 'the first prepare takes the one under way');
    const first = s.frame.cert;
    s.send({ v: 1, t: 'prepare' });
    await settle();
    assert.equal(make.mock.callCount(), 2);
    assert.notEqual(s.frame.cert, first);
});

test('the fingerprint is the one the browser says, with no offer made for it, and the answer is held to it', async (t) => {
    const make = FakePC.generateCertificate;
    let said;
    t.mock.method(FakePC, 'generateCertificate', async () => {
        const cert = await make();
        const value = () => hex(said ?? cert.fp).toLowerCase();
        return { ...cert, getFingerprints: () => [{ algorithm: 'sha-1', value: '00' }, { algorithm: 'sha-256', value: value() }] };
    });
    const s = await ready();
    assert.equal(FakePC.instances.length, 0);
    assert.deepEqual(s.posted.filter((p) => p.msg.t === 'fp').map((p) => p.msg.fp_b), [encodeBase64Url(s.frame.cert.fp)]);
    s.send(offer());
    await settle();
    assert.ok(s.types().includes('answer'));
    said = new Uint8Array(32).fill(0xee);
    const wrong = await ready();
    wrong.send(offer());
    await settle();
    assert.ok(!wrong.types().includes('answer'));
});

test('a first certificate that could not be made leaves the next prepare to make one', async (t) => {
    t.mock.method(FakePC, 'generateCertificate', async () => { throw new Error('none'); }, { times: 1 });
    t.mock.method(console, 'error', () => {});
    const s = setup();
    s.send(initFor('terminal'));
    s.send({ v: 1, t: 'prepare' });
    await settle();
    assert.ok(!s.types().includes('fp'));
    s.send({ v: 1, t: 'prepare' });
    await settle();
    assert.ok(s.types().includes('fp'));
});

test('a prepare sent right behind init waits for init, and is not dropped', async () => {
    const s = setup();
    s.send(initFor('terminal'));
    s.send({ v: 1, t: 'prepare' });
    await settle();
    assert.ok(s.types().includes('fp'));
});

test('a prepare behind init does not wait for its hook (the app frame starting its worker)', async () => {
    const s = setup({ kind: 'app', host: byId('base-app').host, hooks: { onInit: () => new Promise(() => {}) } });
    s.send(initFor('base-app', 'app'));
    s.send({ v: 1, t: 'prepare' });
    await settle();
    assert.ok(s.types().includes('fp'), 'a prepare held behind a hook that never ends');
});

test('prepare before init is dropped', async () => {
    const s = setup();
    s.send({ v: 1, t: 'prepare' });
    await settle();
    assert.deepEqual(s.types(), ['ready']);
});

test('focus is acted on only after init, and only from its origin', async () => {
    for (const kind of ['terminal', 'app']) {
        let focused = 0;
        const s = setup({ kind, host: byId(kind === 'app' ? 'base-app' : 'terminal').host, hooks: { onFocus: () => { focused++; } } });
        s.send({ v: 1, t: 'focus' });
        await settle();
        assert.equal(focused, 0, 'before init');
        s.send(initFor(kind === 'app' ? 'base-app' : 'terminal', kind));
        await settle();
        assert.equal(s.frame.state, 'ready');
        s.send({ v: 1, t: 'focus' }, { origin: 'https://evil.test' });
        s.send({ v: 1, t: 'focus' }, { source: { postMessage() {} } });
        s.send({ v: 1, t: 'focus', x: 1 });
        await settle();
        assert.equal(focused, 0, 'another origin, another source, or not in the schema');
        s.send({ v: 1, t: 'focus' });
        await settle();
        assert.equal(focused, 1);
    }
});

test('ping is answered with one pong each, only after init, only from its origin, only to it', async () => {
    for (const kind of ['terminal', 'app']) {
        const s = setup({ kind, host: byId(kind === 'app' ? 'base-app' : 'terminal').host });
        const pongs = () => s.posted.filter((p) => p.msg.t === 'pong');
        s.send({ v: 1, t: 'ping' });
        await settle();
        assert.equal(pongs().length, 0, 'before init');
        s.send(initFor(kind === 'app' ? 'base-app' : 'terminal', kind));
        await settle();
        s.send({ v: 1, t: 'ping' }, { origin: 'https://evil.test' });
        s.send({ v: 1, t: 'ping' }, { source: { postMessage() {} } });
        s.send({ v: 1, t: 'ping', n: 1 });
        await settle();
        assert.equal(pongs().length, 0, 'another origin, another source, or not in the schema');
        s.send({ v: 1, t: 'ping' });
        s.send({ v: 1, t: 'ping' });
        await settle();
        assert.deepEqual(pongs(), [{ msg: { v: 1, t: 'pong' }, origin: CP }, { msg: { v: 1, t: 'pong' }, origin: CP }]);
    }
});

test('timings_ask: a terminal answers each with its figures, after init, from its origin only; an app never', async () => {
    const figs = { r: 'xterm', key: { n: 2, p50: 10, p95: 12 }, open: { n: 0, p50: 0, p95: 0 }, back: { n: 0, p50: 0, p95: 0 } };
    for (const kind of ['terminal', 'app']) {
        const resets = [];
        const s = setup({ kind, host: byId(kind === 'app' ? 'base-app' : 'terminal').host, hooks: { onTimings: (r) => { resets.push(r); return figs; } } });
        const answers = () => s.posted.filter((p) => p.msg.t === 'timings');
        s.send({ v: 1, t: 'timings_ask' });
        await settle();
        assert.equal(answers().length, 0, 'before init');
        s.send(initFor(kind === 'app' ? 'base-app' : 'terminal', kind));
        await settle();
        s.send({ v: 1, t: 'timings_ask' }, { origin: 'https://evil.test' });
        s.send({ v: 1, t: 'timings_ask' }, { source: { postMessage() {} } });
        s.send({ v: 1, t: 'timings_ask', reset: 1 });
        s.send({ v: 1, t: 'timings_ask', n: 1 });
        await settle();
        assert.equal(answers().length, 0, 'another origin, another source, or not in the schema');
        s.send({ v: 1, t: 'timings_ask' });
        s.send({ v: 1, t: 'timings_ask', reset: true });
        await settle();
        if (kind === 'app') {
            assert.deepEqual([answers(), resets], [[], []], "an app's realm is app script's: it is asked nothing");
            continue;
        }
        assert.deepEqual(resets, [false, true]);
        assert.deepEqual(answers(), [{ msg: { v: 1, t: 'timings', ...figs }, origin: CP }, { msg: { v: 1, t: 'timings', ...figs }, origin: CP }]);
    }
});

// Planted: an app's frame told to ask. Its realm is app script's, which would be given the title
// and folder of every session on the machine.
test('sessions_ask: a terminal takes a boolean after init, from its origin only; an app never', async () => {
    for (const kind of ['terminal', 'app']) {
        const got = [];
        const s = setup({ kind, host: byId(kind === 'app' ? 'base-app' : 'terminal').host, hooks: { onSessionsAsk: (on) => got.push(on) } });
        s.send({ v: 1, t: 'sessions_ask', on: true });
        await settle();
        assert.deepEqual(got, [], 'before init');
        s.send(initFor(kind === 'app' ? 'base-app' : 'terminal', kind));
        await settle();
        s.send({ v: 1, t: 'sessions_ask', on: true }, { origin: 'https://evil.test' });
        s.send({ v: 1, t: 'sessions_ask', on: true }, { source: { postMessage() {} } });
        s.send({ v: 1, t: 'sessions_ask' });
        s.send({ v: 1, t: 'sessions_ask', on: 1 });
        s.send({ v: 1, t: 'sessions_ask', on: true, machine_id: 'm' });
        await settle();
        assert.deepEqual(got, [], 'another origin, another source, or not in the schema');
        s.send({ v: 1, t: 'sessions_ask', on: true });
        s.send({ v: 1, t: 'sessions_ask', on: false });
        await settle();
        assert.deepEqual(got, kind === 'app' ? [] : [true, false]);
    }
});

test('open_answer: a terminal takes it after init, from its origin only; an app never, nor from a tab\'s shell', async () => {
    const id = '0123456789abcdef0123456789abcdef';
    for (const kind of ['terminal', 'app']) {
        const got = [];
        const s = setup({ kind, host: byId(kind === 'app' ? 'base-app' : 'terminal').host, hooks: { onOpenAnswer: (...a) => got.push(a) } });
        s.send({ v: 1, t: 'open_answer', id, state: 'shown' });
        await settle();
        assert.deepEqual(got, [], 'before init');
        s.send(initFor(kind === 'app' ? 'base-app' : 'terminal', kind));
        await settle();
        s.send({ v: 1, t: 'open_answer', id, state: 'shown' }, { origin: 'https://evil.test' });
        s.send({ v: 1, t: 'open_answer', id, state: 'opened' });
        await settle();
        assert.deepEqual(got, []);
        s.send({ v: 1, t: 'open_answer', id, state: 'closed' });
        await settle();
        assert.deepEqual(got, kind === 'app' ? [] : [[id, 'closed']]);
    }
    for (const [origin, want] of [[tabOf('terminal'), []], [CP, [[id, 'shown']]]]) {
        const got = [];
        const s = setup({ config: TAB_CONFIG, hooks: { onOpenAnswer: (...a) => got.push(a) } });
        s.send(initFor('terminal'), { origin });
        await settle();
        s.send({ v: 1, t: 'open_answer', id, state: 'shown' }, { origin });
        await settle();
        assert.deepEqual(got, want, origin);
    }
});

test('open_return: a terminal takes it after init, from its origin only; an app never, nor from a tab\'s shell', async () => {
    const id = '0123456789abcdef0123456789abcdef';
    const url = 'http://localhost:54545/callback?code=a';
    for (const [kind, tab, origin, want] of [['terminal', false, CP, [[id, url]]], ['app', false, CP, []], ['terminal', true, tabOf('terminal'), []], ['terminal', true, CP, [[id, url]]]]) {
        const got = [];
        const name = kind === 'app' ? 'base-app' : 'terminal';
        const s = setup({ kind, host: byId(name).host, ...(tab ? { config: TAB_CONFIG } : {}), hooks: { onOpenReturn: (...a) => got.push(a) } });
        s.send({ v: 1, t: 'open_return', id, url }, { origin });
        await settle();
        s.send(initFor(name, kind), { origin });
        await settle();
        s.send({ v: 1, t: 'open_return', id, url }, { origin: 'https://evil.test' });
        s.send({ v: 1, t: 'open_return', id, url: 'javascript:alert(1)' }, { origin });
        await settle();
        assert.deepEqual(got, []);
        s.send({ v: 1, t: 'open_return', id, url }, { origin });
        await settle();
        assert.deepEqual(got, want, `${kind} ${origin}`);
    }
});

// Planted: a tab's shell that asks. It shows one resource, and the list names every terminal of the
// machine.
test('sessions_ask: a terminal shown in a tab of its own does not take it from the tab\'s shell', async () => {
    for (const [origin, want] of [[tabOf('terminal'), []], [CP, [true]]]) {
        const got = [];
        const s = setup({ config: TAB_CONFIG, hooks: { onSessionsAsk: (on) => got.push(on) } });
        s.send(initFor('terminal'), { origin });
        await settle();
        assert.equal(s.frame.state, 'ready', origin);
        s.send({ v: 1, t: 'sessions_ask', on: true }, { origin });
        await settle();
        assert.deepEqual(got, want, origin);
    }
});

test('the messages taken from the dashboard are the schema\'s to a frame, and no other', () => {
    const { messages } = FRAME_CONTRACT.channels.frame;
    const toFrame = Object.keys(messages).filter((t) => ['D→frame', 'both'].includes(messages[t].dir));
    assert.deepEqual([...D_TO_F].sort(), toFrame.sort());
});

test('overhang: a terminal takes the length after init, from its origin only; an app never', async () => {
    for (const kind of ['terminal', 'app']) {
        const got = [];
        const s = setup({ kind, host: byId(kind === 'app' ? 'base-app' : 'terminal').host, hooks: { onOverhang: (px) => got.push(px) } });
        const say = (px, over) => s.send({ v: 1, t: 'overhang', px }, over);
        say(160);
        await settle();
        s.send(initFor(kind === 'app' ? 'base-app' : 'terminal', kind));
        await settle();
        say(160, { origin: 'https://evil.test' });
        say(1001);
        say('1px;x:y');
        await settle();
        assert.deepEqual(got, [], 'before init, another origin, or not in the schema');
        say(160);
        say(0);
        await settle();
        assert.deepEqual(got, kind === 'terminal' ? [160, 0] : []);
    }
});

test('agent_layout: a terminal takes it after init, from its origin only; an app never', async () => {
    for (const kind of ['terminal', 'app']) {
        const got = [];
        const s = setup({ kind, host: byId(kind === 'app' ? 'base-app' : 'terminal').host, hooks: { onAgentLayout: (l) => got.push(l), onFocus: () => got.push('focus') } });
        const ask = (over) => s.send({ v: 1, t: 'agent_layout', layout: 'terminal' }, over);
        ask();
        await settle();
        s.send(initFor(kind === 'app' ? 'base-app' : 'terminal', kind));
        await settle();
        ask({ origin: 'https://evil.test' });
        ask({ source: { postMessage() {} } });
        s.send({ v: 1, t: 'agent_layout', layout: 'asking' });
        s.send({ v: 1, t: 'agent_layout', layout: 'terminal', keys: true });
        await settle();
        assert.deepEqual(got, [], 'before init, another origin, another source, or not in the schema');
        ask();
        await settle();
        assert.deepEqual(got, kind === 'terminal' ? ['terminal'] : []);
    }
});

test('files: a terminal opens its panel after init, from its origin only; an app never', async () => {
    for (const kind of ['terminal', 'app']) {
        let asked = 0;
        const s = setup({ kind, host: byId(kind === 'app' ? 'base-app' : 'terminal').host, hooks: { onFiles: () => { asked++; } } });
        s.send({ v: 1, t: 'files' });
        await settle();
        assert.equal(asked, 0, 'before init');
        s.send(initFor(kind === 'app' ? 'base-app' : 'terminal', kind));
        await settle();
        s.send({ v: 1, t: 'files' }, { origin: 'https://evil.test' });
        s.send({ v: 1, t: 'files' }, { source: { postMessage() {} } });
        s.send({ v: 1, t: 'files', path: '/etc' });
        await settle();
        assert.equal(asked, 0, 'another origin, another source, or not in the schema');
        s.send({ v: 1, t: 'files' });
        await settle();
        assert.equal(asked, kind === 'terminal' ? 1 : 0);
    }
});

test('agent_ask: a terminal opens its question after init, from its origin only; an app never', async () => {
    for (const kind of ['terminal', 'app']) {
        let asked = 0;
        const s = setup({ kind, host: byId(kind === 'app' ? 'base-app' : 'terminal').host, hooks: { onAgentAsk: () => { asked++; } } });
        s.send({ v: 1, t: 'agent_ask' });
        await settle();
        assert.equal(asked, 0, 'before init');
        s.send(initFor(kind === 'app' ? 'base-app' : 'terminal', kind));
        await settle();
        s.send({ v: 1, t: 'agent_ask' }, { origin: 'https://evil.test' });
        s.send({ v: 1, t: 'agent_ask' }, { source: { postMessage() {} } });
        s.send({ v: 1, t: 'agent_ask', do: 'install' });
        await settle();
        assert.equal(asked, 0, 'another origin, another source, or not in the schema');
        s.send({ v: 1, t: 'agent_ask' });
        await settle();
        assert.equal(asked, kind === 'terminal' ? 1 : 0);
    }
});

test('agent_start: a terminal takes it after init, from its origin only; an app never', async () => {
    for (const kind of ['terminal', 'app']) {
        const got = [];
        const s = setup({ kind, host: byId(kind === 'app' ? 'base-app' : 'terminal').host, hooks: { onAgentStart: (...a) => { got.push(a); } } });
        const start = { v: 1, t: 'agent_start', do: 'start', text: 'a\nb' };
        s.send(start);
        await settle();
        s.send(initFor(kind === 'app' ? 'base-app' : 'terminal', kind));
        await settle();
        s.send(start, { origin: 'https://evil.test' });
        s.send(start, { source: { postMessage() {} } });
        s.send({ ...start, do: 'claude; id' });
        s.send({ ...start, cwd: '/srv' });
        s.send({ ...start, agent: 'bash' });
        await settle();
        assert.deepEqual(got, [], 'before init, another origin, another source, or not in the schema');
        s.send(start);
        s.send({ v: 1, t: 'agent_start', do: 'resume', again: true });
        s.send({ v: 1, t: 'agent_start', do: 'start', agent: 'opencode' });
        s.send({ v: 1, t: 'agent_start', do: 'hold' });
        await settle();
        assert.deepEqual(got, kind === 'terminal' ? [['claude-code', 'start', 'a\nb', false], ['claude-code', 'resume', '', true], ['opencode', 'start', '', false], ['claude-code', 'hold', '', false]] : []);
    }
});

// Planted: a tab's shell that asks for a line to be typed. Only the Workspace makes a terminal for it.
test('agent_start: a terminal shown in a tab of its own does not take it from the tab\'s shell', async () => {
    for (const [origin, want] of [[tabOf('terminal'), []], [CP, ['resume']]]) {
        const got = [];
        const s = setup({ config: TAB_CONFIG, hooks: { onAgentStart: (_agent, what) => got.push(what) } });
        s.send(initFor('terminal'), { origin });
        await settle();
        s.send({ v: 1, t: 'agent_start', do: 'resume' }, { origin });
        await settle();
        assert.deepEqual(got, want, origin);
    }
});

test('a frame left inert by its init answers no ping', async () => {
    const s = setup();
    s.send(initFor('other-machine', 'app'));
    await settle();
    assert.equal(s.frame.state, 'inert');
    s.send({ v: 1, t: 'ping' });
    await settle();
    assert.ok(!s.types().includes('pong'));
});

test('offer before prepare is ignored', async () => {
    let offers = 0;
    const s = setup({ hooks: { onOffer: () => { offers++; } } });
    s.send(initFor('terminal'));
    await settle();
    const pcs = FakePC.instances.length;
    s.send(offer());
    await settle();
    assert.equal(FakePC.instances.length, pcs);
    assert.equal(offers, 0, 'an offer ignored is no step of the opening');
});

test('the offer taken is told to the page once, a second one not', async () => {
    let offers = 0;
    const s = await ready({ hooks: { onOffer: () => { offers++; } } });
    s.send(offer());
    await settle();
    s.send(offer());
    await settle();
    assert.equal(offers, 1);
});

test('an offer whose fingerprint breaks the grammar never reaches setRemoteDescription', async () => {
    const s = await ready();
    const two = sdpWith(new Uint8Array(32).fill(1)) + `a=fingerprint:sha-256 ${hex(new Uint8Array(32).fill(2))}\r\n`;
    s.send(offer({ sdp: two }));
    await settle();
    assert.equal(FakePC.instances.length, 1, 'only the throwaway PC');
    assert.deepEqual(s.posted.at(-1).msg, { v: 1, t: 'state', cid: CID, s: 'failed' });
});

test('an SDP over the cap is dropped by the schema', async () => {
    const s = await ready();
    s.send(offer({ sdp: 'a'.repeat(70000) }));
    await settle();
    assert.equal(FakePC.instances.length, 1);
});

test('the answer is posted only if it carries fp_b', async () => {
    const s = await ready();
    FakePC.answerFp = new Uint8Array(32).fill(0xee);
    s.send(offer());
    await settle();
    assert.ok(!s.types().includes('answer'));
    assert.ok(FakePC.instances[1].closed);
});

test('offer applied, answer posted, relay-only honoured', async () => {
    const s = await ready();
    s.send(offer({ transport: 'relay', ice_servers: [{ urls: ['turn:192.0.2.1:3478'], username: 'u', credential: 'c' }] }));
    await settle();
    const pc = FakePC.instances[1];
    assert.equal(pc.cfg.iceTransportPolicy, 'relay');
    assert.equal(pc.cert, s.frame.cert);
    assert.equal(pc.srd.length, 1);
    const ans = s.posted.find((p) => p.msg.t === 'answer');
    assert.equal(ans.msg.cid, CID);
    pc.onicecandidate({ candidate: { candidate: 'candidate:1 1 udp 1 10.0.0.1 5000 typ host' } });
    pc.onicecandidate({ candidate: { candidate: 'candidate:2 1 udp 1 192.0.2.1 6000 typ relay raddr 0.0.0.0 rport 0' } });
    const ice = s.posted.filter((p) => p.msg.t === 'ice');
    assert.equal(ice.length, 1);
    assert.match(ice[0].msg.candidate, /typ relay/);
});

// Relay only gathers over TCP/TLS only when UDP gives no relay candidate, so a tab holds one
// allocation, not one per TURN URL.
const PRODUCTION_ICE = [
    { urls: ['stun:turn.lem.test:3478'] },
    { urls: ['turn:turn.lem.test:3478?transport=udp', 'turns:turn.lem.test:443?transport=tcp'], username: '1:h', credential: 'c' },
];
const RELAY = 'candidate:2 1 udp 1 192.0.2.1 6000 typ relay raddr 0.0.0.0 rport 0';
const turnUrls = (pc) => pc.cfg.iceServers.flatMap((x) => x.urls).filter((u) => !u.startsWith('stun'));

test('relayUrlTier and relayTiers split as wire.RelayTiers does', () => {
    assert.equal(relayUrlTier('stun:a:3478'), 0);
    assert.equal(relayUrlTier('turn:a:3478'), 1);
    assert.equal(relayUrlTier('TURN:a:3478?transport=UDP'), 1);
    assert.equal(relayUrlTier('turn:a:3478?transport=tcp'), 2);
    assert.equal(relayUrlTier('turns:a:443?transport=tcp'), 2);
    assert.equal(relayUrlTier('turns:a:443'), 2, 'TLS is never UDP, whatever the URL leaves out');
    const [first, fallback] = relayTiers(PRODUCTION_ICE);
    assert.deepEqual(first, [PRODUCTION_ICE[0], { ...PRODUCTION_ICE[1], urls: ['turn:turn.lem.test:3478?transport=udp'] }]);
    assert.deepEqual(fallback, [PRODUCTION_ICE[0], { ...PRODUCTION_ICE[1], urls: ['turns:turn.lem.test:443?transport=tcp'] }]);
    assert.equal(relayTiers([{ urls: ['turn:a:3478'], username: 'u', credential: 'c' }]), null);
    assert.equal(relayTiers([{ urls: ['turns:a:443'], username: 'u', credential: 'c' }]), null);
});

test('relay only: UDP first; the answer waits for its relay candidate, and TCP/TLS is never gathered', async () => {
    const s = await ready({ relayFallbackMs: 10_000 });
    s.send(offer({ transport: 'relay', ice_servers: PRODUCTION_ICE }));
    await settle();
    assert.equal(FakePC.instances.length, 2, 'the throwaway PC and one real PC');
    const pc = FakePC.instances[1];
    assert.deepEqual(turnUrls(pc), ['turn:turn.lem.test:3478?transport=udp']);
    assert.ok(!s.types().includes('answer'), 'no answer before the tier is chosen');
    pc.onicecandidate({ candidate: { candidate: RELAY } });
    await settle();
    assert.equal(FakePC.instances.length, 2);
    assert.equal(s.posted.filter((p) => p.msg.t === 'answer').length, 1);
    const ice = s.posted.filter((p) => p.msg.t === 'ice');
    assert.equal(ice.length, 1);
    assert.equal(ice[0].msg.candidate, RELAY);
});

test('relay only, UDP blocked: after the wait a new PC gathers over TCP/TLS, and its answer alone is posted', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = await ready({ relayFallbackMs: 30, retireGraceMs: 150, gathers: 'gathering' });
    s.send(offer({ transport: 'relay', ice_servers: PRODUCTION_ICE }));
    await settle();
    s.send({ v: 1, t: 'ice', cid: CID, candidate: 'candidate:9 1 udp 1 198.51.100.1 7000 typ relay raddr 0.0.0.0 rport 0' });
    await settle();
    const udp = FakePC.instances[1];
    t.mock.timers.tick(29);
    await settle();
    assert.equal(FakePC.instances.length, 2, 'no other PC before the wait is over');
    t.mock.timers.tick(1);
    await settle();
    assert.equal(FakePC.instances.length, 3, 'a second real PC');
    const tls = FakePC.instances[2];
    assert.equal(s.frame.tier, 2);
    assert.ok(!udp.closed, 'the UDP tier\'s PC stays open for its grace: a late allocation is released, not orphaned');
    t.mock.timers.tick(150);
    assert.ok(udp.closed, 'the UDP tier\'s PC is closed after its grace');
    assert.equal(s.frame.retired.size, 0, 'and no longer held');
    assert.deepEqual(turnUrls(tls), ['turns:turn.lem.test:443?transport=tcp']);
    assert.equal(tls.cfg.iceTransportPolicy, 'relay');
    assert.equal(tls.cert, s.frame.cert, 'the same certificate: the permit binds it');
    assert.equal(tls.srd.length, 1);
    assert.equal(tls.added.length, 1, 'the host candidate taken before is given to the new PC');
    assert.equal(s.posted.filter((p) => p.msg.t === 'answer').length, 1);
    udp.onicecandidate({ candidate: { candidate: RELAY } });
    tls.onicecandidate({ candidate: { candidate: RELAY.replace('6000', '6001') } });
    const ice = s.posted.filter((p) => p.msg.t === 'ice');
    assert.equal(ice.length, 1);
    assert.match(ice[0].msg.candidate, /6001/);
});

test('an allocation granted after the wait is given back as the gathering ends, not after the grace', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = await ready({ relayFallbackMs: 20, retireGraceMs: 10_000, gathers: 'gathering' });
    s.send(offer({ transport: 'relay', ice_servers: PRODUCTION_ICE }));
    await settle();
    t.mock.timers.tick(20);
    await settle();
    const [, udp, tls] = FakePC.instances;
    udp.onicecandidate({ candidate: { candidate: RELAY } });
    assert.ok(!udp.closed, 'others may still be granted');
    udp.onicecandidate({ candidate: null });
    assert.ok(udp.closed);
    assert.ok(!tls.closed);
    assert.equal(s.frame.retired.size, 0);
    tls.onicecandidate({ candidate: { candidate: RELAY } });
    assert.equal(s.posted.filter((p) => p.msg.t === 'ice').length, 1, 'the retired PC\'s own went nowhere');
});

test('a tier whose gathering ended with no relay candidate is closed as it is given up on', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = await ready({ relayFallbackMs: 10_000, retireGraceMs: 10_000, gathers: 'gathering' });
    s.send(offer({ transport: 'relay', ice_servers: PRODUCTION_ICE }));
    await settle();
    const udp = FakePC.instances[1];
    udp.iceGatheringState = 'complete';
    udp.onicecandidate({ candidate: null });
    await settle();
    assert.equal(FakePC.instances.length, 3);
    assert.ok(udp.closed);
    assert.equal(s.frame.retired.size, 0);
});

test('relay only, on the fallback tier: no non-relay candidate leaves, and the PC gathers relay only', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = await ready({ relayFallbackMs: 20, retireGraceMs: 20 });
    s.send(offer({ transport: 'relay', ice_servers: PRODUCTION_ICE }));
    await settle();
    t.mock.timers.tick(20);
    await settle();
    const tls = FakePC.instances[2];
    assert.equal(tls.cfg.iceTransportPolicy, 'relay');
    tls.onicecandidate({ candidate: { candidate: 'candidate:1 1 udp 1 10.0.0.1 5000 typ host' } });
    tls.onicecandidate({ candidate: { candidate: 'candidate:3 1 udp 1 203.0.113.9 5001 typ srflx raddr 10.0.0.1 rport 5000' } });
    tls.onicecandidate({ candidate: { candidate: 'candidate:4 1 tcp 1 10.0.0.1 9 typ host tcptype active' } });
    const ice = s.posted.filter((p) => p.msg.t === 'ice' && p.msg.candidate !== '');
    assert.equal(ice.length, 0, 'no host, srflx or TCP candidate of the fallback tier leaves the frame');
});

test('a teardown during the wait makes no fallback PC and posts no answer', async () => {
    const s = await ready({ relayFallbackMs: 10_000 });
    s.send(offer({ transport: 'relay', ice_servers: PRODUCTION_ICE }));
    await settle();
    s.send({ v: 1, t: 'close', cid: CID, reason: 'user' });
    await settle();
    assert.equal(FakePC.instances.length, 2, 'no fallback PC');
    assert.ok(!s.types().includes('answer'));
});

for (const [how, after] of [
    ['as the gathering ends', (pc) => pc.onicecandidate({ candidate: null })],
    ['after the grace', (pc, t) => t.mock.timers.tick(10_000)],
]) {
    test(`a connection refused while it gathers ends at once, and its PC closes ${how}, though the next has begun`, async (t) => {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const s = await ready({ gathers: 'gathering' });
        s.send(offer({ ice_servers: PRODUCTION_ICE }));
        await settle();
        const pc = FakePC.instances[1];
        const dc = { readyState: 'open', close() { this.readyState = 'closed'; } };
        pc.ondatachannel({ channel: dc });
        s.send({ v: 1, t: 'close', cid: CID, reason: 'error' });
        await settle();
        assert.equal(dc.readyState, 'closed', 'its channel stays open with its PC');
        assert.deepEqual(s.posted.at(-1).msg, { v: 1, t: 'state', cid: CID, s: 'closed' });
        s.send({ v: 1, t: 'prepare' });
        await settle();
        pc.onicecandidate({ candidate: { candidate: RELAY } });
        assert.ok(!pc.closed, 'closed with an allocation on its way');
        after(pc, t);
        assert.ok(pc.closed);
        assert.equal(s.frame.retired.size, 0);
        assert.equal(s.posted.filter((p) => p.msg.t === 'ice').length, 0);
    });
}

for (const [what, begin] of [
    ['the first answer', async () => {
        const s = await ready();
        return { s, ask: () => s.send(offer()) };
    }],
    ['a restart\'s answer', async () => {
        const { s } = await openSession();
        return { s, ask: () => s.send(restartMsg()) };
    }],
]) {
    test(`a connection that ends while ${what} is made does not begin to gather`, async (t) => {
        const { s, ask } = await begin();
        let made;
        t.mock.method(FakePC.prototype, 'createAnswer', () => new Promise((r) => { made = r; }));
        const gathers = t.mock.method(FakePC.prototype, 'setLocalDescription');
        ask();
        await settle();
        s.send({ v: 1, t: 'close', cid: CID, reason: 'error' });
        await settle();
        made({ type: 'answer', sdp: sdpWith(new Uint8Array(32)) });
        await settle();
        assert.equal(gathers.mock.callCount(), 0);
    });
}

test('a page that goes away waits for no gathering, of this connection or of one before', async () => {
    const s = await ready({ gathers: 'gathering' });
    s.send(offer());
    await settle();
    s.send({ v: 1, t: 'close', cid: CID, reason: 'error' });
    s.send({ v: 1, t: 'prepare' });
    await settle();
    s.send(offer());
    await settle();
    s.fire('pagehide', { persisted: false });
    const [, before, , now] = FakePC.instances;
    assert.deepEqual([before.closed, now.closed], [true, true]);
});

test('iceServersFor: the servers of one gather, for the start and a restart', () => {
    assert.deepEqual(iceServersFor(PRODUCTION_ICE, false, 1), { servers: PRODUCTION_ICE, tier: 0 });
    assert.deepEqual(iceServersFor(PRODUCTION_ICE, true, 1), { servers: relayTiers(PRODUCTION_ICE)[0], tier: 1 });
    assert.deepEqual(iceServersFor(PRODUCTION_ICE, true, 2), { servers: relayTiers(PRODUCTION_ICE)[1], tier: 2 });
    const udpOnly = [{ urls: ['turn:a:3478'], username: 'u', credential: 'c' }];
    assert.deepEqual(iceServersFor(udpOnly, true, 2), { servers: udpOnly, tier: 0 });
});

test('auto keeps every TURN URL at once', async () => {
    const s = await ready();
    s.send(offer({ transport: 'auto', ice_servers: PRODUCTION_ICE }));
    await settle();
    assert.deepEqual(turnUrls(FakePC.instances[1]), ['turn:turn.lem.test:3478?transport=udp', 'turns:turn.lem.test:443?transport=tcp']);
    assert.ok(s.types().includes('answer'));
});

test('an offer is applied once: a second one, for any cid, makes no second connection', async () => {
    const s = await ready();
    s.send(offer());
    await settle();
    s.send(offer());
    s.send(offer({ cid: encodeBase64Url(new Uint8Array(16).fill(9)) }));
    await settle();
    assert.equal(FakePC.instances.length, 2, 'the throwaway PC and one real PC');
    assert.equal(FakePC.instances[1].srd.length, 1);
    assert.equal(s.posted.filter((p) => p.msg.t === 'answer').length, 1);
});

test('a never-ending ICE stream stops at the cap, on the single m-line', async () => {
    const s = await ready();
    s.send(offer());
    await settle();
    const pc = FakePC.instances[1];
    for (let i = 0; i < 150; i++) s.send({ v: 1, t: 'ice', cid: CID, candidate: `candidate:${i} 1 udp 1 10.0.0.1 ${1000 + i} typ host` });
    await settle();
    assert.equal(pc.added.length, MAX_ICE_PER_CID);
    assert.deepEqual(Object.keys(pc.added[0]).sort(), ['candidate', 'sdpMLineIndex', 'sdpMid']);
    assert.equal(pc.added[0].sdpMid, '0');
    s.send({ v: 1, t: 'ice', cid: encodeBase64Url(new Uint8Array(16)), candidate: '' });
    assert.equal(pc.added.length, MAX_ICE_PER_CID);
});

function frameBuf(streamId, flags, obj) {
    return SwspChannel.createFrame(streamId, flags, JSON.stringify(obj));
}

async function withChannel() {
    const s = await ready();
    s.send(offer());
    await settle();
    const pc = FakePC.instances[1];
    const sent = [];
    const dc = { readyState: 'open', send: (b) => sent.push(SwspChannel.parseFrame(b)), close() { this.readyState = 'closed'; } };
    pc.ondatachannel({ channel: dc });
    return { s, pc, dc, sent };
}

test('the first stream-0 frame must be session.hello for this cid', async () => {
    const a = await withChannel();
    a.dc.onmessage({ data: frameBuf(0, FLAG_SYN, { type: 'ready', negotiated_version: 4 }) });
    assert.equal(a.s.posted.at(-1).msg.s, 'failed');
    const d = await withChannel();
    d.dc.onmessage({ data: frameBuf(0, FLAG_SYN, { type: 'ready', negotiated_version: 4, cid: CID }) });
    assert.equal(d.s.posted.at(-1).msg.s, 'failed', 'the right cid under another type');
    const b = await withChannel();
    b.dc.onmessage({ data: frameBuf(0, FLAG_SYN, { type: 'session.hello', cid: encodeBase64Url(new Uint8Array(16)) }) });
    assert.equal(b.s.posted.at(-1).msg.s, 'failed');
    const c = await withChannel();
    c.dc.onmessage({ data: frameBuf(5, FLAG_SYN, {}) });
    assert.equal(c.s.posted.at(-1).msg.s, 'failed');
});

test('session.hello, connect, ready: then open with the path', async () => {
    const { s, dc, sent } = await withChannel();
    dc.onmessage({ data: frameBuf(0, FLAG_SYN, { type: 'session.hello', cid: CID }) });
    assert.equal(sent.length, 1);
    assert.deepEqual(JSON.parse(new TextDecoder().decode(sent[0].payload)), { type: 'connect', version: 4 });
    dc.onmessage({ data: frameBuf(0, FLAG_SYN, { type: 'ready', negotiated_version: 4 }) });
    await settle();
    assert.deepEqual(s.posted.at(-1).msg, { v: 1, t: 'state', cid: CID, s: 'open', path: 'direct' });
    assert.equal(s.sessions.length, 1);
    assert.equal(s.frame.swsp.version, 4);
});

test('a frame whose length field is not its payload\'s length is dropped whole in the session, and ends the handshake', async () => {
    // The length field says two bytes more than came, then two fewer.
    const wrong = [2, -2].map((by) => (buf) => {
        const v = new DataView(buf);
        v.setUint16(6, v.getUint16(6, true) + by, true);
        return buf;
    });
    for (const spoil of wrong) {
        const got = [];
        const s = await ready({ hooks: { onStreamFrame: (f) => got.push(f.payload.byteLength), onStreamReset: () => got.push('reset') } });
        s.send(offer());
        await settle();
        const pc = FakePC.instances[1];
        const dc = { readyState: 'open', send() {}, close() { this.readyState = 'closed'; } };
        pc.ondatachannel({ channel: dc });
        dc.onmessage({ data: frameBuf(0, FLAG_SYN, { type: 'session.hello', cid: CID }) });
        dc.onmessage({ data: frameBuf(0, FLAG_SYN, { type: 'ready', negotiated_version: 4 }) });
        await settle();
        dc.onmessage({ data: spoil(SwspChannel.createFrame(1, 0, new Uint8Array(4))) });
        dc.onmessage({ data: spoil(SwspChannel.createFrame(0, FLAG_SYN, `${JSON.stringify({ type: 'stream_reset', stream_id: 1 })}  `)) });
        assert.deepEqual(got, []);
        assert.equal(pc.closed, false, 'the session goes on, as the engine\'s does');
        dc.onmessage({ data: SwspChannel.createFrame(1, 0, new Uint8Array(4)) });
        assert.deepEqual(got, [4]);

        const h = await withChannel();
        // Padded, so that what a short length leaves is a whole hello.
        h.dc.onmessage({ data: spoil(SwspChannel.createFrame(0, FLAG_SYN, `${JSON.stringify({ type: 'session.hello', cid: CID })}  `)) });
        assert.ok(h.pc.closed);
        assert.equal(h.s.posted.at(-1).msg.s, 'failed');
    }
});

// A session whose channel stops taking sends at `dies` (a function of the frames sent so far),
// with no close event: readyState no longer open, and send() throwing as the browser's does.
async function dyingSession(hooks, dies = () => true) {
    const events = [];
    const s = await ready({
        hooks: {
            onSession: (session) => hooks.onSession(session, events),
            onSessionEnd: () => { events.push('end'); hooks.onSessionEnd?.(events); },
        },
    });
    s.send(offer());
    await settle();
    const pc = FakePC.instances[1];
    const sent = [];
    const dc = {
        readyState: 'open',
        send(b) {
            const f = SwspChannel.parseFrame(b);
            if (f.streamId !== 0 && dies(sent)) this.readyState = 'closing';
            if (this.readyState !== 'open') throw new Error("Failed to execute 'send' on 'RTCDataChannel': RTCDataChannel.readyState is not 'open'");
            sent.push(f);
        },
        close() { this.readyState = 'closed'; },
    };
    pc.ondatachannel({ channel: dc });
    dc.onmessage({ data: frameBuf(0, FLAG_SYN, { type: 'session.hello', cid: CID }) });
    dc.onmessage({ data: frameBuf(0, FLAG_SYN, { type: 'ready', negotiated_version: 4 }) });
    await settle();
    return { s, pc, dc, sent, events };
}
const states = (s) => s.posted.filter((p) => p.msg.t === 'state').map((p) => p.msg.s);

test('a channel that is not open at the session\'s first send ends the session as a closed channel does', async () => {
    const { s, pc, dc, events } = await dyingSession({
        onSession(session, ev) {
            ev.push('session');
            // As the terminal page: the stream's SYN, then the rest of its start.
            ev.push(`syn ${session.swsp.send(session.swsp.newStreamId(), FLAG_SYN, '{}')}`);
            ev.push('started');
        },
    });
    // The hook ran to its end before the session did, so what it set up is what the end clears.
    assert.deepEqual(events, ['session', 'syn false', 'started', 'end']);
    assert.deepEqual(states(s), ['open', 'closed']);
    assert.deepEqual(s.posted.at(-1).msg, { v: 1, t: 'state', cid: CID, s: 'closed' });
    assert.ok(pc.closed);
    assert.equal(s.frame.pc, null);
    assert.equal(s.frame.session, null);
    assert.equal(s.frame.swsp.dc, null);
    // The close event, if it comes after all, finds nothing left to end.
    dc.onclose();
    await settle();
    assert.deepEqual(events, ['session', 'syn false', 'started', 'end']);
    assert.deepEqual(states(s), ['open', 'closed']);
});

test('every send on the dead channel fails alike, the session ends once, and its end can send nothing', async () => {
    let swsp;
    const { s, events } = await dyingSession({
        onSession(session, ev) {
            swsp = session.swsp;
            swsp.openCredit(1);
            ev.push(swsp.send(1, FLAG_SYN, '{}'));
            ev.push(swsp.sendControl({ type: 'window_update', stream_id: 1, max_bytes: 1 }));
            void swsp.sendOnStream(1, 0, new Uint8Array(1)).then((ok) => ev.push(ok));
        },
        // A teardown that tried to say goodbye must not start another.
        onSessionEnd(ev) { ev.push(swsp.send(1, FLAG_SYN, '{}'), swsp.sendControl({ type: 'bye' })); },
    });
    assert.deepEqual(events.filter((e) => e === 'end'), ['end']);
    assert.ok(events.every((e) => e === 'end' || e === false), JSON.stringify(events));
    assert.deepEqual(states(s), ['open', 'closed']);
});

test('a channel that dies later in the session ends it at the send that finds out', async () => {
    let swsp;
    const { s, sent, events } = await dyingSession({
        onSession(session) {
            swsp = session.swsp;
            swsp.openCredit(1);
            swsp.send(1, FLAG_SYN, '{}');
        },
    }, (sent) => sent.filter((f) => f.streamId !== 0).length >= 2);
    assert.deepEqual(states(s), ['open']);
    assert.equal(await swsp.sendOnStream(1, 0, new Uint8Array([0, 97])), true);
    await settle();
    assert.deepEqual(events, []);
    assert.equal(await swsp.sendOnStream(1, 0, new Uint8Array([0, 98])), false);
    await settle();
    assert.equal(sent.filter((f) => f.streamId === 1).length, 2);
    assert.deepEqual(events, ['end']);
    assert.deepEqual(states(s), ['open', 'closed']);
});

test('a failed send on a connection already replaced ends nothing', async () => {
    let swsp;
    const { s, dc, events } = await dyingSession({
        onSession(session) { swsp = session.swsp; },
    }, () => false);
    // The old channel's failure, reported after a new connection is up.
    s.frame.teardown('closed');
    s.send({ v: 1, t: 'prepare' });
    await settle();
    s.send(offer());
    await settle();
    const pc2 = FakePC.instances.at(-1);
    const dc2 = { readyState: 'open', send() {}, close() { this.readyState = 'closed'; } };
    pc2.ondatachannel({ channel: dc2 });
    dc2.onmessage({ data: frameBuf(0, FLAG_SYN, { type: 'session.hello', cid: CID }) });
    dc2.onmessage({ data: frameBuf(0, FLAG_SYN, { type: 'ready', negotiated_version: 4 }) });
    await settle();
    assert.deepEqual(events, ['end']);
    swsp.onSendFailed(dc);
    await settle();
    assert.equal(s.frame.pc, pc2);
    assert.notEqual(s.frame.session, null);
    assert.deepEqual(events, ['end']);
});

// Chromium can take an open channel back to connecting for good, its messages still coming in:
// waited for, it would hold the connection until the relay is tried.
test('a channel the browser takes back to connecting ends the connection at the hello', async () => {
    const s = await ready();
    s.send(offer());
    await settle();
    const pc = FakePC.instances[1];
    const dc = { readyState: 'open', send() {}, close() { this.readyState = 'closed'; } };
    pc.ondatachannel({ channel: dc });
    dc.readyState = 'connecting';
    dc.onmessage({ data: frameBuf(0, FLAG_SYN, { type: 'session.hello', cid: CID }) });
    await settle();
    assert.equal(s.frame.pc, null);
    assert.deepEqual(states(s), ['closed']);
});

test('a channel taken back to connecting once the hello is answered opens no session', async () => {
    const { s, pc, dc } = await withChannel();
    dc.onmessage({ data: frameBuf(0, FLAG_SYN, { type: 'session.hello', cid: CID }) });
    dc.readyState = 'connecting';
    dc.onmessage({ data: frameBuf(0, FLAG_SYN, { type: 'ready', negotiated_version: 4 }) });
    await settle();
    assert.ok(pc.closed);
    assert.deepEqual(states(s), ['closed']);
    assert.equal(s.sessions.length, 0);
});

test('a channel lost while the way it took is asked for opens no session', async () => {
    const { s, pc, dc } = await withChannel();
    const letGo = hold(pc, 'getStats');
    dc.onmessage({ data: frameBuf(0, FLAG_SYN, { type: 'session.hello', cid: CID }) });
    dc.onmessage({ data: frameBuf(0, FLAG_SYN, { type: 'ready', negotiated_version: 4 }) });
    await settle();
    dc.readyState = 'connecting';
    letGo();
    await settle();
    assert.ok(pc.closed);
    assert.deepEqual(states(s), ['closed']);
    assert.equal(s.sessions.length, 0);
});

test('a send the open channel refuses ends no session: the frame is not told, and the connection stays', async () => {
    let swsp;
    const s = await ready({ hooks: { onSession: (session) => { swsp = session.swsp; }, onSessionEnd: () => { throw new Error('ended'); } } });
    s.send(offer());
    await settle();
    const pc = FakePC.instances[1];
    let full = false;
    const dc = { readyState: 'open', send() { if (full) throw new Error('OperationError'); }, close() { this.readyState = 'closed'; } };
    pc.ondatachannel({ channel: dc });
    dc.onmessage({ data: frameBuf(0, FLAG_SYN, { type: 'session.hello', cid: CID }) });
    dc.onmessage({ data: frameBuf(0, FLAG_SYN, { type: 'ready', negotiated_version: 4 }) });
    await settle();
    full = true;
    assert.equal(swsp.send(1, FLAG_SYN, '{}'), false);
    await settle();
    assert.equal(s.frame.pc, pc);
    assert.notEqual(s.frame.session, null);
    assert.deepEqual(states(s), ['open']);
    full = false;
    assert.equal(swsp.send(1, FLAG_SYN, '{}'), true);
});

async function sessionFor(over) {
    const s = await ready();
    s.send(offer(over));
    await settle();
    const pc = FakePC.instances[1];
    if (pc === undefined) return { s, session: undefined };
    const dc = { readyState: 'open', send() {}, close() { this.readyState = 'closed'; } };
    pc.ondatachannel({ channel: dc });
    dc.onmessage({ data: frameBuf(0, FLAG_SYN, { type: 'session.hello', cid: CID }) });
    dc.onmessage({ data: frameBuf(0, FLAG_SYN, { type: 'ready', negotiated_version: 4 }) });
    await settle();
    return { s, session: s.sessions[0] };
}

test('an offer with mode view gives a view session; none gives control; any other mode is no offer', async () => {
    assert.equal((await sessionFor({ mode: 'view' })).session?.mode, 'view');
    assert.equal((await sessionFor({})).session?.mode, 'control');
    for (const mode of ['control', 'View', '', true, null]) {
        const { session } = await sessionFor({ mode });
        assert.equal(session, undefined, JSON.stringify(mode));
        assert.equal(FakePC.instances.length, 1, `${JSON.stringify(mode)}: only the throwaway PC`);
    }
    assert.equal(offerMode({ mode: 'view' }), 'view');
    assert.equal(offerMode({}), 'control');
    assert.equal(offerMode(null), 'control');
});

test('an app frame offered mode view makes no connection', async () => {
    const s = setup({ kind: 'app', host: byId('base-app').host });
    s.send(initFor('base-app', 'app'));
    await settle();
    s.send({ v: 1, t: 'prepare' });
    await settle();
    s.send(offer({ mode: 'view' }));
    await settle();
    assert.equal(FakePC.instances.length, 1, 'only the throwaway PC');
    assert.deepEqual(s.posted.at(-1).msg, { v: 1, t: 'state', cid: CID, s: 'failed' });
});

test('close ends the connection; a new prepare makes a new certificate', async () => {
    const { s, pc } = await withChannel();
    const first = s.frame.cert;
    s.send({ v: 1, t: 'close', cid: CID, reason: 'user' });
    await settle();
    assert.ok(pc.closed);
    assert.equal(s.frame.cert, null);
    s.send({ v: 1, t: 'prepare' });
    await settle();
    assert.notEqual(s.frame.cert, first);
});

// Chromium gives a peer connection's relay allocations back on
// close(), not when the page goes away; the frame closes it on pagehide.
test('pagehide closes the connection; a bfcache hide (persisted) does not', async () => {
    const { s, pc } = await withChannel();
    s.fire('pagehide', { persisted: true });
    await settle();
    assert.ok(!pc.closed, 'kept for a page that may come back');
    s.fire('pagehide', { persisted: false });
    await settle();
    assert.ok(pc.closed, 'closed when the page goes away');
    assert.equal(s.frame.pc, null);
    assert.ok(s.posted.some((p) => p.msg.t === 'state' && p.msg.cid === CID && p.msg.s === 'closed'));
});

// With own tabs on, the tab shell t<own core> is a second admitted parent.
const TAB_CONFIG = { ...CONFIG, ownTab: 'on' };
const tabOf = (id) => `https://t${byId(id).host.slice(1)}`;

test('own tabs off: ready goes to D alone, and an init from the tab shell is not taken', async () => {
    for (const ownTab of [undefined, '', '__LEM_OWN_TAB__', 'ON', true]) {
        const s = setup({ config: { ...CONFIG, ownTab } });
        assert.deepEqual(s.posted, [{ msg: { v: 1, t: 'ready', build: '0123456789ab' }, origin: CP }], String(ownTab));
        s.send(initFor('terminal'), { origin: tabOf('terminal') });
        s.send({ v: 1, t: 'prepare' }, { origin: tabOf('terminal') });
        await settle();
        assert.equal(s.frame.state, 'waiting', String(ownTab));
        assert.deepEqual(s.types(), ['ready']);
    }
});

test('own tabs on: ready goes to D and to t<own core>, each with that exact targetOrigin', () => {
    for (const id of ['terminal', 'base-app']) {
        const s = setup({ kind: id === 'terminal' ? 'terminal' : 'app', host: byId(id).host, config: TAB_CONFIG });
        const ready = { v: 1, t: 'ready', build: '0123456789ab' };
        assert.deepEqual(s.posted, [{ msg: ready, origin: CP }, { msg: ready, origin: tabOf(id) }]);
        assert.ok(s.posted.every((p) => p.origin !== '*'));
    }
});

test('an init from t<own core> is taken; then everything goes to, and comes only from, that origin', async () => {
    const s = setup({ config: TAB_CONFIG });
    const tab = tabOf('terminal');
    s.send(initFor('terminal'), { origin: tab });
    await settle();
    assert.equal(s.frame.state, 'ready');
    assert.equal(s.frame.viaTab, true);
    s.send({ v: 1, t: 'prepare' });
    await settle();
    assert.ok(!s.types().includes('fp'), 'a prepare from D after a tab init');
    s.send({ v: 1, t: 'prepare' }, { origin: tab });
    await settle();
    const after = s.posted.slice(2);
    assert.deepEqual(after.map((p) => p.msg.t), ['fp']);
    assert.ok(after.every((p) => p.origin === tab), JSON.stringify(after.map((p) => p.origin)));
});

test('an init from D with own tabs on: everything goes to D only, and the shell is not heard', async () => {
    const s = setup({ config: TAB_CONFIG });
    s.send(initFor('terminal'));
    await settle();
    assert.equal(s.frame.viaTab, false);
    s.send({ v: 1, t: 'prepare' }, { origin: tabOf('terminal') });
    await settle();
    assert.ok(!s.types().includes('fp'));
    s.send({ v: 1, t: 'prepare' });
    await settle();
    assert.deepEqual(s.posted.slice(2).map((p) => [p.msg.t, p.origin]), [['fp', CP]]);
});

test('a parent on another core, another label kind, another site or a lookalike is not admitted', async () => {
    const core = byId('terminal').host.slice(1);
    for (const origin of [
        tabOf('base-app'),                       // t of another resource's core
        `https://a${core}`, `https://r${core}`, `https://x${core}`, // other kinds, own core
        `http://t${core}`, `https://t${core}:8443`, `https://t${core}.evil.test`,
        'https://evil.test', 'null',
    ]) {
        const s = setup({ config: TAB_CONFIG });
        s.send(initFor('terminal'), { origin });
        s.send({ v: 1, t: 'prepare' }, { origin });
        await settle();
        assert.equal(s.frame.state, 'waiting', origin);
        assert.ok(s.posted.every((p) => p.origin === CP || p.origin === tabOf('terminal')), origin);
        assert.deepEqual(s.types(), ['ready', 'ready'], origin);
    }
});

test('the tab origin is computed from the frame\'s own host, at its own port, on https only', () => {
    const at = (loc) => setup({ config: { ...TAB_CONFIG, port: loc.port ?? '' }, loc }).posted.map((p) => p.origin);
    assert.deepEqual(at({ port: '8443' }), [CP, `${tabOf('terminal')}:8443`]);
    assert.deepEqual(at({ hostname: `t${byId('terminal').host.slice(1)}` }), [CP]);
    assert.deepEqual(at({ hostname: 'evil.test' }), [CP]);
    assert.deepEqual(at({ protocol: 'http:' }), [CP]);
});

const appInit = (path) => ({ ...initFor('base-app', 'app'), ...(path === undefined ? {} : { path }) });

test('init.path and hash are taken from the parent init came from, D or the tab shell', async () => {
    const tab = tabOf('base-app');
    const fromTab = setup({ kind: 'app', host: byId('base-app').host, config: TAB_CONFIG });
    fromTab.send({ ...appInit('/media/1?t=30'), hash: '#at-12' }, { origin: tab });
    await settle();
    assert.equal(fromTab.frame.state, 'ready');
    assert.equal(fromTab.frame.init.path, '/media/1?t=30');
    assert.equal(fromTab.frame.init.hash, '#at-12');
    for (const config of [CONFIG, TAB_CONFIG]) {
        const fromD = setup({ kind: 'app', host: byId('base-app').host, config });
        fromD.send({ ...appInit('/media/1'), hash: '#x' });
        await settle();
        assert.equal(fromD.frame.state, 'ready', `${config.ownTab}: a path from D`);
        assert.equal(fromD.frame.init.path, '/media/1');
        assert.equal(fromD.frame.init.hash, '#x');
    }
});

test('a reserved, spaced or over-long init.hash leaves the frame waiting (the schema refuses it)', async () => {
    for (const hash of ['x', '#', '#a b', '#a\nb', `#${'a'.repeat(512)}`, '#\u00e9']) {
        const s = setup({ kind: 'app', host: byId('base-app').host });
        s.send({ ...appInit('/x'), hash });
        s.send({ v: 1, t: 'prepare' });
        await settle();
        assert.equal(s.frame.state, 'waiting', JSON.stringify(hash));
    }
});

// go: D moves an open app's content frame, after the user's click on its question.
function goFrame({ config = CONFIG, initOrigin = CP } = {}) {
    const went = [];
    const s = setup({ kind: 'app', host: byId('base-app').host, config, hooks: { onGo: (path, hash) => went.push({ path, hash }) } });
    return { ...s, went, init: async () => { s.send(appInit(), { origin: initOrigin }); await settle(); } };
}

test('go from the parent init came from, after init, reaches the app frame with its path and hash', async () => {
    const g = goFrame();
    await g.init();
    g.send({ v: 1, t: 'go', path: '/admin?tab=2', hash: '#users' });
    g.send({ v: 1, t: 'go', path: '/' });
    await settle();
    assert.deepEqual(g.went, [{ path: '/admin?tab=2', hash: '#users' }, { path: '/', hash: undefined }]);
});

test('go before init, from another origin, from another window or to a terminal is dropped', async () => {
    const before = goFrame();
    before.send({ v: 1, t: 'go', path: '/admin' });
    await settle();
    await before.init();
    await settle();
    assert.deepEqual(before.went, [], 'before init');

    const g = goFrame();
    await g.init();
    // The content frame's own script: its window is not the parent.
    g.send({ v: 1, t: 'go', path: '/admin' }, { source: { postMessage() {} } });
    g.send({ v: 1, t: 'go', path: '/admin' }, { origin: 'https://evil.test' });
    g.send({ v: 1, t: 'go', path: '/admin' }, { origin: `https://${byId('base-app').host}` });
    await settle();
    assert.deepEqual(g.went, [], 'not the accepted parent');

    // Init from D: the tab shell's origin, though admitted before init, is not the parent now.
    const tabbed = goFrame({ config: TAB_CONFIG });
    await tabbed.init();
    tabbed.send({ v: 1, t: 'go', path: '/admin' }, { origin: tabOf('base-app') });
    await settle();
    assert.deepEqual(tabbed.went, [], 'the other admitted origin');

    const went = [];
    const t = setup({ hooks: { onGo: (p) => went.push(p) } });
    t.send(initFor('terminal'));
    await settle();
    t.send({ v: 1, t: 'go', path: '/admin' });
    await settle();
    assert.deepEqual(went, [], 'a terminal');
});

test('go with a reserved, dotted, over-long path or a bad hash is dropped (the schema refuses it)', async () => {
    const g = goFrame();
    await g.init();
    for (const path of ['/__bb/start', '/__BB/clear', '/__lem/tab/land', '/__bitbang__/label-sw.js', '/x/../__bb/start',
        '/x/%2e%2E/__bb', '//evil.test/x', 'https://evil.test/', '/x#y', `/${'a'.repeat(2048)}`]) {
        g.send({ v: 1, t: 'go', path });
    }
    for (const hash of ['x', '#', '#a b', `#${'a'.repeat(512)}`]) g.send({ v: 1, t: 'go', path: '/', hash });
    await settle();
    assert.deepEqual(g.went, []);
});

test('a reserved, dotted, fragment or foreign init.path leaves the frame waiting (the schema refuses it)', async () => {
    const tab = tabOf('base-app');
    for (const path of ['/__bb/start', '/__bb', '/__BB/clear', '/__bitbang__/label-sw.js', '/__lem/tab/land', '/x/../__bb/start',
        '/x/%2e%2E/__bb/start', '/x#y', '/#/admin', '//evil.test/x', '/\\evil.test', 'https://evil.test/', 'x', '', '/a b', '/a\nb',
        `/${'a'.repeat(2048)}`]) {
        const s = setup({ kind: 'app', host: byId('base-app').host, config: TAB_CONFIG });
        s.send(appInit(path), { origin: tab });
        s.send({ v: 1, t: 'prepare' }, { origin: tab });
        await settle();
        assert.equal(s.frame.state, 'waiting', JSON.stringify(path));
        assert.ok(!s.types().includes('fp'), JSON.stringify(path));
    }
    const t = setup({ config: TAB_CONFIG });
    t.send({ ...initFor('terminal'), path: '/x' }, { origin: tabOf('terminal') });
    await settle();
    assert.equal(t.frame.state, 'waiting');
});

test('selectedPath: relay when either end is relay', async () => {
    const stats = (l, r) => ({ getStats: async () => new Map([
        ['t', { type: 'transport', selectedCandidatePairId: 'p' }],
        ['p', { type: 'candidate-pair', localCandidateId: 'l', remoteCandidateId: 'r' }],
        ['l', { candidateType: l }], ['r', { candidateType: r }],
    ]) });
    assert.equal(await selectedPath(stats('host', 'relay')), 'relay');
    assert.equal(await selectedPath(stats('srflx', 'prflx')), 'direct');
    assert.equal(await selectedPath({ getStats: async () => new Map() }), null);
});

const FP_H = new Uint8Array(32).fill(0xaa);
const FRESH = [{ urls: ['turn:192.0.2.9:3478'], username: 'u2', credential: 'c2' }];
const restartMsg = (over = {}) => ({ v: 1, t: 'restart', cid: CID, sdp: sdpWith(FP_H), ice_servers: FRESH, ...over });
const N = encodeBase64Url(new Uint8Array(16).fill(3));
const FLAG_FIN = 4;
const controls = (sent) => sent.filter((f) => f.streamId === 0).map((f) => JSON.parse(new TextDecoder().decode(f.payload)));
const pongs = (sent) => controls(sent).filter((m) => m.type === 'session.pong');

async function openSession(over = {}) {
    const s = await ready();
    s.send(offer(over));
    await settle();
    const pc = FakePC.instances[1];
    const sent = [];
    const dc = { readyState: 'open', send: (b) => sent.push(SwspChannel.parseFrame(b)), close() { this.readyState = 'closed'; } };
    pc.ondatachannel({ channel: dc });
    dc.onmessage({ data: frameBuf(0, FLAG_SYN, { type: 'session.hello', cid: CID }) });
    dc.onmessage({ data: frameBuf(0, FLAG_SYN, { type: 'ready', negotiated_version: 4 }) });
    await settle();
    return { s, pc, dc, sent };
}

test('restart: the same connection, certificate and policy, the fresh servers, an answer with fp_b, then one pong', async () => {
    const { s, pc, dc, sent } = await openSession({ transport: 'relay', ice_servers: [{ urls: ['turn:192.0.2.1:3478'], username: 'u', credential: 'c' }] });
    const answers = () => s.posted.filter((p) => p.msg.t === 'answer');
    s.send(restartMsg());
    await settle();
    assert.equal(FakePC.instances.length, 2, 'no new peer connection');
    assert.equal(pc.closed, false);
    assert.equal(pc.srd.length, 2, 'the restart offer applied to the same connection');
    assert.deepEqual(pc.configured.at(-1).iceServers, FRESH);
    assert.equal(pc.configured.at(-1).iceTransportPolicy, 'relay', 'relay only stays relay only');
    assert.equal(pc.cfg.certificates[0], s.frame.cert);
    assert.equal(answers().length, 2);
    assert.equal(s.sessions.length, 1, 'the session goes on: no new one');
    // iceOut counts from the round's start.
    pc.onicecandidate({ candidate: { candidate: 'candidate:1 1 udp 1 10.0.0.1 5000 typ host' } });
    pc.onicecandidate({ candidate: { candidate: 'candidate:2 1 udp 1 192.0.2.9 6000 typ relay raddr 0.0.0.0 rport 0' } });
    assert.equal(s.frame.iceOut, 1, 'only relay candidates leave the frame');
    // One pong per round: a second ping gets none.
    dc.onmessage({ data: frameBuf(0, FLAG_SYN | FLAG_FIN, { type: 'session.ping', n: N }) });
    dc.onmessage({ data: frameBuf(0, FLAG_SYN | FLAG_FIN, { type: 'session.ping', n: N }) });
    assert.deepEqual(pongs(sent), [{ type: 'session.pong', n: N }]);
    s.send(restartMsg());
    await settle();
    assert.equal(pc.srd.length, 3);
});

test('a restart whose fp_H is not the first offer\'s ends the connection, unapplied', async () => {
    for (const sdp of [sdpWith(new Uint8Array(32).fill(0xbb)), sdpWith(FP_H) + `a=fingerprint:sha-256 ${hex(new Uint8Array(32).fill(0xbb))}\r\n`]) {
        const { s, pc } = await openSession();
        s.send(restartMsg({ sdp }));
        await settle();
        assert.equal(pc.srd.length, 1, 'never reaches setRemoteDescription');
        assert.equal(pc.configured, undefined, 'no servers taken');
        assert.ok(pc.closed, 'the connection ends');
        assert.deepEqual(s.posted.at(-1).msg, { v: 1, t: 'state', cid: CID, s: 'failed' });
    }
});

test('a restart answer without fp_b is never posted, and the connection ends', async () => {
    const { s, pc } = await openSession();
    FakePC.answerFp = new Uint8Array(32).fill(0xee);
    s.send(restartMsg());
    await settle();
    assert.equal(s.posted.filter((p) => p.msg.t === 'answer').length, 1, 'only the first round\'s');
    assert.ok(pc.closed);
});

test('a restart for another cid, before the session is open, or during a round is not taken', async () => {
    const a = await openSession();
    a.s.send(restartMsg({ cid: encodeBase64Url(new Uint8Array(16).fill(9)) }));
    await settle();
    assert.equal(a.pc.srd.length, 1);
    assert.equal(a.pc.closed, false);
    const b = await ready();
    b.send(offer());
    await settle();
    b.send(restartMsg());
    await settle();
    assert.equal(FakePC.instances[1].srd.length, 1);
    const c = await openSession();
    let open;
    FakePC.sldGate = new Promise((r) => { open = r; });
    c.s.send(restartMsg());
    await settle();
    c.s.send(restartMsg());
    await settle();
    open();
    await settle();
    assert.equal(c.pc.srd.length, 2);
});

test('a restart takes the place of one that was answered and never completed, and gets the one pong', async () => {
    const { s, pc, dc, sent } = await openSession();
    s.send(restartMsg());
    await settle();
    s.send(restartMsg());
    await settle();
    assert.equal(pc.srd.length, 3);
    assert.equal(s.posted.filter((p) => p.msg.t === 'answer').length, 3);
    // The first restart's ping, late, and the second's.
    for (let i = 0; i < 2; i++) dc.onmessage({ data: frameBuf(0, FLAG_SYN | FLAG_FIN, { type: 'session.ping', n: N }) });
    assert.deepEqual(pongs(sent), [{ type: 'session.pong', n: N }]);
});

test('no pong before a restart was answered, and none for a malformed n', async () => {
    const { s, dc, sent } = await openSession();
    dc.onmessage({ data: frameBuf(0, FLAG_SYN, { type: 'session.ping', n: N }) });
    assert.equal(pongs(sent).length, 0, 'no restart: no pong');
    s.send(restartMsg());
    await settle();
    for (const n of ['', 'x'.repeat(23), 'a+b/'.repeat(5) + 'ab', 7, [N]]) {
        dc.onmessage({ data: frameBuf(0, FLAG_SYN, { type: 'session.ping', n }) });
    }
    assert.equal(pongs(sent).length, 0);
    assert.equal(s.frame.restart, 'answered', 'still owed its round trip');
});

test('a restart\'s remote candidates wait for its offer, counted again from the round', async () => {
    const { s, pc } = await openSession();
    for (let i = 0; i < 90; i++) s.send({ v: 1, t: 'ice', cid: CID, candidate: `candidate:${i} 1 udp 1 10.0.0.1 ${1000 + i} typ host` });
    await settle();
    assert.equal(pc.added.length, 90);
    s.send(restartMsg());
    for (let i = 0; i < 150; i++) s.send({ v: 1, t: 'ice', cid: CID, candidate: `candidate:${i} 1 udp 1 10.0.0.2 ${2000 + i} typ host` });
    await settle();
    assert.equal(pc.added.length, 90 + MAX_ICE_PER_CID, 'a fresh 100 for the round, and no more');
    assert.ok(pc.added.slice(90).every((c) => c.candidate.includes('10.0.0.2')));
});

test('state: disconnected once when ICE goes, open with the path when it is back', async () => {
    const { s, pc } = await openSession();
    const states = () => s.posted.filter((p) => p.msg.t === 'state').map((p) => p.msg.s);
    pc.iceConnectionState = 'disconnected';
    pc.oniceconnectionstatechange();
    pc.oniceconnectionstatechange();
    assert.deepEqual(states(), ['open', 'disconnected']);
    pc.iceConnectionState = 'connected';
    pc.oniceconnectionstatechange();
    await settle();
    assert.deepEqual(s.posted.at(-1).msg, { v: 1, t: 'state', cid: CID, s: 'open', path: 'direct' });
    pc.oniceconnectionstatechange();
    await settle();
    assert.deepEqual(states(), ['open', 'disconnected', 'open']);
});

/** pc's ICE transport as a browser with the event has it. Its stats are cached: they still name
 * the first pair after another is selected. */
function iceOf(pc, local) {
    const ice = {
        onselectedcandidatepairchange: null,
        getSelectedCandidatePair: () => ({ local: { type: ice.local }, remote: { type: 'srflx' } }),
        local,
        select(type) { ice.local = type; ice.onselectedcandidatepairchange?.(); },
    };
    pc.sctp = { transport: { iceTransport: ice } };
    pc.getStats = async () => statsOf(local);
    return ice;
}
const statsOf = (local) => new Map([
    ['p', { type: 'candidate-pair', selected: true, localCandidateId: 'l', remoteCandidateId: 'r' }],
    ['l', { candidateType: local }], ['r', { candidateType: 'srflx' }],
]);
const paths = (s) => s.posted.filter((p) => p.msg.t === 'state' && p.msg.s === 'open').map((p) => p.msg.path);

async function offered() {
    const s = await ready();
    s.send(offer());
    await settle();
    return { s, pc: FakePC.instances[1] };
}

test('state: open again with the path when the browser selects another pair, either way', async () => {
    for (const [first, then, said] of [['relay', 'host', ['relay', 'direct']], ['host', 'relay', ['direct', 'relay']]]) {
        const { s, pc } = await offered();
        const ice = iceOf(pc, first);
        handshake(channelOn(pc));
        await settle();
        ice.select(then);
        await settle();
        assert.deepEqual(paths(s), said);
        assert.equal(s.frame.swsp.relayed, then === 'relay');
        assert.equal(s.sessions.length, 1);
    }
});

test('state: a pair selected while the first path is looked up is the one said last', async () => {
    const { s, pc } = await offered();
    const ice = iceOf(pc, 'relay');
    handshake(channelOn(pc));
    ice.select('host');
    await settle();
    assert.equal(paths(s).at(-1), 'direct');
});

test('state: a pair selected while ICE is down does not call the connection back, one after the end says nothing', async () => {
    const { s, pc } = await offered();
    const ice = iceOf(pc, 'host');
    handshake(channelOn(pc));
    await settle();
    pc.iceConnectionState = 'disconnected';
    pc.oniceconnectionstatechange();
    ice.select('relay');
    await settle();
    assert.deepEqual(states(s), ['open', 'disconnected']);
    pc.iceConnectionState = 'connected';
    pc.oniceconnectionstatechange();
    await settle();
    assert.deepEqual(paths(s), ['direct', 'relay']);
    s.frame.teardown('closed');
    ice.select('host');
    await settle();
    assert.deepEqual(states(s), ['open', 'disconnected', 'open', 'closed']);
});

test('state: a browser that does not tell of another pair is asked once more, and then no more', async (t) => {
    const { s, pc } = await offered();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let local = 'relay';
    pc.getStats = async () => statsOf(local);
    handshake(channelOn(pc));
    await settle();
    local = 'host';
    t.mock.timers.tick(1000);
    await settle();
    t.mock.timers.tick(60_000);
    await settle();
    assert.deepEqual(paths(s), ['relay', 'direct']);
});

test('a candidate that comes while the restart answer is being made is applied, in order', async () => {
    const { s, pc } = await openSession();
    let open;
    FakePC.sldGate = new Promise((r) => { open = r; });
    s.send(restartMsg());
    await settle();
    assert.equal(pc.srd.length, 2, 'the restart offer is in place');
    const before = pc.added.length;
    s.send({ v: 1, t: 'ice', cid: CID, candidate: 'candidate:1 1 udp 1 10.0.0.3 3001 typ host' });
    s.send({ v: 1, t: 'ice', cid: CID, candidate: 'candidate:2 1 udp 1 10.0.0.3 3002 typ host' });
    await settle();
    open();
    await settle();
    assert.deepEqual(pc.added.slice(before).map((c) => c.candidate),
        ['candidate:1 1 udp 1 10.0.0.3 3001 typ host', 'candidate:2 1 udp 1 10.0.0.3 3002 typ host']);
    assert.equal(s.posted.filter((p) => p.msg.t === 'answer').length, 2);
});

test('relay only: a host candidate the host sends is not applied, in any round', async () => {
    const { s, pc } = await openSession({ transport: 'relay', ice_servers: [{ urls: ['turn:192.0.2.1:3478'], username: 'u', credential: 'c' }] });
    s.send({ v: 1, t: 'ice', cid: CID, candidate: 'candidate:1 1 udp 1 10.0.0.3 3001 typ host' });
    s.send({ v: 1, t: 'ice', cid: CID, candidate: 'candidate:2 1 udp 1 192.0.2.1 6000 typ relay raddr 0.0.0.0 rport 0' });
    s.send(restartMsg());
    s.send({ v: 1, t: 'ice', cid: CID, candidate: 'candidate:3 1 udp 1 10.0.0.3 3003 typ host' });
    s.send({ v: 1, t: 'ice', cid: CID, candidate: 'candidate:4 1 udp 1 192.0.2.1 6001 typ relay raddr 0.0.0.0 rport 0' });
    await settle();
    assert.deepEqual(pc.added.map((c) => / typ (\w+)/.exec(c.candidate)[1]), ['relay', 'relay']);
});

async function relaySession(readyOpts) {
    const s = await ready(readyOpts);
    s.send(offer({ transport: 'relay', ice_servers: PRODUCTION_ICE }));
    await settle();
    const pc = FakePC.instances[1];
    pc.onicecandidate({ candidate: { candidate: RELAY } });
    await settle();
    const sent = [];
    const dc = { readyState: 'open', send: (b) => sent.push(SwspChannel.parseFrame(b)), close() { this.readyState = 'closed'; } };
    pc.ondatachannel({ channel: dc });
    dc.onmessage({ data: frameBuf(0, FLAG_SYN, { type: 'session.hello', cid: CID }) });
    dc.onmessage({ data: frameBuf(0, FLAG_SYN, { type: 'ready', negotiated_version: 4 }) });
    await settle();
    assert.equal(s.frame.tier, 1);
    return { s, pc, dc, sent };
}

test('a relay-only restart allocates on its tier\'s TURN URLs only, and only relay candidates leave', async () => {
    const { s, pc } = await relaySession({ relayFallbackMs: 10_000 });
    const answers = () => s.posted.filter((p) => p.msg.t === 'answer').length;
    s.send(restartMsg({ ice_servers: PRODUCTION_ICE }));
    await settle();
    assert.equal(FakePC.instances.length, 2, 'the same PeerConnection');
    assert.deepEqual(turnUrls(pc), ['turn:turn.lem.test:3478?transport=udp'], 'one tier, one allocation');
    assert.equal(pc.cfg.iceTransportPolicy, 'relay', 'relay only');
    assert.equal(answers(), 1, 'the answer waits for a relay candidate on its tier');
    pc.onicecandidate({ candidate: { candidate: 'candidate:1 1 udp 1 10.0.0.1 5000 typ host' } });
    pc.onicecandidate({ candidate: { candidate: RELAY.replace('6000', '6100') } });
    await settle();
    assert.equal(answers(), 2);
    const ice = s.posted.filter((p) => p.msg.t === 'ice' && p.msg.candidate !== '').map((p) => p.msg.candidate);
    assert.deepEqual(ice.slice(1), [RELAY.replace('6000', '6100')], 'no host candidate of the restart leaves');
});

test('a relay-only restart that gathers no relay candidate answers anyway, and the next restart gathers on the other tier', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { s, pc, dc } = await relaySession({ relayFallbackMs: 30 });
    s.send(restartMsg({ ice_servers: PRODUCTION_ICE }));
    await settle();
    t.mock.timers.tick(30);
    await settle();
    assert.equal(s.posted.filter((p) => p.msg.t === 'answer').length, 2, 'answered after the wait');
    assert.equal(s.frame.tier, 2, 'the next restart\'s tier');
    dc.onmessage({ data: frameBuf(0, FLAG_SYN | FLAG_FIN, { type: 'session.ping', n: N }) });
    s.send(restartMsg({ ice_servers: PRODUCTION_ICE }));
    await settle();
    assert.equal(FakePC.instances.length, 2, 'still the same PeerConnection');
    assert.deepEqual(turnUrls(pc), ['turns:turn.lem.test:443?transport=tcp']);
});

const SRFLX = 'candidate:3 1 udp 1 203.0.113.9 5001 typ srflx raddr 0.0.0.0 rport 0';

for (const [network, says, urls] of [
    ['UDP answers', (probe) => probe.onicecandidate({ candidate: { candidate: SRFLX } }), ['turn:turn.lem.test:3478?transport=udp']],
    ['UDP is blocked', () => {}, turnUrls({ cfg: { iceServers: PRODUCTION_ICE } })],
    ['gathering ends without an answer', (probe) => probe.onicecandidate({ candidate: null }), turnUrls({ cfg: { iceServers: PRODUCTION_ICE } })],
]) {
    test(`an auto restart where ${network} asks for ${urls.length} TURN URL(s), after a question that allocates nothing`, async (t) => {
        const { s, pc } = await openSession({ transport: 'auto', ice_servers: PRODUCTION_ICE });
        t.mock.timers.enable({ apis: ['setTimeout'] });
        s.send(restartMsg({ ice_servers: PRODUCTION_ICE }));
        await settle();
        const probe = FakePC.instances[2];
        assert.deepEqual(probe.cfg.iceServers, [{ urls: ['stun:turn.lem.test:3478'] }]);
        assert.equal(pc.srd.length, 1, 'the offer waits for the answer');
        probe.onicecandidate({ candidate: { candidate: 'candidate:1 1 udp 1 10.0.0.1 5000 typ host' } });
        says(probe);
        if (network === 'UDP is blocked') t.mock.timers.tick(2000);
        await settle();
        assert.ok(probe.closed);
        assert.deepEqual(turnUrls(pc), urls);
        assert.equal(pc.srd.length, 2);
        assert.equal(s.posted.filter((p) => p.msg.t === 'answer').length, 2);
    });
}

test('a connection closed during an auto restart\'s question takes no offer', async () => {
    const { s, pc } = await openSession({ transport: 'auto', ice_servers: PRODUCTION_ICE });
    s.send(restartMsg({ ice_servers: PRODUCTION_ICE }));
    await settle();
    s.send({ v: 1, t: 'close', cid: CID, reason: 'user' });
    FakePC.instances[2].onicecandidate({ candidate: { candidate: SRFLX } });
    await settle();
    assert.equal(pc.srd.length, 1);
    assert.ok(FakePC.instances[2].closed);
});

test('a PeerConnection of a tier given up on never takes a restart', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = await ready({ relayFallbackMs: 20, retireGraceMs: 10_000 });
    s.send(offer({ transport: 'relay', ice_servers: PRODUCTION_ICE }));
    await settle();
    t.mock.timers.tick(20);
    await settle();
    const [, udp, tls] = FakePC.instances;
    const dc = { readyState: 'open', send() {}, close() {} };
    tls.ondatachannel({ channel: dc });
    dc.onmessage({ data: frameBuf(0, FLAG_SYN, { type: 'session.hello', cid: CID }) });
    dc.onmessage({ data: frameBuf(0, FLAG_SYN, { type: 'ready', negotiated_version: 4 }) });
    await settle();
    s.send(restartMsg({ ice_servers: PRODUCTION_ICE }));
    await settle();
    assert.equal(udp.srd.length, 1, 'the retired PC took nothing');
    assert.equal(udp.configured, undefined, 'nor any servers');
    assert.equal(tls.srd.length, 2);
    udp.iceConnectionState = 'disconnected';
    udp.oniceconnectionstatechange?.();
    assert.ok(!s.posted.some((p) => p.msg.t === 'state' && p.msg.s === 'disconnected'), 'the retired PC says nothing');
});

for (const screen of [{ v: 1, t: 'screen', key: 'A'.repeat(43) }, { v: 1, t: 'screen_off' }]) test(`${screen.t}: only a terminal takes it, from D, and not through a tab's shell`, async () => {
    for (const [id, via, takes] of [['terminal', CP, 1], ['terminal', tabOf('terminal'), 0], ['base-app', CP, 0]]) {
        const seen = [];
        const s = setup({ kind: id === 'terminal' ? 'terminal' : 'app', host: byId(id).host, config: TAB_CONFIG, hooks: { onScreen: () => seen.push('screen'), onScreenOff: () => seen.push('screen_off') } });
        s.send(screen, { origin: via });
        await settle();
        s.send(initFor(id, id === 'terminal' ? 'terminal' : 'app'), { origin: via });
        await settle();
        s.send(screen, { origin: 'https://evil.test' });
        await settle();
        assert.deepEqual(seen, [], 'before init, or from another origin');
        s.send(screen, { origin: via });
        await settle();
        assert.deepEqual(seen, takes ? [screen.t] : [], `${id} ${via}`);
    }
});

test('agent_push: only a terminal takes the browser\'s subscription, whole and from its origin; an app frame makes nothing of it', async () => {
    const sub = { endpoint: 'https://web.push.apple.com/abc', p256dh: `B${'A'.repeat(86)}`, auth: 'AAECAwQFBgcICQoLDA0ODw', key: 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA' };
    for (const kind of ['terminal', 'app']) {
        const got = [];
        const s = setup({
            kind, host: byId(kind === 'app' ? 'base-app' : 'terminal').host,
            hooks: { onAgentPush: (v) => got.push(v), onAgentUnpush: (e) => got.push(e) },
        });
        s.send({ v: 1, t: 'agent_push', ...sub });
        await settle();
        s.send(initFor(kind === 'app' ? 'base-app' : 'terminal', kind));
        await settle();
        s.send({ v: 1, t: 'agent_push', ...sub }, { origin: 'https://evil.test' });
        s.send({ v: 1, t: 'agent_push', ...sub }, { source: { postMessage() {} } });
        s.send({ v: 1, t: 'agent_push', ...sub, endpoint: 'https://evil.test/abc' });
        s.send({ v: 1, t: 'agent_push', ...sub, endpoint: 'https://api.push.apple.com/abc' });
        s.send({ v: 1, t: 'agent_push', ...sub, key: undefined });
        s.send({ v: 1, t: 'agent_push', ...sub, more: 1 });
        s.send({ v: 1, t: 'agent_unpush', endpoint: 'https://evil.test/abc' });
        await settle();
        assert.deepEqual(got, [], 'before init, another origin, another source, another host, or not whole');
        s.send({ v: 1, t: 'agent_push', ...sub });
        s.send({ v: 1, t: 'agent_unpush', endpoint: sub.endpoint });
        await settle();
        assert.deepEqual(got, kind === 'terminal' ? [sub, sub.endpoint] : [], kind);
    }
});

// What the frame refuses. Each of these holds a refusal nothing else would notice missing.

const cidOf = (n) => encodeBase64Url(new Uint8Array(16).fill(n));
const HOST = (i) => `candidate:${i} 1 udp 1 10.0.0.1 ${1000 + i} typ host`;
/** The host's data channel on pc: say sends the frame a stream-0 message, sent is what it sends. */
function channelOn(pc) {
    const sent = [];
    const dc = { readyState: 'open', send: (b) => sent.push(SwspChannel.parseFrame(b)), close() { this.readyState = 'closed'; } };
    pc.ondatachannel({ channel: dc });
    return { dc, sent, say: (msg) => dc.onmessage({ data: frameBuf(0, FLAG_SYN, msg) }) };
}
function handshake(ch, cid = CID) {
    ch.say({ type: 'session.hello', cid });
    ch.say({ type: 'ready', negotiated_version: 4 });
}
/** The next connection of a frame that has had one: its PeerConnection. */
async function connectAgain(s, over = {}) {
    s.send({ v: 1, t: 'prepare' });
    await settle();
    s.send(offer({ cid: cidOf(9), ...over }));
    await settle();
    return FakePC.instances.at(-1);
}
/** Holds pc's next call of a step until let go, as a browser that is slow at it. */
function hold(pc, step) {
    const real = pc[step];
    let letGo;
    const gate = new Promise((r) => { letGo = r; });
    pc[step] = async function held(...args) {
        pc[step] = real;
        await gate;
        return real.apply(this, args);
    };
    return letGo;
}

test('nothing is said to the parent but ready until its init is accepted', async () => {
    const s = setup();
    s.frame.post({ v: 1, t: 'keys', has: true });
    assert.deepEqual(s.types(), ['ready'], 'before any init');
    s.send(initFor('other-machine', 'app'));
    await settle();
    s.frame.post({ v: 1, t: 'keys', has: true });
    assert.deepEqual(s.types(), ['ready'], 'after an init that was refused');
});

test('an init is taken once: not again with other settings, nor from the other admitted origin right behind the first', async () => {
    const inits = [];
    const s = setup({ hooks: { onInit: (m) => { inits.push(m); } } });
    s.send(initFor('terminal'));
    await settle();
    s.send({ ...initFor('terminal'), copy: true });
    await settle();
    assert.deepEqual(inits, [initFor('terminal')]);
    assert.equal(s.frame.init.copy, undefined, 'a replay turns nothing on');

    // Both arrive before the first one's host is computed, while either origin is still admitted.
    const tab = tabOf('terminal');
    const two = setup({ config: TAB_CONFIG });
    two.send(initFor('terminal'));
    two.send(initFor('terminal'), { origin: tab });
    await settle();
    assert.equal(two.frame.parentOrigin, CP);
    two.send({ v: 1, t: 'prepare' }, { origin: tab });
    await settle();
    assert.ok(!two.types().includes('fp'), 'the second origin is not heard');
});

test('a message from the other admitted origin, sent before the init from the first is checked, is not acted on', async () => {
    const s = setup({ config: TAB_CONFIG });
    s.send(initFor('terminal'));
    s.send({ v: 1, t: 'prepare' }, { origin: tabOf('terminal') });
    await settle();
    assert.equal(s.frame.state, 'ready');
    assert.ok(!s.types().includes('fp'));
});

test('a prepare overtaken by a later one reports no fingerprint and leaves no certificate', async (t) => {
    const make = FakePC.generateCertificate;
    let slow;
    t.mock.method(FakePC, 'generateCertificate', () => new Promise((r) => { slow = r; }), { times: 1 });
    const s = setup();
    s.send(initFor('terminal'));
    await settle();
    s.send({ v: 1, t: 'prepare' });
    await settle();
    s.send({ v: 1, t: 'prepare' });
    await settle();
    const cert = s.frame.cert;
    assert.ok(cert);
    slow(await make());
    await settle();
    assert.equal(s.frame.cert, cert, 'the certificate the permit is asked for stays');
    assert.deepEqual(s.posted.filter((p) => p.msg.t === 'fp').map((p) => p.msg.fp_b), [encodeBase64Url(cert.fp)]);
});

test('a candidate for another connection is not applied, and takes none of this one\'s hundred', async () => {
    const s = await ready();
    s.send(offer());
    await settle();
    const pc = FakePC.instances[1];
    for (let i = 0; i < MAX_ICE_PER_CID; i++) s.send({ v: 1, t: 'ice', cid: cidOf(9), candidate: HOST(i) });
    await settle();
    assert.equal(pc.added.length, 0);
    s.send({ v: 1, t: 'ice', cid: CID, candidate: HOST(200) });
    await settle();
    assert.deepEqual(pc.added.map((c) => c.candidate), [HOST(200)]);
});

test('a close for another connection ends nothing: neither the open one nor the one being prepared', async () => {
    const { s, pc } = await withChannel();
    s.send({ v: 1, t: 'close', cid: cidOf(9), reason: 'user' });
    await settle();
    assert.equal(pc.closed, false);
    assert.equal(s.frame.pc, pc);
    // The last connection's close, come late: the certificate just reported is still good.
    s.send({ v: 1, t: 'prepare' });
    await settle();
    s.send({ v: 1, t: 'close', cid: CID, reason: 'user' });
    s.send(offer({ cid: cidOf(9) }));
    await settle();
    assert.equal(s.posted.filter((p) => p.msg.t === 'answer' && p.msg.cid === cidOf(9)).length, 1);
});

test('frames on a replaced connection\'s channel reach nothing of the new session', async () => {
    const got = [];
    const s = await ready({ hooks: { onStreamFrame: (f) => got.push(f.streamId), onStreamReset: (id) => got.push(id) } });
    s.send(offer());
    await settle();
    const old = channelOn(FakePC.instances[1]);
    handshake(old);
    await settle();
    const late = old.dc.onmessage;
    const pc = await connectAgain(s);
    const ch = channelOn(pc);
    handshake(ch, cidOf(9));
    await settle();
    late({ data: frameBuf(1, 0, { from: 'the old host' }) });
    late({ data: frameBuf(0, FLAG_SYN, { type: 'stream_reset', stream_id: 1 }) });
    late({ data: 'text' });
    await settle();
    assert.deepEqual(got, []);
    assert.equal(s.frame.pc, pc, 'nor do they end it');
    ch.dc.onmessage({ data: frameBuf(1, 0, {}) });
    assert.deepEqual(got, [1], 'its own frames do arrive');
});

test('a second channel, or one of a replaced connection, is closed and never heard', async () => {
    const { s, pc: old, dc } = await openSession();
    const second = channelOn(old).dc;
    assert.equal(second.readyState, 'closed');
    assert.equal(second.onmessage, undefined);
    assert.equal(s.frame.swsp.dc, dc, 'the first one stays');
    const pc = await connectAgain(s);
    const late = channelOn(old).dc;
    assert.equal(late.readyState, 'closed');
    assert.equal(s.frame.swsp.dc, null);
    handshake(channelOn(pc), cidOf(9));
    await settle();
    assert.equal(s.sessions.length, 2, 'the next connection still takes its own');
});

test('a channel message that is no frame ends the connection, before the handshake and after it', async () => {
    for (const open of [false, true]) {
        for (const data of ['{"type":"session.hello"}', new ArrayBuffer(0), new ArrayBuffer(7), new Uint8Array(16), null]) {
            const { s, pc, dc } = await withChannel();
            if (open) {
                dc.onmessage({ data: frameBuf(0, FLAG_SYN, { type: 'session.hello', cid: CID }) });
                dc.onmessage({ data: frameBuf(0, FLAG_SYN, { type: 'ready', negotiated_version: 4 }) });
                await settle();
            }
            assert.doesNotThrow(() => dc.onmessage({ data }));
            assert.ok(pc.closed, `${open ? 'open' : 'handshake'}: ${String(data)}`);
            assert.equal(s.posted.at(-1).msg.s, 'failed');
        }
    }
});

test('a stream-0 frame that holds no object ends the handshake; in the session it is passed over', async () => {
    const te = new TextEncoder();
    const bad = [
        ['not JSON', FLAG_SYN, te.encode('{')],
        ['null', FLAG_SYN, te.encode('null')],
        ['a number', FLAG_SYN, te.encode('7')],
        ['no SYN', 0, te.encode(JSON.stringify({ type: 'session.hello', cid: CID }))],
    ];
    for (const [what, flags, payload] of bad) {
        const data = SwspChannel.createFrame(0, flags, payload);
        for (const hello of [false, true]) {
            const { s, pc, dc } = await withChannel();
            if (hello) dc.onmessage({ data: frameBuf(0, FLAG_SYN, { type: 'session.hello', cid: CID }) });
            assert.doesNotThrow(() => dc.onmessage({ data }), what);
            assert.ok(pc.closed, `${what}, ${hello ? 'for ready' : 'for session.hello'}`);
            assert.equal(s.posted.at(-1).msg.s, 'failed');
        }
        const { s, pc, dc } = await openSession();
        assert.doesNotThrow(() => dc.onmessage({ data }), what);
        assert.equal(pc.closed, false, `${what}, in the session`);
        assert.notEqual(s.frame.session, null);
    }
});

test('after session.hello only ready, with a version this frame speaks, opens the session', async () => {
    for (const msg of [
        { type: 'window_update', negotiated_version: 4 },
        { type: 'session.hello', cid: CID, negotiated_version: 4 },
        { negotiated_version: 4 },
        ...[undefined, null, 0, 1, 5, -4, 2.5, '4'].map((v) => ({ type: 'ready', negotiated_version: v })),
    ]) {
        const { s, pc, dc } = await withChannel();
        dc.onmessage({ data: frameBuf(0, FLAG_SYN, { type: 'session.hello', cid: CID }) });
        dc.onmessage({ data: frameBuf(0, FLAG_SYN, msg) });
        await settle();
        assert.ok(pc.closed, JSON.stringify(msg));
        assert.deepEqual(s.sessions, [], JSON.stringify(msg));
        assert.equal(s.posted.at(-1).msg.s, 'failed');
    }
});

test('a connection gone while its path is looked up opens no session, not even in the next one\'s name', async () => {
    const s = await ready();
    s.send(offer());
    await settle();
    const letGo = hold(FakePC.instances[1], 'getStats');
    handshake(channelOn(FakePC.instances[1]));
    await settle();
    const pc = await connectAgain(s);
    letGo();
    await settle();
    // The next connection's host has proved nothing yet.
    assert.deepEqual(s.sessions, []);
    assert.equal(s.frame.session, null);
    assert.ok(!states(s).includes('open'));
    handshake(channelOn(pc), cidOf(9));
    await settle();
    assert.deepEqual(s.sessions.map((x) => x.cid), [cidOf(9)]);
});

test('a local candidate that is not one line of candidate text does not leave the frame', async () => {
    const s = await ready();
    s.send(offer());
    await settle();
    const pc = FakePC.instances[1];
    const longest = `${HOST(1)} ufrag `.padEnd(512, 'x');
    for (const candidate of [`a=${HOST(1)}`, `${HOST(1)}\r\na=fingerprint:sha-256 00`, `${HOST(1)} \u00e9`, longest + 'x']) {
        pc.onicecandidate({ candidate: { candidate } });
    }
    pc.onicecandidate({ candidate: { candidate: longest } });
    assert.deepEqual(s.posted.filter((p) => p.msg.t === 'ice').map((p) => p.msg.candidate), [longest]);
});

test('a connection closed at any step of its answer, or of a restart\'s, posts no answer', async () => {
    for (const step of ['setRemoteDescription', 'setLocalDescription']) {
        const make = FakePC.prototype[step];
        const s = await ready();
        let letGo;
        FakePC.prototype[step] = async function held(d) {
            await new Promise((r) => { letGo = r; });
            return make.call(this, d);
        };
        try {
            s.send(offer());
            await settle();
        } finally {
            FakePC.prototype[step] = make;
        }
        s.send({ v: 1, t: 'close', cid: CID, reason: 'user' });
        await settle();
        letGo();
        await settle();
        assert.ok(!s.types().includes('answer'), step);

        const r = await openSession();
        const go = hold(r.pc, step);
        r.s.send(restartMsg());
        await settle();
        r.s.send({ v: 1, t: 'close', cid: CID, reason: 'user' });
        await settle();
        go();
        await settle();
        assert.equal(r.s.posted.filter((p) => p.msg.t === 'answer').length, 1, `${step} of a restart`);
    }
    const f = await ready({ relayFallbackMs: 10_000, retireGraceMs: 0 });
    f.send(offer({ transport: 'relay', ice_servers: PRODUCTION_ICE }));
    await settle();
    let open;
    FakePC.sldGate = new Promise((r) => { open = r; });
    FakePC.instances[1].onicecandidate({ candidate: null });
    await settle();
    assert.equal(FakePC.instances.length, 3, 'the other tier, its answer being made');
    f.send({ v: 1, t: 'close', cid: CID, reason: 'user' });
    await settle();
    open();
    await settle();
    assert.ok(!f.types().includes('answer'), 'the other tier');
    const w = await relaySession({ relayFallbackMs: 10_000 });
    w.s.send(restartMsg({ ice_servers: PRODUCTION_ICE }));
    await settle();
    w.s.send({ v: 1, t: 'close', cid: CID, reason: 'user' });
    await settle();
    assert.equal(w.s.posted.filter((p) => p.msg.t === 'answer').length, 1, 'the wait for a relay candidate');
});

// What a connection already replaced leaves unfinished must not disturb the one after it.

test('an answer or a restart left unfinished does not take the next connection\'s wait for its relay candidate', async () => {
    const relay = { transport: 'relay', ice_servers: PRODUCTION_ICE };
    for (const restarted of [false, true]) {
        const r = restarted ? await relaySession({ relayFallbackMs: 10_000 }) : null;
        const s = r?.s ?? await ready({ relayFallbackMs: 10_000 });
        let open;
        FakePC.sldGate = new Promise((done) => { open = done; });
        s.send(restarted ? restartMsg({ ice_servers: PRODUCTION_ICE }) : offer(relay));
        await settle();
        FakePC.sldGate = null;
        const pc = await connectAgain(s, relay);
        open();
        await settle();
        pc.onicecandidate({ candidate: { candidate: RELAY } });
        await settle();
        assert.equal(s.posted.filter((p) => p.msg.t === 'answer' && p.msg.cid === cidOf(9)).length, 1, restarted ? 'a restart' : 'an answer');
    }
});

test('a restart left unfinished does not keep the next connection from restarting', async () => {
    const { s, pc: old } = await openSession();
    const letGo = hold(old, 'setRemoteDescription');
    s.send(restartMsg());
    await settle();
    const pc = await connectAgain(s);
    handshake(channelOn(pc), cidOf(9));
    await settle();
    letGo();
    await settle();
    s.send(restartMsg({ cid: cidOf(9) }));
    await settle();
    assert.equal(pc.srd.length, 2);
});

test('a path looked up for a connection that is gone is not said of the next one', async () => {
    const { s, pc: old } = await openSession();
    old.iceConnectionState = 'disconnected';
    old.oniceconnectionstatechange();
    const letGo = hold(old, 'getStats');
    old.iceConnectionState = 'connected';
    old.oniceconnectionstatechange();
    await connectAgain(s);
    letGo();
    await settle();
    assert.deepEqual(states(s), ['open', 'disconnected', 'closed']);
});

test('a PeerConnection of a tier given up on that fails does not end the one that took over', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = await ready({ relayFallbackMs: 20, retireGraceMs: 10_000 });
    s.send(offer({ transport: 'relay', ice_servers: PRODUCTION_ICE }));
    await settle();
    t.mock.timers.tick(20);
    await settle();
    const [, udp, tls] = FakePC.instances;
    udp.connectionState = 'failed';
    udp.onconnectionstatechange();
    assert.equal(s.frame.pc, tls);
    assert.equal(tls.closed, false);
    tls.connectionState = 'failed';
    tls.onconnectionstatechange();
    assert.equal(s.frame.pc, null, 'its own failure does');
});

test('relay only: what was gathered before the wait began is not waited for', async () => {
    for (const [gathered, pcs] of [[{ candidate: RELAY }, 2], [null, 3]]) {
        const s = await ready({ relayFallbackMs: 10_000, retireGraceMs: 0 });
        let open;
        FakePC.sldGate = new Promise((r) => { open = r; });
        s.send(offer({ transport: 'relay', ice_servers: PRODUCTION_ICE }));
        await settle();
        FakePC.instances[1].onicecandidate({ candidate: gathered });
        open();
        await settle();
        assert.ok(s.types().includes('answer'), gathered ? 'a relay candidate' : 'the end of the candidates');
        assert.equal(FakePC.instances.length, pcs, 'the other tier only when this one gave none');
        s.frame.teardown('closed');
    }
});

test('the end of the candidates is said once, and the host\'s is not applied as one', async () => {
    const s = await ready();
    s.send(offer());
    await settle();
    const pc = FakePC.instances[1];
    pc.onicecandidate({ candidate: null });
    pc.onicecandidate({ candidate: { candidate: '' } });
    assert.deepEqual(s.posted.filter((p) => p.msg.t === 'ice').map((p) => p.msg.candidate), ['']);
    s.send({ v: 1, t: 'ice', cid: CID, candidate: '' });
    await settle();
    assert.deepEqual(pc.added, []);
});

test('a terminal has no upstream origin; a path the stats do not name is not called direct', async () => {
    const s = await ready();
    assert.equal(s.frame.upstreamOrigin, null);
    const pair = new Map([['p', { type: 'candidate-pair', selected: true, localCandidateId: 'l', remoteCandidateId: 'r' }]]);
    assert.equal(await selectedPath({ getStats: async () => pair }), null);
});

// Planted: an app's frame, and a tab's shell, that name a session. Neither is told of the machine's.
test('agent_panes, agent_session: a terminal takes them after init, from the dashboard only', async () => {
    const key = '0123456789abcdef';
    const tell = (s, over) => {
        s.send({ v: 1, t: 'agent_panes', panes: 'every' }, over);
        s.send({ v: 1, t: 'agent_session', session: key }, over);
    };
    for (const kind of ['terminal', 'app']) {
        const got = [];
        const s = setup({ kind, host: byId(kind === 'app' ? 'base-app' : 'terminal').host, hooks: { onAgentPanes: (p) => got.push(p), onAgentSession: (k) => got.push(k) } });
        tell(s);
        await settle();
        s.send(initFor(kind === 'app' ? 'base-app' : 'terminal', kind));
        await settle();
        tell(s, { origin: 'https://evil.test' });
        tell(s, { source: { postMessage() {} } });
        s.send({ v: 1, t: 'agent_panes', panes: 'off' });
        s.send({ v: 1, t: 'agent_session', session: 'w1:p2' });
        await settle();
        assert.deepEqual(got, []);
        tell(s);
        await settle();
        assert.deepEqual(got, kind === 'terminal' ? ['every', key] : []);
    }
    const got = [];
    const s = setup({ config: TAB_CONFIG, hooks: { onAgentPanes: (p) => got.push(p), onAgentSession: (k) => got.push(k) } });
    s.send(initFor('terminal'), { origin: tabOf('terminal') });
    await settle();
    tell(s, { origin: tabOf('terminal') });
    await settle();
    assert.deepEqual([s.frame.state, got], ['ready', []]);
});
