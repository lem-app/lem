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

// node --test internal/control/web/test/lem-frame.test.mjs
//
// The resource frame's message gate and connection steps (lem-frame.js),
// against a fake window and a fake RTCPeerConnection: ADR-0003 O-02 (init
// for another resource), O-05/O-06 (source, origin, ports, schema, caps),
// and the offer/answer/handshake rules of ADR-0002 §9.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { MAX_ICE_PER_CID, ResourceFrame, iceServersFor, offerMode, relayTiers, relayUrlTier, selectedPath } from '../lem-frame.js';
import { FLAG_SYN, SwspChannel } from '../connection.js';
import { encodeBase64Url } from '../lem-protocol.js';

const ROOT = new URL('../../../../', import.meta.url);
const origins = JSON.parse(readFileSync(new URL('protocol/vectors/origin-v1.json', ROOT), 'utf8'));
const byId = (id) => origins.labels.find((l) => l.id === id);
const CP = 'https://app.lem.test';
const CONFIG = { cpOrigin: CP, suffix: origins.origin_suffix, port: '', build: '0123456789ab' };
const CID = encodeBase64Url(new Uint8Array(16).fill(7));
const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async () => { for (let i = 0; i < 20; i++) await tick(); };

const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, '0').toUpperCase()).join(':');
const sdpWith = (fp) => `v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=fingerprint:sha-256 ${hex(fp)}\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=mid:0\r\n`;

let certSeq = 0;
class FakePC {
    static instances = [];
    static answerFp = null;      // override the answer's fingerprint
    static async generateCertificate() {
        certSeq++;
        return { fp: new Uint8Array(32).fill(certSeq) };
    }
    constructor(cfg) {
        this.cfg = cfg;
        this.cert = cfg.certificates[0];
        this.srd = [];
        this.added = [];
        this.closed = false;
        this.remoteDescription = null;
        this.connectionState = 'new';
        FakePC.instances.push(this);
    }
    createDataChannel() {}
    async createOffer() { return { type: 'offer', sdp: sdpWith(this.cert.fp) }; }
    async setRemoteDescription(d) { this.srd.push(d); this.remoteDescription = d; }
    async createAnswer() { return { type: 'answer', sdp: sdpWith(FakePC.answerFp ?? this.cert.fp) }; }
    async setLocalDescription(d) { this.localDescription = d; }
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

function setup({ kind = 'terminal', host = byId('terminal').host, topLevel = false, config = CONFIG, loc = {}, hooks = {}, relayFallbackMs, retireGraceMs } = {}) {
    FakePC.instances = [];
    FakePC.answerFp = null;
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

test('O-05: init from the wrong origin, the wrong source, or with ports is ignored', async () => {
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

test('O-06: unknown keys, own __proto__, wrong types and F->D types are dropped', async () => {
    const s = setup();
    s.send({ ...initFor('terminal'), extra: 1 });
    s.send(JSON.parse(`{"v":1,"t":"init","kind":"terminal","user_id":"u","machine_id":"m","resource_id":"${byId('terminal').resource_id}","__proto__":{}}`));
    s.send({ ...initFor('terminal'), v: 2 });
    for (const t of ['ready', 'fp', 'answer', 'state', 'cleared']) s.send({ v: 1, t });
    await settle();
    assert.equal(s.frame.state, 'waiting');
});

test('O-02: init for another resource leaves the frame inert for good', async () => {
    const s = setup();
    s.send(initFor('other-machine', 'app'));   // another resource's IDs
    await settle();
    assert.equal(s.frame.state, 'inert');
    s.send(initFor('terminal'));               // the right one, too late
    s.send({ v: 1, t: 'prepare' });
    await settle();
    assert.equal(s.frame.state, 'inert');
    assert.deepEqual(s.types(), ['ready']);
});

test('O-02: an app init at a terminal host, and a terminal init at an app host, are refused', async () => {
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
    s.send(initFor('other-user'));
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

test('prepare reports the certificate fingerprint from a throwaway offer', async () => {
    const s = await ready();
    const fp = s.posted.find((p) => p.msg.t === 'fp');
    assert.ok(fp);
    assert.equal(fp.origin, CP);
    assert.equal(fp.msg.fp_b, encodeBase64Url(s.frame.fpB));
    assert.ok(FakePC.instances[0].closed, 'the throwaway PC is closed');
});

test('a prepare sent right behind init waits for init, and is not dropped', async () => {
    const s = setup();
    s.send(initFor('terminal'));
    s.send({ v: 1, t: 'prepare' });
    await settle();
    assert.ok(s.types().includes('fp'));
});

test('prepare before init is dropped', async () => {
    const s = setup();
    s.send({ v: 1, t: 'prepare' });
    await settle();
    assert.deepEqual(s.types(), ['ready']);
});

test('[secure] focus (ADR-0015 §6) is acted on only after init, and only from its origin', async () => {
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

test('offer before prepare is ignored', async () => {
    const s = setup();
    s.send(initFor('terminal'));
    await settle();
    s.send(offer());
    await settle();
    assert.equal(FakePC.instances.length, 0);
});

test('an offer whose fingerprint breaks the grammar never reaches setRemoteDescription', async () => {
    const s = await ready();
    const two = sdpWith(new Uint8Array(32).fill(1)) + `a=fingerprint:sha-256 ${hex(new Uint8Array(32).fill(2))}\r\n`;
    s.send(offer({ sdp: two }));
    await settle();
    assert.equal(FakePC.instances.length, 1, 'only the throwaway PC');
    assert.deepEqual(s.posted.at(-1).msg, { v: 1, t: 'state', cid: CID, s: 'failed' });
});

test('O-06: an SDP over the cap is dropped by the schema', async () => {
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
    // Local candidates: only relay ones leave.
    pc.onicecandidate({ candidate: { candidate: 'candidate:1 1 udp 1 10.0.0.1 5000 typ host' } });
    pc.onicecandidate({ candidate: { candidate: 'candidate:2 1 udp 1 192.0.2.1 6000 typ relay raddr 0.0.0.0 rport 0' } });
    const ice = s.posted.filter((p) => p.msg.t === 'ice');
    assert.equal(ice.length, 1);
    assert.match(ice[0].msg.candidate, /typ relay/);
});

// ADR-0015 §7.7 (M-3): relay only, the frame gathers over UDP first and
// over TCP and TLS only when UDP gives no relay candidate, so a relay-only
// tab holds one relay allocation, not one per TURN URL (Chromium: three).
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

test('relay only, UDP blocked: after the wait a new PC gathers over TCP/TLS, and its answer alone is posted', async () => {
    const s = await ready({ relayFallbackMs: 30, retireGraceMs: 150 });
    s.send(offer({ transport: 'relay', ice_servers: PRODUCTION_ICE }));
    await settle();
    s.send({ v: 1, t: 'ice', cid: CID, candidate: 'candidate:9 1 udp 1 198.51.100.1 7000 typ relay raddr 0.0.0.0 rport 0' });
    await settle();
    const udp = FakePC.instances[1];
    await new Promise((r) => setTimeout(r, 60));
    await settle();
    assert.equal(FakePC.instances.length, 3, 'a second real PC');
    const tls = FakePC.instances[2];
    assert.equal(s.frame.tier, 2);
    assert.ok(!udp.closed, 'the UDP tier\'s PC stays open for its grace: a late allocation is released, not orphaned');
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(udp.closed, 'the UDP tier\'s PC is closed after its grace');
    assert.deepEqual(turnUrls(tls), ['turns:turn.lem.test:443?transport=tcp']);
    assert.equal(tls.cfg.iceTransportPolicy, 'relay');
    assert.equal(tls.cert, s.frame.cert, 'the same certificate: the permit binds it');
    assert.equal(tls.srd.length, 1);
    assert.equal(tls.added.length, 1, 'the host candidate taken before is given to the new PC');
    assert.equal(s.posted.filter((p) => p.msg.t === 'answer').length, 1);
    udp.onicecandidate({ candidate: { candidate: RELAY } });   // the old PC, late: dropped
    tls.onicecandidate({ candidate: { candidate: RELAY.replace('6000', '6001') } });
    const ice = s.posted.filter((p) => p.msg.t === 'ice');
    assert.equal(ice.length, 1);
    assert.match(ice[0].msg.candidate, /6001/);
});

test('[secure] relay only, on the fallback tier: no non-relay candidate leaves, and the PC gathers relay only', async () => {
    const s = await ready({ relayFallbackMs: 20, retireGraceMs: 20 });
    s.send(offer({ transport: 'relay', ice_servers: PRODUCTION_ICE }));
    await settle();
    await new Promise((r) => setTimeout(r, 50));
    await settle();
    const tls = FakePC.instances[2];
    assert.equal(tls.cfg.iceTransportPolicy, 'relay');
    tls.onicecandidate({ candidate: { candidate: 'candidate:1 1 udp 1 10.0.0.1 5000 typ host' } });
    tls.onicecandidate({ candidate: { candidate: 'candidate:3 1 udp 1 203.0.113.9 5001 typ srflx raddr 10.0.0.1 rport 5000' } });
    tls.onicecandidate({ candidate: { candidate: 'candidate:4 1 tcp 1 10.0.0.1 9 typ host tcptype active' } });
    const ice = s.posted.filter((p) => p.msg.t === 'ice' && p.msg.candidate !== '');
    assert.equal(ice.length, 0, 'no host, srflx or TCP candidate of the fallback tier leaves the frame');
});

test('a teardown during the wait closes both PCs and posts no answer', async () => {
    const s = await ready({ relayFallbackMs: 10_000 });
    s.send(offer({ transport: 'relay', ice_servers: PRODUCTION_ICE }));
    await settle();
    s.send({ v: 1, t: 'close', cid: CID, reason: 'user' });
    await settle();
    assert.ok(FakePC.instances[1].closed);
    assert.equal(FakePC.instances.length, 2, 'no fallback PC');
    assert.ok(!s.types().includes('answer'));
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

test('O-06: a never-ending ICE stream stops at the cap, on the single m-line', async () => {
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

// ADR-0010 §7.2: the offer of a connection whose permit only views says
// mode "view"; the terminal's session carries it, and term.js opens a view
// stream for that connection.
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

test('[secure] an offer with mode view gives a view session; none gives control; any other mode is no offer', async () => {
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

test('[secure] an app frame offered mode view makes no connection', async () => {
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

// ADR-0006 H2: Chromium gives a peer connection's relay allocations back on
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

// ADR-0014 §3.2: the tab shell, t<own core>, as a second admitted parent
// where own tabs are on; exact targetOrigins both ways (OT-20).
const TAB_CONFIG = { ...CONFIG, ownTab: 'on' };
const tabOf = (id) => `https://t${byId(id).host.slice(1)}`;

test('[secure] own tabs off: ready goes to D alone, and an init from the tab shell is not taken', async () => {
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

test('[secure] own tabs on: ready goes to D and to t<own core>, each with that exact targetOrigin', () => {
    for (const id of ['terminal', 'base-app']) {
        const s = setup({ kind: id === 'terminal' ? 'terminal' : 'app', host: byId(id).host, config: TAB_CONFIG });
        const ready = { v: 1, t: 'ready', build: '0123456789ab' };
        assert.deepEqual(s.posted, [{ msg: ready, origin: CP }, { msg: ready, origin: tabOf(id) }]);
        assert.ok(s.posted.every((p) => p.origin !== '*'));
    }
});

test('[secure] an init from t<own core> is taken; then everything goes to, and comes only from, that origin', async () => {
    const s = setup({ config: TAB_CONFIG });
    const tab = tabOf('terminal');
    s.send(initFor('terminal'), { origin: tab });
    await settle();
    assert.equal(s.frame.state, 'ready');
    assert.equal(s.frame.viaTab, true);
    // D, its sibling admitted origin, is not heard any more.
    s.send({ v: 1, t: 'prepare' });
    await settle();
    assert.ok(!s.types().includes('fp'), 'a prepare from D after a tab init');
    s.send({ v: 1, t: 'prepare' }, { origin: tab });
    await settle();
    const after = s.posted.slice(2);
    assert.deepEqual(after.map((p) => p.msg.t), ['fp']);
    assert.ok(after.every((p) => p.origin === tab), JSON.stringify(after.map((p) => p.origin)));
});

test('[secure] an init from D with own tabs on: everything goes to D only, and the shell is not heard', async () => {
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

test('[secure] a parent on another core, another label kind, another site or a lookalike is not admitted', async () => {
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

test('[secure] the tab origin is computed from the frame\'s own host, at its own port, on https only', () => {
    const at = (loc) => setup({ config: { ...TAB_CONFIG, port: loc.port ?? '' }, loc }).posted.map((p) => p.origin);
    assert.deepEqual(at({ port: '8443' }), [CP, `${tabOf('terminal')}:8443`]);
    // Not a label host, or not https: D alone.
    assert.deepEqual(at({ hostname: `t${byId('terminal').host.slice(1)}` }), [CP]);
    assert.deepEqual(at({ hostname: 'evil.test' }), [CP]);
    assert.deepEqual(at({ protocol: 'http:' }), [CP]);
});

const appInit = (path) => ({ ...initFor('base-app', 'app'), ...(path === undefined ? {} : { path }) });

test('[secure] init.path is taken only from the tab shell, never from D', async () => {
    const tab = tabOf('base-app');
    const fromTab = setup({ kind: 'app', host: byId('base-app').host, config: TAB_CONFIG });
    fromTab.send(appInit('/media/1?t=30'), { origin: tab });
    await settle();
    assert.equal(fromTab.frame.state, 'ready');
    assert.equal(fromTab.frame.init.path, '/media/1?t=30');
    for (const config of [CONFIG, TAB_CONFIG]) {
        // Refused at the gate, as the schema refused it before own tabs:
        // the frame waits on, and D's next init (without one) is taken.
        const fromD = setup({ kind: 'app', host: byId('base-app').host, config });
        fromD.send(appInit('/media/1'));
        fromD.send({ v: 1, t: 'prepare' });
        await settle();
        assert.equal(fromD.frame.state, 'waiting', `${config.ownTab}: a path from D`);
        assert.ok(!fromD.types().includes('fp'));
        fromD.send(appInit());
        await settle();
        assert.equal(fromD.frame.state, 'ready');
        assert.equal(fromD.frame.init.path, undefined);
    }
    // Without a path, D's init is as ever.
    const plain = setup({ kind: 'app', host: byId('base-app').host, config: TAB_CONFIG });
    plain.send(appInit());
    await settle();
    assert.equal(plain.frame.state, 'ready');
});

test('[secure] OT-12: a reserved, dotted, fragment or foreign init.path leaves the frame waiting (the schema refuses it)', async () => {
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
    // A terminal never takes a path, from anyone.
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
