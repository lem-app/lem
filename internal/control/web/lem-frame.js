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

/**
 * The resource frame's half of the dashboard <-> frame protocol (ADR-0003 §5,
 * the wire contract's frame channel) and of the connection (ADR-0002 §9),
 * shared by the app connection frame (app-frame.js) and the terminal frame
 * (term.js).
 *
 *   D -> F  init     once; recompute the host from the IDs, else inert for good
 *           prepare  new certificate, report its fingerprint
 *           offer    the host's offer, already checked by D (HP, fp_H); a
 *                    terminal's may say mode:"view" (ADR-0010 §7.2): the
 *                    connection's permit only views, and the session says so
 *                    (session.mode). An app frame given a mode connects not.
 *           ice      remote candidates, single m-line, <= 100 per cid (and
 *                    per restart round)
 *           restart  an ICE restart of the open connection (ADR-0017): the
 *                    host's new offer, checked by D (HP, fp_H unchanged),
 *                    and the fresh ICE servers. Taken only for this cid,
 *                    with the session open and no restart in flight, and
 *                    only when its fp_H is the first offer's (checked here
 *                    again); anything else ends the connection. The same
 *                    certificate, the same ICE transport policy.
 *           close    end the connection
 *           copy     a terminal: the machine's program-copy decision (term.js)
 *   F -> D  ready    on load, with the build stamp
 *           fp       answer to prepare
 *           answer   the answer made with that certificate
 *           ice      local candidates, <= 100 per cid
 *           state    display only: open (with the path) | disconnected (the
 *                    open connection's ICE went disconnected: a hint D
 *                    never restarts on) | closed | failed; open again, with
 *                    the path, once ICE is back
 *           copy_ask a terminal: ask the user (no text; it grants nothing)
 *           copy_supported  a terminal: its engine carries program copies
 *                    (the SYN reply said so); D shows the machine's setting
 *           view_size  a view (term.js): the size it draws at, display only
 *           stream_end a view: its stream was refused or ended, display only
 *           title, status, bell  a terminal (term.js, Status): its
 *                    program's title (cleaned text), OSC 7501 state (an
 *                    enum) and bell, for its tab; display only
 *           content  an app (app-frame.js): whether its content frame has
 *                    shown a document yet (loading | loaded | failed),
 *                    display only; app script can forge it
 *
 * Every message is admitted by acceptFrameEvent (lem-wire.js): source is
 * exactly window.parent, origin exactly an admitted parent origin, no ports,
 * and the schema. Nothing here can ask for a permit, change a label or open a
 * URL: no such message exists. The frame never reconnects on its own
 * (reconnects are D's decision), and it never holds the permit or host key.
 *
 * Parents (ADR-0014 §3.2). D is the parent, as ever. Where the control plane
 * serves resources in their own tab (config.ownTab "on"), the frame also
 * admits its tab shell, https://t<own core>.<suffix>[:port]: its own host
 * with the prefix swapped to t (lem-label.js tabOrigin), never a value from a
 * message, and still only window.parent, only as the top window. Before init
 * the frame says ready to each admitted origin, each with that exact
 * targetOrigin, so a parent window of any other origin receives nothing.
 * The accepted init fixes the parent's origin: every later message is taken
 * only from it, and every post goes only to it. An app init's path (the
 * content frame's first document, init.path) is taken only from the tab
 * shell: D never sends one, and with own tabs off an init with a path is
 * refused, as the schema refused it before.
 *
 * Stream 0, after the data channel opens (Lem's handshake, which the host
 * engine must speak; docs/adr/0003-implementation-notes.md):
 *   host -> browser  {type:"session.hello", cid}   the first frame, or close
 *   browser -> host  {type:"connect", version:4}
 *   host -> browser  {type:"ready", negotiated_version}
 * then SWSP v4 window_update / stream_reset. After a restart's answer
 * (ADR-0017), once per round:
 *   host -> browser  {type:"session.ping", n}
 *   browser -> host  {type:"session.pong", n}   n as received
 */

import { acceptFrameEvent, iceCandidateInit, WireError } from './lem-wire.js';
import { bytesEqual, parseSdpFingerprint, x5tS256, ProtocolError } from './lem-protocol.js';
import { frameParents, originHost } from './lem-label.js';
import { FLAG_SYN, SWSP_VERSION, SwspChannel } from './connection.js';

export const MAX_ICE_PER_CID = 100;

/** A (schema-checked) offer's stream mode: 'view' only when it says so. */
export function offerMode(msg) {
    return msg !== null && typeof msg === 'object' && msg.mode === 'view' ? 'view' : 'control';
}
const HELLO_TIMEOUT_MS = 30000;

/** A restart's session.ping n: 16 bytes, base64url without padding. */
const PING_N = /^[A-Za-z0-9_-]{22}$/;

const D_TO_F = new Set(['init', 'prepare', 'offer', 'restart', 'ice', 'close', 'copy', 'focus']);

/**
 * One resource frame. env carries what the browser provides, so the
 * protocol can be tested without one:
 *   win        the window (parent, top, location, addEventListener)
 *   rtc        { RTCPeerConnection }
 *   config     { cpOrigin, suffix, port, build, ownTab } (lem-config.js)
 * hooks, all optional:
 *   onInit(init)            after a valid init (app: start the worker)
 *   onSession(session)      the data channel passed the handshake:
 *                           { cid, swsp, mode: 'control' | 'view' }
 *   onStreamFrame(frame)    a frame on a stream other than 0
 *   onStreamReset(id, why)  the host reset a stream
 *   onSessionEnd()          the session's channel is gone
 *   onCopy(msg)             a terminal: D's program-copy decision
 *   onFocus()               D gives this frame the keys (ADR-0015 §6)
 */
export class ResourceFrame {
    constructor({ kind, win, rtc, config, hooks = {} }) {
        this.kind = kind;
        this.win = win;
        this.rtc = rtc;
        this.config = config;
        this.hooks = hooks;
        this.state = 'new';        // new | waiting | ready | inert
        this.init = null;          // the accepted init
        this.parents = [];         // the admitted parent origins (start)
        this.parentOrigin = null;  // the accepted init's origin: the only one after it
        this.cert = null;          // this connection's RTCCertificate
        this.fpB = null;           // its fingerprint, 32 bytes
        this.fpH = null;           // the host's, from the offer that opened the connection
        // A restart round: null | 'applying' (its offer not yet in place:
        // remote candidates wait) | 'answering' | 'answered' (a ping owed
        // one pong).
        this.restart = null;
        this.iceDown = false;      // the open connection's ICE said disconnected (state)
        this.pc = null;
        this.cid = null;
        this.mode = 'control';     // this connection's: its offer's mode
        this.iceIn = 0;            // remote candidates taken for this cid
        this.iceOut = 0;           // local candidates posted for this cid
        this.remoteQueue = [];     // remote candidates before the remote description
        this.localQueue = [];      // local candidates before the answer went
        this.answered = false;
        this.swsp = new SwspChannel();
        this.session = null;
        this.helloTimer = null;
        this.preparing = 0;        // generation counter for prepare
    }

    /** Starts listening, and says ready, if this frame may act at all. */
    start() {
        const w = this.win;
        // A frame does nothing at top level, nor below anything but the
        // top-level page itself: the dashboard tab, or its own tab shell
        // (ADR-0003 §5, ADR-0014 §3.2).
        if (w.parent === w || w.parent !== w.top) {
            this.state = 'inert';
            return false;
        }
        this.parents = frameParents(w.location, this.config);
        this.state = 'waiting';
        w.addEventListener('message', (event) => this.onMessage(event));
        // A page going away closes its connection, so that both ends give
        // their relay allocations back at once: Chromium does not when a
        // page closes with an RTCPeerConnection open, and coturn then counts
        // them against the user's quota for 2-10 min; the host would learn
        // of it only when ICE consent lapses, 20-30 s later (ADR-0006 H2).
        // Not on a bfcache hide (persisted): the page may come back, as
        // BitBang's connection.js reasons too.
        w.addEventListener('pagehide', (event) => {
            if (event && event.persisted) return;
            this.teardown('closed');
        });
        // To each admitted parent origin, each exactly (ADR-0014 §3.2).
        for (const o of this.parents) w.parent.postMessage({ v: 1, t: 'ready', build: this.config.build }, o);
        return true;
    }

    /** Whether the accepted init came from the tab shell (ADR-0014). */
    get viaTab() {
        return this.parentOrigin !== null && this.parents.length > 1 && this.parentOrigin === this.parents[1];
    }

    // Only to the origin the accepted init came from; nothing before it.
    post(msg) {
        if (this.parentOrigin === null) return;
        this.win.parent.postMessage(msg, this.parentOrigin);
    }

    /** The message gate. Returns the accepted type, or null. */
    onMessage(event) {
        if (this.state === 'inert' || this.state === 'new') return null;
        // After init, only its origin; before it, whichever admitted origin
        // this is (one parent window has one origin), and else D's, which
        // then fails the check.
        const origin = this.parentOrigin ?? (this.parents.includes(event.origin) ? event.origin : this.config.cpOrigin);
        let t;
        try {
            t = acceptFrameEvent(event, { source: this.win.parent, origin });
        } catch (e) {
            if (e instanceof WireError) return null;
            throw e;
        }
        if (!D_TO_F.has(t)) return null;
        const msg = event.data;
        // init.path only from the tab shell (ADR-0014 §3.2): from anyone
        // else such an init fails here as the schema failed it before own
        // tabs, and the frame waits on.
        if (t === 'init' && msg.path !== undefined && !(this.parents.length > 1 && origin === this.parents[1])) return null;
        // In arrival order, behind init's own check: D sends prepare right
        // after init, and the host computation is asynchronous (WebCrypto),
        // so a prepare must wait for it rather than be dropped. Measured: on
        // Firefox and WebKit the digest is slower than the next message.
        this.order = (this.order ?? Promise.resolve()).then(() => this.dispatch(t, msg, origin))
            .catch((e) => console.error('[lem-frame]', t, 'failed:', e));
        return t;
    }

    async dispatch(t, msg, origin) {
        if (t === 'init') return this.onInit(msg, origin);
        if (this.state !== 'ready' || origin !== this.parentOrigin) return undefined;
        if (t === 'prepare') void this.onPrepare().catch((e) => console.error('[lem-frame] prepare failed:', e));
        else if (t === 'offer') void this.onOffer(msg);
        else if (t === 'restart') void this.onRestart(msg);
        else if (t === 'ice') this.onRemoteIce(msg);
        else if (t === 'close') this.onClose(msg);
        else if (t === 'copy' && this.kind === 'terminal') this.hooks.onCopy?.(msg);
        else if (t === 'focus') this.hooks.onFocus?.();
        return undefined;
    }

    // init: once. The frame recomputes its own host from the IDs and acts only
    // if it is exactly this document's host and port (ADR-0003 §5, App. B).
    // kind is checked against the resource_id prefix by the schema, and
    // against this page's kind here. A path only from the tab shell
    // (ADR-0014 §3.2). The origin it came from is then the only one.
    async onInit(msg, origin) {
        if (this.init !== null || this.state !== 'waiting') return;
        this.init = msg;                // taken: a second init is ignored
        let expected;
        try {
            if (msg.kind !== this.kind) throw new ProtocolError('init for another kind of frame');
            expected = await originHost({
                cpOrigin: this.config.cpOrigin, userId: msg.user_id,
                machineId: msg.machine_id, resourceId: msg.resource_id,
            }, this.config.suffix);
        } catch (e) {
            if (!(e instanceof ProtocolError)) throw e;
            expected = null;
        }
        const loc = this.win.location;
        if (expected === null || loc.hostname.toLowerCase() !== expected || loc.port !== this.config.port
            || loc.protocol !== 'https:') {
            this.state = 'inert';
            return;
        }
        this.parentOrigin = origin;
        this.state = 'ready';
        if (this.hooks.onInit) await this.hooks.onInit(msg);
    }

    get resourceId() { return this.init?.resource_id ?? null; }

    // The upstream's literal authority, as an origin (ADR-0003 §6.2).
    get upstreamOrigin() {
        const u = this.init?.upstream;
        if (!u) return null;
        return u.family === 'v6' ? `http://[::1]${u.port === 80 ? '' : `:${u.port}`}`
            : `http://127.0.0.1${u.port === 80 ? '' : `:${u.port}`}`;
    }

    // prepare: a fresh certificate per connection (ADR-0002 App. B), never
    // stored, and its fingerprint from a throwaway offer (§9; B-3). Ends any
    // connection this frame still has.
    async onPrepare() {
        this.teardown('closed');
        const gen = ++this.preparing;
        const PC = this.rtc.RTCPeerConnection;
        const cert = await PC.generateCertificate({ name: 'ECDSA', namedCurve: 'P-256' });
        const probe = new PC({ certificates: [cert] });
        let fp;
        try {
            probe.createDataChannel('probe');
            const offer = await probe.createOffer();
            fp = parseSdpFingerprint(offer.sdp);
        } finally {
            probe.close();
        }
        if (gen !== this.preparing) return;   // a later prepare won
        this.cert = cert;
        this.fpB = fp;
        this.post({ v: 1, t: 'fp', fp_b: x5tS256(fp) });
    }

    // offer: only for the certificate just reported, and only once. D has
    // already verified HP over this SDP's fp_H; the strict grammar is applied
    // again here so the SDP this frame applies has exactly one fingerprint.
    async onOffer(msg) {
        if (this.cert === null || this.pc !== null) return;
        // A view is a terminal's (the schema admits only "view"): an app
        // frame told to view makes no connection at all.
        const mode = offerMode(msg);
        if (mode === 'view' && this.kind !== 'terminal') {
            this.post({ v: 1, t: 'state', cid: msg.cid, s: 'failed' });
            return;
        }
        let fpH;
        try {
            fpH = parseSdpFingerprint(msg.sdp);
        } catch (e) {
            if (!(e instanceof ProtocolError)) throw e;
            this.post({ v: 1, t: 'state', cid: msg.cid, s: 'failed' });
            return;
        }
        const relay = msg.transport === 'relay';
        const PC = this.rtc.RTCPeerConnection;
        const pc = new PC({
            certificates: [this.cert],
            iceServers: msg.ice_servers.map((s) => ({ ...s, urls: [...s.urls] })),
            iceTransportPolicy: relay ? 'relay' : 'all',
            bundlePolicy: 'max-bundle',
        });
        this.pc = pc;
        this.cid = msg.cid;
        this.fpH = fpH;
        this.mode = mode;
        this.relay = relay;
        this.iceIn = 0;
        this.iceOut = 0;
        this.answered = false;
        this.remoteQueue = [];
        this.localQueue = [];
        pc.onicecandidate = (e) => this.onLocalIce(pc, e.candidate);
        pc.onconnectionstatechange = () => {
            if (pc !== this.pc) return;
            if (pc.connectionState === 'failed' || pc.connectionState === 'closed') this.teardown('failed');
        };
        pc.oniceconnectionstatechange = () => this.onIceState(pc);
        pc.ondatachannel = (e) => this.onDataChannel(pc, e.channel);
        try {
            await pc.setRemoteDescription({ type: 'offer', sdp: msg.sdp });
            if (pc !== this.pc) return;
            for (const c of this.remoteQueue) pc.addIceCandidate(iceCandidateInit(c)).catch(() => {});
            this.remoteQueue = [];
            await pc.setLocalDescription(await pc.createAnswer());
            if (pc !== this.pc) return;
            const sdp = pc.localDescription.sdp;
            // The answer must carry the fingerprint D asked a permit for.
            if (!bytesEqual(parseSdpFingerprint(sdp), this.fpB)) throw new ProtocolError('answer fingerprint is not fp_b');
            this.post({ v: 1, t: 'answer', cid: msg.cid, sdp });
            this.answered = true;
            for (const c of this.localQueue) this.post({ v: 1, t: 'ice', cid: this.cid, candidate: c });
            this.localQueue = [];
        } catch (e) {
            if (pc === this.pc) this.teardown('failed');
        }
    }

    // restart (ADR-0017 R1, R8): the host's new offer on the open connection.
    // Only for this cid, with the session open and no round of its own in
    // flight; the offer's fp_H by the strict grammar, and it must be the one
    // the connection was opened with (D checked it and HP; a frame that
    // finds another ends the connection). The certificate stays (no
    // setConfiguration can change it), and so does the ICE transport policy:
    // relay only stays relay only, and onLocalIce still filters. The fresh
    // servers replace the old ones. The answer must carry fp_b, as the first.
    async onRestart(msg) {
        const pc = this.pc;
        if (pc === null || msg.cid !== this.cid || this.session === null || this.restart !== null) return;
        let fp = null;
        try {
            fp = parseSdpFingerprint(msg.sdp);
        } catch (e) {
            if (!(e instanceof ProtocolError)) throw e;
        }
        if (fp === null || this.fpH === null || !bytesEqual(fp, this.fpH)) {
            this.teardown('failed');
            return;
        }
        this.restart = 'applying';
        // A round of its own: up to 100 candidates each way again; remote
        // ones wait for this offer, local ones for the answer.
        this.iceIn = 0;
        this.iceOut = 0;
        this.answered = false;
        this.endSent = false;
        this.remoteQueue = [];
        this.localQueue = [];
        try {
            pc.setConfiguration({
                ...pc.getConfiguration(),
                iceServers: msg.ice_servers.map((s) => ({ ...s, urls: [...s.urls] })),
                iceTransportPolicy: this.relay ? 'relay' : 'all',
            });
            await pc.setRemoteDescription({ type: 'offer', sdp: msg.sdp });
            if (pc !== this.pc) return;
            // The offer is in place: the queued candidates go first, in
            // order, and every later one goes straight on (onRemoteIce),
            // also while the answer is being made: none is dropped.
            this.restart = 'answering';
            const queued = this.remoteQueue;
            this.remoteQueue = [];
            for (const c of queued) pc.addIceCandidate(iceCandidateInit(c)).catch(() => {});
            await pc.setLocalDescription(await pc.createAnswer());
            if (pc !== this.pc) return;
            const sdp = pc.localDescription.sdp;
            if (!bytesEqual(parseSdpFingerprint(sdp), this.fpB)) throw new ProtocolError('answer fingerprint is not fp_b');
            this.restart = 'answered';
            this.post({ v: 1, t: 'answer', cid: msg.cid, sdp });
            this.answered = true;
            for (const c of this.localQueue) this.post({ v: 1, t: 'ice', cid: this.cid, candidate: c });
            this.localQueue = [];
        } catch (e) {
            if (pc === this.pc) this.teardown('failed');
        }
    }

    // The open connection's ICE, for display only (ADR-0017 §2: a hint D
    // never restarts on): disconnected once when it goes, open with the path
    // once it is back.
    onIceState(pc) {
        if (pc !== this.pc || this.session === null) return;
        const s = pc.iceConnectionState;
        if (s === 'disconnected' && !this.iceDown) {
            this.iceDown = true;
            this.post({ v: 1, t: 'state', cid: this.cid, s: 'disconnected' });
        } else if ((s === 'connected' || s === 'completed') && (this.iceDown || this.restart !== null)) {
            this.iceDown = false;
            void this.saySelected(pc);
        }
    }

    async saySelected(pc) {
        const path = await selectedPath(pc);
        if (pc !== this.pc || this.session === null) return;
        this.post(path ? { v: 1, t: 'state', cid: this.cid, s: 'open', path } : { v: 1, t: 'state', cid: this.cid, s: 'open' });
    }

    onLocalIce(pc, candidate) {
        if (pc !== this.pc) return;
        let c = candidate ? candidate.candidate : '';
        // Relay-only: nothing but relay candidates leaves this frame, whatever
        // the browser gathers (iceTransportPolicy already restricts it).
        if (c && this.relay && !/ typ relay( |$)/.test(c)) return;
        if (c && (!c.startsWith('candidate:') || c.length > 2048 || /[^\x20-\x7e]/.test(c))) return;
        if (!c && this.endSent) return;
        if (!c) this.endSent = true;
        if (++this.iceOut > MAX_ICE_PER_CID) return;
        if (!this.answered) this.localQueue.push(c);
        else this.post({ v: 1, t: 'ice', cid: this.cid, candidate: c });
    }

    onRemoteIce(msg) {
        if (msg.cid !== this.cid || this.pc === null) return;
        if (++this.iceIn > MAX_ICE_PER_CID) return;
        if (msg.candidate === '') return;           // end of candidates
        // Relay only: a relay candidate of the host's, or none (the host
        // sends no other; ADR-0017 R8, in every round).
        if (this.relay && !/ typ relay( |$)/.test(msg.candidate)) return;
        // A restart's candidates wait for its offer: the description the
        // connection has is the last round's.
        if (this.pc.remoteDescription && this.restart !== 'applying') this.pc.addIceCandidate(iceCandidateInit(msg.candidate)).catch(() => {});
        else this.remoteQueue.push(msg.candidate);
    }

    onClose(msg) {
        if (msg.cid !== this.cid) return;
        this.teardown('closed');
    }

    // The data channel the host opened. Its first stream-0 frame must be
    // session.hello for this cid (ADR-0002 §9, host step 6); anything else
    // closes the connection.
    onDataChannel(pc, dc) {
        if (pc !== this.pc || this.swsp.dc !== null) {
            try { dc.close(); } catch (e) { /* already gone */ }
            return;
        }
        this.swsp.attach(dc);
        let phase = 'hello';
        this.helloTimer = setTimeout(() => { if (phase !== 'open') this.teardown('failed'); }, HELLO_TIMEOUT_MS);
        dc.onmessage = (e) => {
            if (pc !== this.pc) return;
            if (!(e.data instanceof ArrayBuffer) || e.data.byteLength < 8) return this.teardown('failed');
            const frame = SwspChannel.parseFrame(e.data);
            if (frame.streamId !== 0) {
                if (phase !== 'open') return this.teardown('failed');
                if (this.hooks.onStreamFrame) this.hooks.onStreamFrame(frame);
                return;
            }
            let msg = null;
            try {
                if (frame.flags & FLAG_SYN) msg = JSON.parse(new TextDecoder().decode(frame.payload));
            } catch (err) { msg = null; }
            if (msg === null || typeof msg !== 'object') return phase === 'open' ? undefined : this.teardown('failed');
            if (phase === 'hello') {
                if (msg.type !== 'session.hello' || msg.cid !== this.cid) return this.teardown('failed');
                phase = 'ready';
                this.swsp.sendControl({ type: 'connect', version: SWSP_VERSION });
                return;
            }
            if (phase === 'ready') {
                if (msg.type !== 'ready') return this.teardown('failed');
                const v = Number.isSafeInteger(msg.negotiated_version) ? msg.negotiated_version : 0;
                if (v < 2 || v > SWSP_VERSION) return this.teardown('failed');
                this.swsp.version = v;
                phase = 'open';
                clearTimeout(this.helloTimer);
                void this.opened(pc);
                return;
            }
            if (msg.type === 'session.ping') {
                // ADR-0017 R11: the restart's round trip, once per round,
                // and only after this frame answered the restart's offer.
                if (this.restart !== 'answered' || typeof msg.n !== 'string' || !PING_N.test(msg.n)) return undefined;
                this.restart = null;
                this.swsp.sendControl({ type: 'session.pong', n: msg.n });
                return undefined;
            }
            if (msg.type === 'window_update') this.swsp.raiseSendLimit(msg.stream_id, msg.max_bytes);
            else if (msg.type === 'stream_reset' && this.swsp.flowControl) {
                const why = typeof msg.message === 'string' ? msg.message : 'stream reset by host';
                this.swsp.dropCredit(msg.stream_id);
                if (this.hooks.onStreamReset) this.hooks.onStreamReset(msg.stream_id, why);
            }
        };
        dc.onclose = () => { if (pc === this.pc) this.teardown('closed'); };
    }

    async opened(pc) {
        const path = await selectedPath(pc);
        if (pc !== this.pc) return;
        this.session = { cid: this.cid, swsp: this.swsp, mode: this.mode };
        this.post(path ? { v: 1, t: 'state', cid: this.cid, s: 'open', path } : { v: 1, t: 'state', cid: this.cid, s: 'open' });
        if (this.hooks.onSession) this.hooks.onSession(this.session);
    }

    // Ends the connection, if there is one, and says so (display only).
    teardown(s) {
        clearTimeout(this.helloTimer);
        const pc = this.pc;
        const cid = this.cid;
        const hadSession = this.session !== null;
        this.pc = null;
        this.cid = null;
        this.mode = 'control';
        this.cert = null;              // never reused (ADR-0002 App. B)
        this.fpB = null;
        this.fpH = null;
        this.restart = null;
        this.iceDown = false;
        this.session = null;
        this.endSent = false;
        this.swsp.detach();
        if (pc) {
            try { pc.close(); } catch (e) { /* already closed */ }
            this.post({ v: 1, t: 'state', cid, s });
        }
        if (hadSession && this.hooks.onSessionEnd) this.hooks.onSessionEnd();
    }
}

// The selected candidate pair's kind: relay when either end is a relay
// candidate, otherwise direct. null when the stats do not say.
export async function selectedPath(pc) {
    let stats;
    try { stats = await pc.getStats(); } catch (e) { return null; }
    let pair = null;
    stats.forEach((r) => {
        if (r.type === 'transport' && r.selectedCandidatePairId) pair = stats.get(r.selectedCandidatePairId) ?? pair;
    });
    if (pair === null) {
        stats.forEach((r) => {
            if (r.type === 'candidate-pair' && (r.selected === true || (r.nominated && r.state === 'succeeded'))) pair = pair ?? r;
        });
    }
    if (pair === null) return null;
    const local = stats.get(pair.localCandidateId);
    const remote = stats.get(pair.remoteCandidateId);
    if (!local && !remote) return null;
    return local?.candidateType === 'relay' || remote?.candidateType === 'relay' ? 'relay' : 'direct';
}
