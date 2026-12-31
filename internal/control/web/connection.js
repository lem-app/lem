// The signaling socket and the decision to reconnect are the dashboard's: a frame never reconnects
// on its own.

import { appFirstPath, appTarget } from './lem-wire.js';

export const FLAG_SYN = 0x0001;
export const FLAG_FIN = 0x0004;
export const FLAG_DAT = 0x0000;
export const FLAG_MORE = 0x0002;

// The v4 window and threshold must match the Go side (internal/protocol/swsp.go): protocol
// constants, not tuning.
export const SWSP_VERSION = 4;
const STREAM_WINDOW = 1 << 20;
const STREAM_WINDOW_UPDATE_AT = STREAM_WINDOW / 2;
export const SWSP_CHUNK_SIZE = 16384;
// What a relayed connection sends in a second. Must match the engine's (internal/engine/session/flow.go),
// which says why.
export const RELAY_RATE = 500000;
export const RELAY_BURST = 64 * 1024;
// A frame is one data-channel message, and a peer may take none of 64 KiB: kept one byte under,
// whichever way the peer counts its limit. The header is part of the message, so a payload stops
// short of what the length field could say.
const FRAME_HEADER = 8;
const MAX_MESSAGE = 65535;
const MAX_FRAME_PAYLOAD = MAX_MESSAGE - FRAME_HEADER;
// An adaptive window (a terminal's output) grants what the stream is taking now for lagMs, or for
// twice the link's round trip, whichever is longer: enough that the link never waits for a grant,
// and little more, because whatever is granted and not yet drawn is how far the screen is behind
// the program. The rate is measured over spans of rateMs. A round trip timed while bytes are
// queued ahead is the queue's as much as the link's, so every probeMs one grant waits until all
// that was granted has arrived, and the round trip after it, with nothing in flight, is the
// link's own: a pause of one round trip in ten seconds. A window shrinks by at most a tenth a
// span, so a pause in the output does not leave the next burst a small one.
export const ADAPT = Object.freeze({ min: 64 << 10, max: STREAM_WINDOW, lagMs: 50, rateMs: 100, probeMs: 10000, rttMax: 1000, shrink: 0.9 });
// How soon a window update the channel would not take is offered again: at first, and at most.
const WINDOW_UPDATE_RETRY_MS = 250;
const WINDOW_UPDATE_RETRY_MAX_MS = 4000;

// The engine resets busy, before admission, a stream past this many on one connection
// (session.MaxStreams; limits_test.go holds the two together).
export const SESSION_MAX_STREAMS = 64;
// A page's fetches hold at most this many at once on one connection, and the rest wait their turn,
// as behind a browser's own connection limit: a SvelteKit page asks for some 180 modules at once.
// The rest is the page's WebSockets', and the moment between an answer's end here and its slot's
// return in the engine.
export const PROXY_MAX_STREAMS = SESSION_MAX_STREAMS - 16;
// A busy reset with none of this frame's requests open has no end of one to wait for: the slots are
// another frame's or a guest's.
const BUSY_RETRY_MS = 250;
// How long a request that came while the channel was not open waits for it (resume) before it is
// refused. Inside label-sw.js's 30 s answer deadline, so the page gets this frame's answer.
const OPEN_WAIT_MS = 10000;

// label-sw.js holds itself KEEPALIVE_HOLD_MS (25s) per keepalive; this must come round well inside
// that.
const SW_KEEPALIVE_MS = 10000;

// Chrome can keep a registration with no worker in it (an install cut off); register() then never
// fixes it
// and ready never resolves. Generous, because a slow link fetching label-sw.js is not stuck.
const WORKER_READY_MS = 8000;

function withTimeout(promise, ms) {
    let timer;
    const late = new Promise((_, reject) => {
        timer = setTimeout(() => {
            const err = new Error('timeout');
            err.code = 'timeout';
            reject(err);
        }, ms);
    });
    return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

// The browser runs an origin's registrations in turn. WebKit ends one whose worker does not start
// after 60 s, but one queued behind it by a frame that is gone by then it never ends, and no frame of
// this origin gets a worker again. So a frame asks for none while another is pending: this key holds
// when that one was asked for, as its frame may be gone. App script can write it, and only delays
// its own app with it.
const REGISTERING_KEY = '__bb_registering';
const REGISTER_LIMIT_MS = 65000;
const REGISTER_POLL_MS = 100;

async function pendingRegistration() {
    for (;;) {
        let age;
        try { age = Date.now() - Number(localStorage.getItem(REGISTERING_KEY)); } catch { return; }
        if (age < 0 || age > REGISTER_LIMIT_MS) return;
        const reg = await withTimeout(navigator.serviceWorker.getRegistration('/'), WORKER_READY_MS).catch(() => null);
        if (!reg || reg.active) return;
        await new Promise((r) => setTimeout(r, REGISTER_POLL_MS));
    }
}

function registerLabelWorker() {
    try { localStorage.setItem(REGISTERING_KEY, String(Date.now())); } catch { /* storage refused */ }
    // The worker script is the one thing page script cannot alter: only the control plane serves
    // it,
    // at exactly this path with no query.
    return navigator.serviceWorker.register('/__bitbang__/label-sw.js', {
        scope: '/',
        updateViaCache: 'none',
    }).finally(() => {
        try { localStorage.removeItem(REGISTERING_KEY); } catch { /* storage refused */ }
    });
}

// Safe to drop: this origin holds only this one app.
async function reregisterLabelWorker() {
    console.warn('[Connection] label worker not up; registering again');
    // Bounded: in Chrome unregister() queues behind the register() that hung.
    try {
        await withTimeout((async () => {
            const regs = await navigator.serviceWorker.getRegistrations();
            await Promise.all(regs.map(r => r.unregister().catch(() => false)));
        })(), WORKER_READY_MS);
    } catch { /* nothing to drop, or it hangs too: try registering anyway */ }
    try {
        const reg = await withTimeout(registerLabelWorker(), WORKER_READY_MS);
        await withTimeout(navigator.serviceWorker.ready, WORKER_READY_MS);
        return reg;
    } catch (e) {
        if (e.code !== 'timeout') throw e;
        const err = new Error('label worker stuck');
        err.code = 'worker_stuck';
        throw err;
    }
}

export async function startLabelWorker() {
    if (!('serviceWorker' in navigator)) throw new Error('Service Worker not supported');
    await pendingRegistration();
    let reg;
    const first = registerLabelWorker();
    try {
        reg = await withTimeout(first, WORKER_READY_MS);
    } catch (e) {
        if (e.code !== 'timeout') throw e;
        // Not registered again before this one ends (pendingRegistration).
        console.warn('[Connection] label worker not registered after', WORKER_READY_MS, 'ms; waiting for the browser to end it');
        try {
            reg = await first;
        } catch {
            return reregisterLabelWorker();
        }
    }
    reg.update().catch(() => {});
    try {
        await withTimeout(navigator.serviceWorker.ready, WORKER_READY_MS);
    } catch (e) {
        if (e.code !== 'timeout') throw e;
        reg = await reregisterLabelWorker();
    }
    return reg;
}

// A hard reload starts uncontrolled, so the content frame's fetch would hit the network. No
// deadline:
// on a first visit only a claim makes the page controlled, so claim again periodically and poll as
// well,
// since a controllerchange can be missed. WebKit can leave the page untold for good, where it loaded
// as the worker started: every later claim finds it claimed. So the worker's own word ends the wait too.
const CLAIM_AGAIN_MS = 2000;
const CONTROLLER_POLL_MS = 250;
export function waitForController(claim = () => {}) {
    const sw = navigator.serviceWorker;
    if (sw.controller) return Promise.resolve();
    return new Promise((resolve) => {
        let waited = 0;
        const done = () => {
            clearInterval(timer);
            sw.removeEventListener('controllerchange', look);
            resolve();
        };
        const look = () => { if (sw.controller) done(); };
        const ask = () => claim((controls) => { if (controls) done(); });
        const timer = setInterval(() => {
            waited += CONTROLLER_POLL_MS;
            if (waited % CLAIM_AGAIN_MS === 0) ask();
            look();
        }, CONTROLLER_POLL_MS);
        sw.addEventListener('controllerchange', look);
        ask();
    });
}

export function isSynPath(p) {
    return typeof p === 'string' && p.length >= 1 && p.length <= 8192 && p[0] === '/' && !/[\s\x00-\x1f\x7f]/.test(p);
}

function isMethod(m) {
    return typeof m === 'string' && /^[A-Z]{1,16}$/.test(m);
}

// Origin is set from the worker's attribution; these are refused so nothing the page names reaches
// the
// SYN unless it is a plain header with a plain value.
const DROPPED_HEADERS = new Set(['origin', 'host', 'connection', 'upgrade', 'forwarded', 'te', 'trailer',
    'transfer-encoding', 'keep-alive', 'proxy-connection', 'proxy-authorization']);
function filterRequestHeaders(headers) {
    const out = {};
    for (const [k, v] of Object.entries(headers || {})) {
        const name = String(k).toLowerCase();
        if (!/^[a-z0-9!#$%&'*+.^_`|~-]{1,64}$/.test(name)) continue;
        if (DROPPED_HEADERS.has(name) || name.startsWith('x-lem-') || name.startsWith('x-forwarded-')) continue;
        if (typeof v !== 'string' || v.length > 8192 || /[\r\n\x00]/.test(v)) continue;
        out[name] = v;
    }
    return out;
}

const TOKEN_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$/;
function shimMessage(m) {
    if (m === null || typeof m !== 'object') return null;
    switch (m.type) {
        case 'ws_open': {
            if (!Number.isSafeInteger(m.openId) || !isSynPath(m.pathname)) return null;
            const raw = m.protocols === undefined || m.protocols === null ? []
                : (Array.isArray(m.protocols) ? m.protocols : [m.protocols]);
            if (raw.length > 8 || !raw.every((p) => typeof p === 'string' && TOKEN_RE.test(p))) return null;
            return { type: 'ws_open', openId: m.openId, pathname: m.pathname, protocols: [...raw] };
        }
        case 'ws_send':
            if (!Number.isSafeInteger(m.streamId)) return null;
            if (m.isText === true && typeof m.data === 'string') return { type: 'ws_send', streamId: m.streamId, isText: true, data: m.data };
            if (m.isText !== true && (m.data instanceof ArrayBuffer || ArrayBuffer.isView(m.data))) {
                const data = ArrayBuffer.isView(m.data)
                    ? new Uint8Array(m.data.buffer, m.data.byteOffset, m.data.byteLength) : new Uint8Array(m.data);
                return { type: 'ws_send', streamId: m.streamId, isText: false, data };
            }
            return null;
        case 'ws_close':
            if (!Number.isSafeInteger(m.streamId)) return null;
            return {
                type: 'ws_close', streamId: m.streamId,
                code: Number.isSafeInteger(m.code) ? m.code : 1000,
                reason: typeof m.reason === 'string' ? m.reason.slice(0, 123) : '',
            };
        default:
            return null;
    }
}

export class RelayPace {
    constructor(now = () => performance.now(), hidden = () => document.hidden) {
        this.now = now;
        this.hidden = hidden;
        this.due = 0;
    }

    // How many ms to wait before sending bytes. A hidden tab's timers fire once a second, so it
    // sends a second's worth at each.
    take(bytes) {
        const now = this.now();
        const burstMs = this.hidden() ? 1000 : RELAY_BURST / RELAY_RATE * 1000;
        this.due = Math.max(this.due, now - burstMs) + bytes / RELAY_RATE * 1000;
        return this.due - now;
    }
}

// Cumulative counts, as on the wire: a duplicate or late window_update is a no-op, not extra
// credit.
// Must match the Go connector's stream.
export class StreamCredit {
    constructor(adaptive = false, now = () => performance.now()) {
        this.adaptive = adaptive;
        this.now = now;
        this.window = STREAM_WINDOW;
        this.rateAt = -1;
        this.rateFrom = 0;
        // The link's round trip, 0 before it was timed; when the grant being timed went out, and
        // when the next is to be.
        this.rtt = 0;
        this.probeAt = -1;
        this.probeFrom = 0;
        this.probeDue = 0;
        this.sendLimit = STREAM_WINDOW;  // the SYN opens both directions
        this.sent = 0;
        this.receiveLimit = STREAM_WINDOW;
        this.received = 0;
        this.consumed = 0;
        this.lastUpdate = 0;
        this.overrun = false;
        this.updateRetry = 0;
        this.updateRetryMs = 0;
        this.updateRefused = false;
        this.closed = false;
        this.waiters = [];
    }

    // Free frames (SYN, empty FIN) never wait.
    async reserve(bytes) {
        while (!this.closed && this.sent + bytes > this.sendLimit) {
            await new Promise(r => this.waiters.push(r));
        }
        if (this.closed) return false;
        this.sent += bytes;
        return true;
    }

    raiseSendLimit(max) {
        if (max <= this.sendLimit) return;
        this.sendLimit = max;
        this._wake();
    }

    close() {
        this.closed = true;
        this._wake();
    }

    _wake() {
        const w = this.waiters;
        this.waiters = [];
        for (const r of w) r();
    }

    // An overrun is logged and kept, not dropped: dropping would corrupt the stream.
    arrived(bytes, streamId) {
        this.received += bytes;
        // The first byte past what was granted before the probe is the first the probe's grant
        // let through. A sample longer than rttMax is a sender that had nothing to send.
        if (this.probeAt >= 0 && this.received > this.probeFrom) {
            const rtt = this.now() - this.probeAt;
            if (rtt <= ADAPT.rttMax) this.rtt = rtt;
            this.probeAt = -1;
        }
        if (this.received > this.receiveLimit && !this.overrun) {
            this.overrun = true;
            console.warn(`[Connection] stream ${streamId}: peer sent past its window ` +
                `(${this.received} > ${this.receiveLimit})`);
        }
    }

    consume(bytes) {
        this.consumed += bytes;
        if (!this.adaptive) {
            if (this.consumed - this.lastUpdate < STREAM_WINDOW_UPDATE_AT) return 0;
            this.lastUpdate = this.consumed;
            this.receiveLimit = this.consumed + STREAM_WINDOW;
            return this.receiveLimit;
        }
        const t = this.now();
        this.adapt(t);
        // A sender stops at the first frame that does not fit in what it was granted, so one
        // whose bytes are all here but less than a frame's worth may be waiting for a grant: it
        // is given one, whatever the window was when the last grant went.
        const drained = this.receiveLimit - this.received < MAX_FRAME_PAYLOAD;
        if (this.consumed - this.lastUpdate < this.window / 4 && !drained) return 0;
        const probe = t >= this.probeDue;
        // Waits for what was granted to arrive; a sender with no more to send needs no grant.
        if (probe && !drained) return 0;
        // Never lower than granted already: a grant cannot be taken back.
        // Whole bytes: the engine refuses a grant that is not.
        const limit = Math.max(this.receiveLimit, Math.floor(this.consumed + this.window));
        if (limit === this.receiveLimit) return 0;
        if (probe) {
            this.probeFrom = this.receiveLimit;
            this.probeAt = t;
            this.probeDue = t + ADAPT.probeMs;
        }
        this.lastUpdate = this.consumed;
        this.receiveLimit = limit;
        return limit;
    }

    adapt(t) {
        if (this.rateAt < 0) {
            this.rateAt = t;
            this.rateFrom = this.consumed;
            return;
        }
        const span = t - this.rateAt;
        if (span < ADAPT.rateMs) return;
        const rate = (this.consumed - this.rateFrom) / span;
        this.rateAt = t;
        this.rateFrom = this.consumed;
        const want = rate * Math.max(ADAPT.lagMs, 2 * this.rtt);
        this.window = Math.round(Math.min(ADAPT.max, Math.max(ADAPT.min, want, this.window * ADAPT.shrink)));
    }
}

// Stream ids carry on across a soft reconnect, so a late frame from an old stream is never taken
// for a new one.
// A v4 listener resets any stream that overruns its window, so every send after the SYN must go
// through sendOnStream.
export class SwspChannel {
    constructor() {
        this.dc = null;
        this.version = 0;
        this.credit = new Map();
        this.nextStreamId = 1;     // 0 is control
        this.relayed = false;
        this.relayPace = new RelayPace();
        // Called with the channel a frame could not be sent on. Set by the channel's owner, who
        // ends the connection: this class cannot.
        this.onSendFailed = null;
    }

    // Header, little-endian: u32 stream id, u16 flags, u16 payload length, then the payload.
    static createFrame(streamId, flags, payload) {
        let payloadBytes;
        if (typeof payload === 'string') {
            payloadBytes = new TextEncoder().encode(payload);
        } else if (payload instanceof ArrayBuffer) {
            payloadBytes = new Uint8Array(payload);
        } else {
            payloadBytes = payload;
        }

        // Past the length field setUint16 would write the length modulo 65536 and the peer drop
        // the frame as malformed, with nothing said on either side; just under it the channel
        // may refuse the message. Whoever has more than a frame's worth sends pieces.
        if (payloadBytes.byteLength > MAX_FRAME_PAYLOAD) {
            throw new RangeError(`frame payload of ${payloadBytes.byteLength} bytes: a frame holds ${MAX_FRAME_PAYLOAD}`);
        }

        const buffer = new ArrayBuffer(FRAME_HEADER + payloadBytes.byteLength);
        const view = new DataView(buffer);
        view.setUint32(0, streamId, true);
        view.setUint16(4, flags, true);
        view.setUint16(6, payloadBytes.byteLength, true);
        new Uint8Array(buffer).set(payloadBytes, 8);
        return buffer;
    }

    // null for a message that is no frame, which the reader drops whole, as the engine's does: a
    // length field that is not the payload's length says nothing of which of the two is right.
    static parseFrame(buffer) {
        if (buffer.byteLength < FRAME_HEADER) return null;
        const view = new DataView(buffer);
        const streamId = view.getUint32(0, true);
        const flags = view.getUint16(4, true);
        const length = view.getUint16(6, true);
        if (buffer.byteLength !== FRAME_HEADER + length) return null;
        const payload = buffer.slice(FRAME_HEADER);
        return { streamId, flags, payload };
    }

    attach(dc) {
        this.dc = dc;
        dc.binaryType = 'arraybuffer';
    }

    // Credit belongs to the channel it was granted on: waiting senders see their stream as ended.
    detach() {
        this.close();
        this.dc = null;
        this.relayed = false;
        for (const [, credit] of this.credit) credit.close();
        this.credit.clear();
        this.version = 0;
    }

    close() {
        try { this.dc?.close(); } catch (e) {  }
    }

    // The channel opens before the session is agreed (session.hello, connect, ready), and the engine
    // takes no stream before that.
    get open() { return this.version > 0 && this.dc?.readyState === 'open'; }
    get state() { return this.dc ? this.dc.readyState : 'missing'; }
    get bufferedAmount() { return this.dc ? this.dc.bufferedAmount : 0; }
    get flowControl() { return this.version >= 4; }

    newStreamId() { return this.nextStreamId++; }

    // Outside the credit: only for a SYN, which costs nothing. False when the frame did not go;
    // nothing a channel does is thrown, so a caller deep in its own setup is never left half
    // done. Two ways not to go. The channel is no longer open, which can be so before its close
    // event or with none at all: reported to the owner, since the connection is over. Or the
    // channel is open and would not take this message (its send buffer is full, which a page
    // with enough sockets can bring about): that costs the caller its one stream, not every
    // stream of the session, so nothing is reported. With no channel attached there is nothing
    // to end. quiet: a repeat of a send already said to have failed.
    send(streamId, flags, payload, quiet = false) {
        const frame = SwspChannel.createFrame(streamId, flags, payload);
        const dc = this.dc;
        if (dc === null) return false;
        if (dc.readyState === 'open') {
            try {
                dc.send(frame);
                return true;
            } catch (e) {
                if (!quiet) console.warn(`[Connection] stream ${streamId}: send failed:`, e);
            }
            // A send can also be what finds the channel gone.
            if (dc.readyState === 'open') return false;
        }
        if (this.onSendFailed) this.onSendFailed(dc);
        return false;
    }

    sendControl(msg, quiet = false) {
        return this.send(0, FLAG_SYN, JSON.stringify(msg), quiet);
    }

    // Called as the SYN goes out: the SYN opens the initial window in both directions.
    // adaptive: the window follows what the stream takes (ADAPT) instead of standing at its
    // most. Grants only ever rise, so a peer of any version takes them as they come.
    openCredit(streamId, { adaptive = false } = {}) {
        if (this.flowControl) this.credit.set(streamId, new StreamCredit(adaptive));
    }

    async sendOnStream(streamId, flags, payload) {
        const bytes = (flags & FLAG_SYN) ? 0 : payload.byteLength;
        const credit = this.credit.get(streamId);
        if (this.flowControl) {
            if (!credit) return false;
            if (bytes > 0 && !(await credit.reserve(bytes))) return false;
        }
        const wait = this.relayed && bytes > 0 ? this.relayPace.take(bytes) : 0;
        if (wait > 0) {
            await new Promise(r => setTimeout(r, wait));
            if (credit?.closed) return false;
        }
        return this.send(streamId, flags, payload);
    }

    // ws.send() returns at once, so one send can wait for credit while the next arrives; the chain
    // keeps
    // them in order, with a close behind the data before it. Resolves to whether all of it went.
    // After a frame that did not, the stream has a hole in it: nothing queued behind goes either,
    // and the caller ends the stream.
    queueOnStream(stream, streamId, frames) {
        stream.sendChain = (stream.sendChain || Promise.resolve()).then(async () => {
            if (stream.sendBroken) return false;
            for (const [flags, payload] of frames) {
                if (!(await this.sendOnStream(streamId, flags, payload))) {
                    stream.sendBroken = true;
                    return false;
                }
            }
            return true;
        });
        return stream.sendChain;
    }

    // consumedNow is true where the reader cannot be slowed (a WebSocket); an http response's bytes
    // count
    // only once the worker reports its reader took them.
    onArrived(frame, consumedNow) {
        if (frame.flags & FLAG_SYN) return;
        const credit = this.credit.get(frame.streamId);
        if (!credit) return;
        credit.arrived(frame.payload.byteLength, frame.streamId);
        if (consumedNow) this.onConsumed(frame.streamId, frame.payload.byteLength);
    }

    onConsumed(streamId, bytes) {
        const credit = this.credit.get(streamId);
        if (!credit || credit.closed || bytes < 0) return;
        const was = credit.lastUpdate;
        const max = credit.consume(bytes);
        if (!max) return;
        if (this.sendControl({ type: 'window_update', stream_id: streamId, max_bytes: max }, credit.updateRefused)) {
            credit.updateRetryMs = 0;
            return;
        }
        // An update that did not go leaves the device waiting at its limit for good if nothing
        // more is consumed here: it stays owed, and is offered again while the channel is open.
        // Ever later, and said once a stream: a device that has stopped reading refuses every
        // stream's updates for as long as it does.
        credit.lastUpdate = was;
        credit.updateRefused = true;
        if (!this.open || credit.updateRetry) return;
        credit.updateRetryMs = Math.min(credit.updateRetryMs * 2 || WINDOW_UPDATE_RETRY_MS, WINDOW_UPDATE_RETRY_MAX_MS);
        credit.updateRetry = setTimeout(() => {
            credit.updateRetry = 0;
            this.onConsumed(streamId, 0);
        }, credit.updateRetryMs);
    }

    raiseSendLimit(streamId, max) {
        if (this.flowControl && max > 0) this.credit.get(streamId)?.raiseSendLimit(max);
    }

    dropCredit(streamId) {
        const credit = this.credit.get(streamId);
        if (!credit) return;
        credit.close();
        this.credit.delete(streamId);
    }

    // Without a reset the device keeps sending a stream nobody reads. v2/v3 cannot say this.
    // The device holds a stream, and what it opened for it, until it hears of the end. A reset
    // the open channel would not take is therefore not dropped and not waited on: the session
    // ends, which frees every stream.
    resetStream(streamId, code, message) {
        if (!this.flowControl) return;
        this.dropCredit(streamId);
        const dc = this.dc;
        if (this.sendControl({ type: 'stream_reset', stream_id: streamId, code, message })) return;
        if (dc !== null && dc.readyState === 'open' && this.onSendFailed) this.onSendFailed(dc);
    }
}

// The SYN is built from this frame's state: only the method, path and filtered headers come from
// the page.
export class ProxyRequests {
    constructor(swsp, hooks, debug) {
        this.swsp = swsp;
        this.hooks = hooks;
        this.debug = debug;
        this.pending = new Map();
        // In arrival order; each holds no stream until begin().
        this.queue = [];
        // Came while the channel was not open: each waits for resume() (start).
        this.held = [];
        // Lowered to what the engine took when it refused one, raised again with each answer.
        this.limit = PROXY_MAX_STREAMS;
        this.retryTimer = 0;
        this.pumping = false;
        this.keptAliveAt = 0;
        // Backstop: an upload or a stalled response gets no frames to trigger keepWorkerAlive.
        setInterval(() => this.keepWorkerAlive(), SW_KEEPALIVE_MS);
    }

    has(streamId) { return this.pending.has(streamId); }

    // Port traffic does not count as worker activity: Firefox stopped an idle worker within 45s and
    // the
    // response ended short as if complete. Called per frame too, since hidden tabs throttle timers,
    // not frames.
    keepWorkerAlive() {
        if (this.pending.size === 0 && this.queue.length === 0) return;
        const now = Date.now();
        if (now - this.keptAliveAt < SW_KEEPALIVE_MS) return;
        this.keptAliveAt = now;
        // Not .controller, which Chrome can drop from a page that is still alive.
        navigator.serviceWorker.ready
            .then((reg) => reg.active?.postMessage({ type: 'keepalive' }))
            .catch(() => {});
    }

    start(data, responsePort) {
        const { method, url, headers, hasBody, contentLength, attributed } = data;
        if (this.debug) console.log(`[Connection] Received proxy request: ${method} ${new URL(url).pathname}, DC state: ${this.swsp.state}`);

        const parsed = new URL(url);
        const fullPath = parsed.pathname + parsed.search;
        if (parsed.origin !== location.origin || !isSynPath(fullPath) || !isMethod(method)) {
            responsePort.postMessage({ type: 'proxy_error', message: 'Refused request' });
            return;
        }

        const entry = { data, responsePort, fullPath, early: [], queued: false };
        this.wait(entry);
        // Between two connections a request waits for the next session's resume(), sending nothing
        // meanwhile: refused, it would be an error page for good.
        if (!this.swsp.open) {
            entry.held = setTimeout(() => {
                const i = this.held.indexOf(entry);
                if (i < 0) return;
                this.held.splice(i, 1);
                console.warn('[Connection] Data channel not open, rejecting request');
                responsePort.postMessage({ type: 'proxy_error', message: 'Data channel not open' });
            }, OPEN_WAIT_MS);
            this.held.push(entry);
            return;
        }
        this.queue.push(entry);
        this.pump();
        if (this.queue.includes(entry)) this.markQueued(entry);
    }

    // The worker's deadline for an answer leaves out the time a request waits its turn here: on a
    // slow link a page's later modules wait for its earlier ones' answers to end, which is no
    // sign that the machine is not answering.
    markQueued(entry) {
        entry.queued = true;
        entry.responsePort.postMessage({ type: 'proxy_queued' });
    }

    // The session is open: the requests that came while the channel was not go out, in order.
    resume() {
        if (!this.swsp.open || this.held.length === 0) return;
        for (const entry of this.held.splice(0)) {
            clearTimeout(entry.held);
            this.queue.push(entry);
        }
        this.pump();
        for (const entry of this.queue) if (!entry.queued) this.markQueued(entry);
    }

    // A queued request's upload waits with it; a cancel, the page's abort, takes it out.
    wait(entry) {
        entry.responsePort.onmessage = (event) => {
            if (event.data?.type !== 'proxy_cancel') return entry.early.push(event.data);
            const i = this.queue.indexOf(entry);
            if (i >= 0) this.queue.splice(i, 1);
            const h = this.held.indexOf(entry);
            if (h >= 0) {
                clearTimeout(entry.held);
                this.held.splice(h, 1);
            }
        };
    }

    pump() {
        if (this.pumping || this.retryTimer) return;
        this.pumping = true;
        try {
            while (this.queue.length > 0 && this.pending.size < this.limit) this.begin(this.queue.shift());
        } finally {
            this.pumping = false;
        }
    }

    // Every end of a request's stream comes here, so the next in the queue goes out.
    free(streamId) {
        this.pending.delete(streamId);
        this.pump();
    }

    begin(entry) {
        const { data, responsePort, fullPath } = entry;
        const { method, headers, hasBody, contentLength, attributed } = data;
        if (!this.swsp.open) {
            responsePort.postMessage({ type: 'proxy_error', message: 'Connection lost' });
            return;
        }

        if (entry.queued) {
            entry.queued = false;
            responsePort.postMessage({ type: 'proxy_begun' });
        }
        const streamId = this.swsp.newStreamId();

        // Only until the response headers arrive: after that, silence is normal backpressure.
        let timeout;
        const resetTimeout = () => {
            clearTimeout(timeout);
            timeout = setTimeout(() => {
                this.pending.delete(streamId);
                this.swsp.resetStream(streamId, 'timeout', 'no response within 30s');
                this.pump();
                responsePort.postMessage({ type: 'proxy_error', message: 'Request timeout' });
            }, 30000);
            // Kept on the entry, which is what other code clears: it must always hold the live
            // timer.
            const req = this.pending.get(streamId);
            if (req) req.timeout = timeout;
        };
        resetTimeout();

        this.pending.set(streamId, {
            entry,
            responsePort,
            timeout,
            resetTimeout,
            bytesReceived: 0,
            startTime: Date.now(),
            nextLogMB: 50,
            isUpload: hasBody
        });

        // An attributed unsafe method carries location.origin, which the engine rewrites and
        // checks; GET and
        // unattributed requests carry no Origin. Unsafe: any method but GET, HEAD and OPTIONS, or a
        // method override.
        const synHeaders = filterRequestHeaders(headers);
        const unsafe = !['GET', 'HEAD', 'OPTIONS'].includes(method)
            || ['x-http-method-override', 'x-method-override', 'x-http-method'].some((h) => h in synHeaders);
        if (attributed && unsafe) synHeaders.origin = location.origin;
        const requestMeta = { type: 'http', resource: this.hooks.resource(), method, pathname: fullPath, headers: synHeaders };
        if (hasBody) requestMeta.contentLength = contentLength;

        let onUpload = null;
        responsePort.onmessage = (event) => {
            const msg = event.data;
            if (msg.type === 'proxy_consumed') {
                this.swsp.onConsumed(streamId, msg.bytes);
            } else if (msg.type === 'proxy_cancel') {
                this.cancel(streamId);
            } else if (onUpload) {
                onUpload(msg);
            }
        };

        this.swsp.openCredit(streamId);

        // A SYN that did not go is a request that never started: it is answered and forgotten
        // here, whichever way it failed, and not left to its timeout or to a session's end, which
        // may not come. Thrown: the page's path and headers add up to more than one frame holds.
        let sent = false;
        let why = 'Connection lost';
        try {
            sent = this.swsp.send(streamId, hasBody ? FLAG_SYN : FLAG_SYN | FLAG_FIN, JSON.stringify(requestMeta));
        } catch (e) {
            why = 'Request headers too large';
        }
        if (!sent) {
            clearTimeout(timeout);
            this.pending.delete(streamId);
            this.swsp.dropCredit(streamId);
            responsePort.postMessage({ type: 'proxy_error', message: why });
            return;
        }
        if (!hasBody) return;

        let bytesSent = 0;
        let lastProgress = 0;
        let processingChain = Promise.resolve();
        let failed = false;

        // Once: the chunks queued behind the failed one would each report again.
        const failUpload = (msg) => {
            if (failed) return;
            failed = true;
            // Its timer too, or the request would be answered a second time when that ran out.
            clearTimeout(this.pending.get(streamId)?.timeout);
            this.free(streamId);
            responsePort.postMessage({ type: 'proxy_error', message: msg });
        };

        const isOpen = () => this.swsp.open;

        // The device stopped the stream, which it then knows; or the channel would not take a
        // frame of it, the body has a hole, and the device is told the stream is over.
        const stopUpload = () => {
            if (!isOpen()) return failUpload('Connection lost');
            if (this.swsp.credit.has(streamId)) this.swsp.resetStream(streamId, 'send_failed', 'the upload stopped');
            return failUpload('Upload stopped by device');
        };

        onUpload = (msg) => {
            processingChain = processingChain.then(async () => {
                if (failed) return;
                if (!isOpen()) return failUpload('Connection lost');

                if (msg.type === 'upload_chunk') {
                    const data = msg.data;

                    for (let i = 0; i < data.byteLength; i += SWSP_CHUNK_SIZE) {
                        while (isOpen() && this.swsp.bufferedAmount > 1024 * 1024) {
                            await new Promise(r => setTimeout(r, 10));
                        }
                        if (!isOpen()) return failUpload('Connection lost');

                        const chunk = data.subarray(i, Math.min(i + SWSP_CHUNK_SIZE, data.byteLength));
                        if (!(await this.swsp.sendOnStream(streamId, FLAG_DAT, chunk))) return stopUpload();
                    }

                    bytesSent += data.byteLength;
                    // Without upload_credit the worker reads the whole body into this tab's memory.
                    responsePort.postMessage({ type: 'upload_credit', max: bytesSent + UPLOAD_CREDIT });

                    const now = Date.now();
                    if (now - lastProgress > 100) {
                        lastProgress = now;
                        resetTimeout();
                    }
                } else if (msg.type === 'upload_end') {
                    if (!isOpen()) return failUpload('Connection lost');
                    if (!(await this.swsp.sendOnStream(streamId, FLAG_FIN, new Uint8Array(0)))) return stopUpload();
                }
            });
        };
        for (const msg of entry.early) onUpload(msg);
        entry.early = [];
    }

    onFrame(frame) {
        const req = this.pending.get(frame.streamId);
        if (!req) return;
        this.keepWorkerAlive();
        // Not consumed yet: the worker reports that as its reader takes the bytes (proxy_consumed).
        this.swsp.onArrived(frame, false);

        // v2/v3 cannot stop the device after a cancel: the rest is dropped.
        if (req.cancelled) {
            if (frame.flags & FLAG_FIN) this.free(frame.streamId);
            return;
        }

        if (frame.flags & FLAG_SYN) {
            const text = new TextDecoder().decode(frame.payload);
            const metadata = JSON.parse(text);
            const status = metadata.status || 200;
            if (this.debug) console.log(`[Connection] Response for stream ${frame.streamId}: ${status}`);

            clearTimeout(req.timeout);
            req.answered = true;
            if (this.limit < PROXY_MAX_STREAMS) this.limit++;

            // The worker turns a Location naming the upstream's literal address into a path.
            req.responsePort.postMessage({
                type: 'proxy_headers',
                status: status,
                headers: metadata.headers || {},
                upstream: this.hooks.upstreamOrigin(),
            });
        }

        if (frame.flags & FLAG_FIN) {
            if (frame.payload.byteLength > 0 && !(frame.flags & FLAG_SYN)) {
                req.bytesReceived += frame.payload.byteLength;
                const data = new Uint8Array(frame.payload);
                req.responsePort.postMessage({ type: 'proxy_chunk', data }, [data.buffer]);
            }

            if (req.bytesReceived > 1024 * 1024) {
                const elapsed = (Date.now() - req.startTime) / 1000;
                const sizeMB = req.bytesReceived / (1024 * 1024);
                const speed = elapsed > 0 ? (sizeMB / elapsed).toFixed(1) : '0';
                console.log(`Download complete: ${sizeMB.toFixed(0)} MB in ${elapsed.toFixed(1)}s (${speed} MB/s)`);
            }

            req.responsePort.postMessage({ type: 'proxy_end' });
            this.swsp.dropCredit(frame.streamId);
            this.free(frame.streamId);
        } else if (!(frame.flags & FLAG_SYN) && frame.payload.byteLength > 0) {
            req.bytesReceived += frame.payload.byteLength;
            const data = new Uint8Array(frame.payload);
            req.responsePort.postMessage({ type: 'proxy_chunk', data }, [data.buffer]);

            const currentMB = req.bytesReceived / (1024 * 1024);
            if (currentMB >= req.nextLogMB) {
                const elapsed = (Date.now() - req.startTime) / 1000;
                const speed = elapsed > 0 ? (currentMB / elapsed).toFixed(1) : '0';
                console.log(`Download: ${currentMB.toFixed(0)} MB (${speed} MB/s)`);
                req.nextLogMB += 50;
            }
        }
    }

    cancel(streamId) {
        const req = this.pending.get(streamId);
        if (!req) return;
        clearTimeout(req.timeout);
        if (this.swsp.flowControl) {
            this.pending.delete(streamId);
            this.swsp.resetStream(streamId, 'cancelled', 'the reader went away');
            this.pump();
        } else {
            req.cancelled = true;
        }
    }

    onReset(streamId, why, code) {
        const req = this.pending.get(streamId);
        if (!req) return;
        clearTimeout(req.timeout);
        this.pending.delete(streamId);
        // Busy before an answer, on a request with no body, is a SYN the engine refused before
        // admission: the app never saw it, so it goes again, first, once one of ours ends. A body
        // may have reached the app and is gone from the worker: that request fails as before.
        if (code === 'busy' && !req.isUpload && !req.answered) {
            this.wait(req.entry);
            this.queue.unshift(req.entry);
            this.markQueued(req.entry);
            this.limit = Math.max(1, this.pending.size);
            if (this.pending.size === 0 && !this.retryTimer) {
                this.retryTimer = setTimeout(() => {
                    this.retryTimer = 0;
                    this.pump();
                }, BUSY_RETRY_MS);
            }
            return;
        }
        req.responsePort.postMessage({ type: 'proxy_error', message: why });
        this.pump();
    }

    // Requests on a gone channel can never be answered: end them now, so the next goes out on the
    // new channel. The queued ones too: they were meant for this one.
    failAll(message) {
        for (const [, req] of this.pending) {
            clearTimeout(req.timeout);
            try { req.responsePort.postMessage({ type: 'proxy_error', message }); } catch (e) {}
        }
        this.pending.clear();
        for (const { responsePort } of this.queue.splice(0)) {
            try { responsePort.postMessage({ type: 'proxy_error', message }); } catch (e) {}
        }
        clearTimeout(this.retryTimer);
        this.retryTimer = 0;
        this.limit = PROXY_MAX_STREAMS;
    }
}

// The SYN's cookie and origin come from the hooks, never the page; only the path and subprotocols
// are
// the page's. Page script cannot open a stream of any other type.
export class SocketBridge {
    constructor(swsp, hooks, debug) {
        this.swsp = swsp;
        this.hooks = hooks;
        this.debug = debug;
        this.streams = new Map();
    }

    has(streamId) { return this.streams.has(streamId); }

    // Only to this origin: a frame that navigated elsewhere must not get socket traffic.
    static post(page, msg) { page.postMessage(msg, location.origin); }

    onPageMessage(raw, page) {
        const msg = shimMessage(raw);
        if (msg === null) return;
        if (msg.type === 'ws_open') this.open(msg, page);
        else if (!this.swsp.open) return;
        else if (msg.type === 'ws_send') this.send(msg);
        else if (msg.type === 'ws_close') this.close(msg);
    }

    async open(msg, page) {
        // Cookies first: the stream id must not be taken before the SYN can go.
        const cookies = await this.hooks.cookies(msg.pathname.split('?')[0]);
        const streamId = this.swsp.newStreamId();
        // The shim matches a waiting socket by openId until it has the streamId, so the assign goes
        // first.
        const assign = () => SocketBridge.post(page, { type: 'ws_assign', openId: msg.openId, streamId });
        const refuse = (code, reason) => {
            assign();
            SocketBridge.post(page, { type: 'ws_closed', streamId, code, reason });
        };

        // Refuse rather than drop: a dropped open hung in CONNECTING forever.
        if (!this.swsp.open) return refuse(1006, '');

        if (this.debug) console.log(`[Connection] ws_open ${msg.pathname}, streamId=${streamId}`);
        const headers = { origin: location.origin };
        if (cookies) headers.cookie = cookies;
        if (msg.protocols.length > 0) headers['sec-websocket-protocol'] = msg.protocols.join(', ');
        const syn = { type: 'websocket', resource: this.hooks.resource(), pathname: msg.pathname, headers };
        this.streams.set(streamId, { page, kind: 'websocket', protocols: msg.protocols });
        assign();
        this.swsp.openCredit(streamId);
        // A SYN that did not go, or that the cookies made more than one frame holds (thrown):
        // refused, not left CONNECTING.
        let sent = false;
        try {
            sent = this.swsp.send(streamId, FLAG_SYN, JSON.stringify(syn));
        } catch (e) { /* too large */ }
        if (sent) return;
        this.streams.delete(streamId);
        this.swsp.dropCredit(streamId);
        SocketBridge.post(page, { type: 'ws_closed', streamId, code: 1006, reason: '' });
    }

    send(msg) {
        const s = this.streams.get(msg.streamId);
        if (!s) return;
        const bytes = msg.isText ? new TextEncoder().encode(msg.data) : new Uint8Array(msg.data);

        // [1 byte type: 0 text, 1 binary][message], in pieces of at most SWSP_CHUNK_SIZE; FLAG_MORE
        // on all
        // but the last.
        const payload = new Uint8Array(1 + bytes.length);
        payload[0] = msg.isText ? 0 : 1;
        payload.set(bytes, 1);
        const frames = [];
        for (let off = 0; off < payload.length; off += SWSP_CHUNK_SIZE) {
            const end = off + SWSP_CHUNK_SIZE;
            const flags = end >= payload.length ? FLAG_DAT : (FLAG_DAT | FLAG_MORE);
            frames.push([flags, payload.subarray(off, Math.min(end, payload.length))]);
        }
        const streamId = msg.streamId;
        this.swsp.queueOnStream(s, streamId, frames).then((sent) => {
            // Not sent because the stream or the session ended meanwhile: those close the socket
            // themselves. Otherwise the channel would not take a frame, and a message with a
            // piece missing must not be followed by the next: the socket closes, as on a reset.
            if (sent || this.streams.get(streamId) !== s || !this.swsp.open) return;
            this.swsp.resetStream(streamId, 'send_failed', 'a message could not be sent');
            this.onReset(streamId, 'send failed');
        });
    }

    close(msg) {
        const s = this.streams.get(msg.streamId);
        if (!s) return;
        this.streams.delete(msg.streamId);
        const streamId = msg.streamId;
        // A FIN that did not go, itself or because a message before it did not, on a stream
        // the device still holds: the reset says the end in its place.
        this.swsp.queueOnStream(s, streamId, [[FLAG_FIN, new Uint8Array(0)]]).then((sent) => {
            if (!sent && this.swsp.open && this.swsp.credit.has(streamId)) {
                this.swsp.resetStream(streamId, 'send_failed', 'the close could not be sent');
            } else {
                this.swsp.dropCredit(streamId);
            }
        });
        // The close event comes from here: without it the socket sat in CLOSING and onclose never
        // ran.
        SocketBridge.post(s.page, {
            type: 'ws_closed', streamId,
            code: msg.code || 1000, reason: msg.reason || '',
        });
    }

    // A piece counts as consumed when it joins reassembly, or a message larger than the window
    // could never complete.
    onFrame(frame) {
        const s = this.streams.get(frame.streamId);
        if (!s) return;
        this.swsp.onArrived(frame, true);
        if (frame.flags & FLAG_FIN) this.swsp.dropCredit(frame.streamId);
        this.onWebSocketFrame(frame, s);
    }

    onWebSocketFrame(frame, s) {
        const streamId = frame.streamId;
        if (frame.flags & FLAG_SYN) {
            let protocol = '';
            if (frame.payload && frame.payload.byteLength > 0) {
                try {
                    const info = JSON.parse(new TextDecoder().decode(frame.payload));
                    if (typeof info.protocol === 'string' && s.protocols.includes(info.protocol)) protocol = info.protocol;
                } catch (e) {}
            }
            if (this.debug) console.log(`[Connection] ws SYN ack from device, streamId=${streamId}`);
            SocketBridge.post(s.page, { type: 'ws_opened', streamId, protocol });
        }

        if (frame.flags & FLAG_FIN) {
            // Default 1006, not 1000: SockJS-style clients treat 1000 as final and would not retry.
            let code = 1006;
            let reason = '';
            if (frame.payload && frame.payload.byteLength > 0) {
                try {
                    const info = JSON.parse(new TextDecoder().decode(frame.payload));
                    if (typeof info.code === 'number') code = info.code;
                    if (typeof info.reason === 'string') reason = info.reason;
                } catch (e) {}
            }
            if (this.debug) console.log(`[Connection] ws FIN from device, streamId=${streamId} code=${code} reason=${JSON.stringify(reason)}`);
            this.streams.delete(streamId);
            SocketBridge.post(s.page, { type: 'ws_closed', streamId, code, reason });
            return;
        }

        if (frame.payload.byteLength === 0 || (frame.flags & FLAG_SYN)) return;
        const part = new Uint8Array(frame.payload);
        if (frame.flags & FLAG_MORE) {
            (s.rx || (s.rx = [])).push(part);
            return;
        }
        let full = part;
        if (s.rx) {
            s.rx.push(part);
            full = new Uint8Array(s.rx.reduce((n, a) => n + a.byteLength, 0));
            let o = 0;
            for (const a of s.rx) { full.set(a, o); o += a.byteLength; }
            s.rx = null;
        }
        const messageBytes = full.slice(1);
        const data = full[0] === 0 ? new TextDecoder().decode(messageBytes) : messageBytes.buffer;
        SocketBridge.post(s.page, { type: 'ws_message', streamId, data });
    }

    onReset(streamId, why) {
        const s = this.streams.get(streamId);
        if (!s) return;
        this.streams.delete(streamId);
        SocketBridge.post(s.page, { type: 'ws_closed', streamId, code: 1011, reason: why });
    }

    // Close every socket as a FIN would: a new peer connection means new device streams, and a
    // socket
    // left OPEN would stay silent forever.
    closeAll() {
        for (const [streamId, s] of this.streams) {
            SocketBridge.post(s.page, { type: 'ws_closed', streamId, code: 1006, reason: '' });
        }
        this.streams.clear();
    }
}

// Nothing about this frame (title, icon, location) goes to the dashboard, so a content page has no
// message with which to steer the top page.
export class ContentFrame {
    constructor() {
        this.el = null;
    }

    // Trusted only together with the origin check: source alone is not enough.
    isFrom(source) { return !!this.el && source === this.el.contentWindow; }

    // Empty until open().
    create() {
        if (this.el) return;
        const iframe = this.el = document.createElement('iframe');
        iframe.id = 'app-frame';
        // Popups escape the sandbox so an app's external link opens as an ordinary page.
        iframe.sandbox = 'allow-scripts allow-same-origin allow-forms allow-popups ' +
            'allow-popups-to-escape-sandbox allow-downloads allow-modals';
        // Camera, microphone and clipboard-read are deliberately not granted.
        iframe.allow = 'clipboard-write; fullscreen';
        iframe.className = 'app';
        document.body.appendChild(iframe);
    }

    open(path = '/') { this.el.src = path; }
}

// The page an app is on in one pane of the dashboard, for its next frame in the same browser tab: in
// this origin's own sessionStorage, by a key the dashboard names. The dashboard is never told the
// page. App script can write it, so it is held to the first path's rule as it is read.
const PAGE = '__lem.page.';

export function keepPage(key, target) {
    if (key === undefined) return;
    try { sessionStorage.setItem(PAGE + key, target); } catch { /* the next frame opens / */ }
}

function keptPage(key, origin) {
    if (key === undefined) return null;
    let kept = null;
    try { kept = sessionStorage.getItem(PAGE + key); } catch { /* storage refused */ }
    if (kept === null) return null;
    const at = kept.indexOf('#');
    return at < 0 ? appTarget(kept, undefined, origin) : appTarget(kept.slice(0, at), kept.slice(at), origin);
}

// A page the user has just chosen comes before the one that was kept.
export function firstPage({ path, hash, page_key: key }, origin) {
    return (path === undefined ? keptPage(key, origin) : null) ?? appFirstPath(path, origin, hash);
}
