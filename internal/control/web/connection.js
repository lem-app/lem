/**
 * BitBang connection frame -- in Lem, the resource frame's transport library
 *
 * Upstream this file was the whole connection frame of a device origin. In
 * Lem (ADR-0003) it is an ES module of the pieces both resource frames use,
 * imported by the entry modules, which are Lem's own:
 *
 *   app-frame.js  https://a<core>.<suffix>/__bb/start, an app's connection
 *                 frame: the PC, the label worker and the content frame
 *   term.js       https://r<core>.<suffix>/__bb/term, a terminal: the PC
 *                 and xterm, no worker, no storage
 *
 * and lem-frame.js, which runs the dashboard <-> frame protocol and the
 * peer connection for both. What is kept from upstream, edited where marked:
 *
 *   StreamCredit, SwspChannel   SWSP v4 framing and credit, verbatim
 *   ProxyRequests               the worker's HTTP requests as http streams;
 *                               the SYN is built from this frame's state
 *   SocketBridge                the app's WebSockets as websocket streams;
 *                               the magic /__bitbang/ path is gone
 *   ContentFrame                the app's documents, same origin; no title,
 *                               icon or location goes to the dashboard
 *   registerLabelWorker, waitForController (Lem: no deadline)
 *
 * Deleted with the protocol ADR-0002 replaces: the RSA proof and PIN, the
 * signaling socket (the dashboard holds it), routing by LAN target, the
 * frame's own reconnect loop and TURN renewal (reconnects are the
 * dashboard's decision, ADR-0003 §5), video streams, the benchmark, icons,
 * banners, the tab title, and the __bitbang / __bitbangConnection globals.
 * See docs/fork/UPSTREAM.md.
 */

// SWSP (Simple WebRTC Streaming Protocol) constants
export const FLAG_SYN = 0x0001;
export const FLAG_FIN = 0x0004;
export const FLAG_DAT = 0x0000;
export const FLAG_MORE = 0x0002;  // non-final fragment of a chunked WS message

// The SWSP version offered in `connect`. v4 is per-stream flow control
// (~/bitbang/swsp.md section 6): each stream may have 1 MiB in flight in
// each direction, and the receiver raises that with window_update as it
// consumes. A listener that speaks less negotiates down, and the session
// runs exactly as v3 did. The window and threshold are the Go side's
// (internal/protocol/swsp.go) and are protocol constants, not tuning.
export const SWSP_VERSION = 4;
const STREAM_WINDOW = 1 << 20;
const STREAM_WINDOW_UPDATE_AT = STREAM_WINDOW / 2;
export const SWSP_CHUNK_SIZE = 16384;  // max payload bytes per data-channel frame

// How often to tell the service worker it is busy while a proxied request is
// open (ProxyRequests.keepWorkerAlive). label-sw.js holds itself for KEEPALIVE_HOLD_MS (25s) per
// keepalive, so this has to come round well inside that.
const SW_KEEPALIVE_MS = 10000;

// How long the label worker gets to register and come up before this origin's
// registration is taken to be stuck. Chrome can keep a registration with no
// worker in it at all (an install cut off, by a deploy or a browser closing),
// and then register() resolves or hangs without fixing it and
// navigator.serviceWorker.ready never resolves: the frame sat on a blank page
// with nothing in the console. Seen Nov 24 on a real profile; incognito was
// fine. Generous, because a slow link fetching label-sw.js is not stuck.
const WORKER_READY_MS = 8000;

// promise, or a rejection with code 'timeout' after ms.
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

function registerLabelWorker() {
    // The label worker: this origin's, serving this one app. Its script is
    // the one thing in this origin page script cannot alter -- the browser
    // fetches it from the network, and only the control plane serves it
    // here, at exactly this path with no query (ADR-0003 §6.5).
    return navigator.serviceWorker.register('/__bitbang__/label-sw.js', {
        scope: '/',
        updateViaCache: 'none',
    });
}

// Drop whatever registration this origin has and start over, once. Only
// after WORKER_READY_MS without a worker: this origin is this one app's,
// so there is nothing else here to lose, and a registration that has had that
// long with no active worker is not going to get one.
async function reregisterLabelWorker() {
    console.warn('[Connection] label worker not up after', WORKER_READY_MS, 'ms; registering again');
    // Bounded as a whole: unregister() waits in the same queue as the
    // register() that hung, so in Chrome it hangs behind it (seen Nov 24).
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

// The label worker, registered and active. (Upstream's registerServiceWorker,
// without the stale-build banner: the dashboard compares builds on `ready`.)
export async function startLabelWorker() {
    if (!('serviceWorker' in navigator)) throw new Error('Service Worker not supported');
    let reg;
    try {
        reg = await withTimeout(registerLabelWorker(), WORKER_READY_MS);
    } catch (e) {
        if (e.code !== 'timeout') throw e;
        return reregisterLabelWorker();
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

// A page loaded with a hard reload (Ctrl+Shift+R) starts uncontrolled --
// Chrome bypasses the service worker for that navigation. Everything else
// works, but the content frame's fetch goes to the network instead of the
// worker, and the network answers every path with the start page.
//
// clients.claim() in label-sw.js's activate handler does claim us, but it can
// land after the frame has already navigated, so waiting for it is the fix.
// (Lem: upstream reloaded itself once if the claim never came; a reload here
// would lose the dashboard's init.)
//
// Lem: the wait has no deadline. On a first visit to an app's origin the start
// page loaded before any worker existed, so only a claim makes it controlled;
// this used to give up after 3 s, and the content frame was then never made:
// the dashboard said connected over a blank pane for good, even when the
// claim came a moment later (the field report of 2026-12-08: an iPhone on its
// first visit to a new frames domain). So `claim` (the caller's: it asks the
// worker to claim again) is called at once and every CLAIM_AGAIN_MS, and the
// controller is polled as well as listened for, since a controllerchange can
// be missed. Resolves once this page is controlled.
const CLAIM_AGAIN_MS = 2000;
const CONTROLLER_POLL_MS = 250;
export function waitForController(claim = () => {}) {
    const sw = navigator.serviceWorker;
    if (sw.controller) return Promise.resolve();
    return new Promise((resolve) => {
        let waited = 0;
        const done = () => {
            if (!sw.controller) return;
            clearInterval(timer);
            sw.removeEventListener('controllerchange', done);
            resolve();
        };
        const timer = setInterval(() => {
            waited += CONTROLLER_POLL_MS;
            if (waited % CLAIM_AGAIN_MS === 0) claim();
            done();
        }, CONTROLLER_POLL_MS);
        sw.addEventListener('controllerchange', done);
        claim();
    });
}

// Lem: what a SYN path may be (ADR-0003 §5): starts with '/', no CR, LF or
// whitespace, bounded.
export function isSynPath(p) {
    return typeof p === 'string' && p.length >= 1 && p.length <= 8192 && p[0] === '/' && !/[\s\x00-\x1f\x7f]/.test(p);
}

// Lem: an HTTP method token.
function isMethod(m) {
    return typeof m === 'string' && /^[A-Z]{1,16}$/.test(m);
}

// Lem: the request headers an http SYN carries. The worker has already
// replaced Cookie with the jar's (or removed it for an unattributed
// request); Origin is set by ProxyRequests from the worker's attribution.
// Hop-by-hop and forwarding headers are the engine's to strip (ADR-0004
// §4.2); these are refused here too, so nothing the page names reaches the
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

// Lem: ws-shim.js's vocabulary, checked. Returns a clean copy or null.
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

// --- Upstream pieces, kept ----------------------------------------------------

// One stream's SWSP v4 credit, both directions. Cumulative counts, as on the
// wire: a window_update names the total the peer may send, so a duplicate or
// late one is a no-op rather than extra credit. The Go connector's stream
// (internal/client/session.go) keeps the same numbers.
export class StreamCredit {
    constructor() {
        this.sendLimit = STREAM_WINDOW;  // the SYN opens both directions
        this.sent = 0;
        this.receiveLimit = STREAM_WINDOW;
        this.received = 0;
        this.consumed = 0;
        this.lastUpdate = 0;
        this.overrun = false;            // logged once, see arrived()
        this.closed = false;
        this.waiters = [];               // senders waiting for credit
    }

    // Resolves true once `bytes` may be sent, false if the stream ended first.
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

    // Bytes arrived. A peer sending past what it was granted is a protocol
    // violation, and the Go side resets the stream for it; here it is logged
    // and the data kept, since dropping it would corrupt the stream and every
    // peer that implements v4 stays inside the window anyway.
    arrived(bytes, streamId) {
        this.received += bytes;
        if (this.received > this.receiveLimit && !this.overrun) {
            this.overrun = true;
            console.warn(`[Connection] stream ${streamId}: peer sent past its window ` +
                `(${this.received} > ${this.receiveLimit})`);
        }
    }

    // Bytes consumed. Returns the new receive limit to announce, or 0 when
    // the last announcement still has half a window to run.
    consume(bytes) {
        this.consumed += bytes;
        if (this.consumed - this.lastUpdate < STREAM_WINDOW_UPDATE_AT) return 0;
        this.lastUpdate = this.consumed;
        this.receiveLimit = this.consumed + STREAM_WINDOW;
        return this.receiveLimit;
    }
}

// The SWSP side of the data channel: the frame format, stream ids, the
// version a session runs, and v4's per-stream credit (~/bitbang/swsp.md).
// Knows nothing of what a stream carries -- requests, sockets and the bench
// are BitBangConnection's -- and nothing of the page.
//
// One for the life of the frame. A soft reconnect detaches the channel it
// was on and attaches the new one; stream ids carry on across that, so a
// late frame from an old stream can never be taken for a new one.
//
// -- SWSP v4 flow control
//
// Before v4 nothing told the device to slow down for a browser: every frame
// was handed on the moment it arrived, so whatever the final reader could
// not keep up with piled up in this tab -- a whole file, for the download
// that prompted this. In a v4 session every stream has credit in each
// direction (StreamCredit), granted back as the bytes are consumed, so a
// slow reader slows the device instead.
//
// Gated on the session, not on the stream type: a listener that negotiated
// v4 enforces its receive window on every stream and resets one that
// overruns it, so every send after the SYN has to go through sendOnStream. A
// v2/v3 session -- Python, ESP32, Go before 0.5.0 -- skips all of this.
export class SwspChannel {
    constructor() {
        this.dc = null;
        this.version = 0;          // what this transport runs, from 'ready'
        this.credit = new Map();   // streamId -> StreamCredit, v4 sessions only
        this.nextStreamId = 1;     // 0 is control
    }

    // The frame header, little-endian: u32 stream id, u16 flags, u16 payload
    // length, then the payload. A payload is a string, an ArrayBuffer or a
    // Uint8Array.
    static createFrame(streamId, flags, payload) {
        let payloadBytes;
        if (typeof payload === 'string') {
            payloadBytes = new TextEncoder().encode(payload);
        } else if (payload instanceof ArrayBuffer) {
            payloadBytes = new Uint8Array(payload);
        } else {
            payloadBytes = payload;
        }

        const buffer = new ArrayBuffer(8 + payloadBytes.byteLength);
        const view = new DataView(buffer);
        view.setUint32(0, streamId, true);
        view.setUint16(4, flags, true);
        view.setUint16(6, payloadBytes.byteLength, true);
        new Uint8Array(buffer).set(payloadBytes, 8);
        return buffer;
    }

    static parseFrame(buffer) {
        const view = new DataView(buffer);
        const streamId = view.getUint32(0, true);
        const flags = view.getUint16(4, true);
        const length = view.getUint16(6, true);
        const payload = buffer.slice(8, 8 + length);
        return { streamId, flags, payload };
    }

    attach(dc) {
        this.dc = dc;
        dc.binaryType = 'arraybuffer';
    }

    // The transport is gone. Credit belongs to the channel it was granted
    // on: senders still waiting for some are released, and see their
    // stream as ended. The next transport negotiates its version afresh.
    detach() {
        this.close();
        this.dc = null;
        for (const [, credit] of this.credit) credit.close();
        this.credit.clear();
        this.version = 0;
    }

    // Close the channel, telling the device, and leave the rest to detach.
    close() {
        try { this.dc?.close(); } catch (e) { /* already gone */ }
    }

    get open() { return this.dc?.readyState === 'open'; }
    get state() { return this.dc ? this.dc.readyState : 'missing'; }
    get bufferedAmount() { return this.dc ? this.dc.bufferedAmount : 0; }
    get flowControl() { return this.version >= 4; }

    newStreamId() { return this.nextStreamId++; }

    // A frame as it is, outside the credit: a SYN, which opens a stream and
    // costs nothing. Throws, as RTCDataChannel.send does, if the channel is
    // not open.
    send(streamId, flags, payload) {
        this.dc.send(SwspChannel.createFrame(streamId, flags, payload));
    }

    // A message on stream 0. Every control message goes through here.
    // Returns whether it went: false when there is no open channel.
    sendControl(msg) {
        if (!this.open) return false;
        this.send(0, FLAG_SYN, JSON.stringify(msg));
        return true;
    }

    // Start a stream's credit. Called as its SYN goes out: the SYN is what
    // opens the initial window in both directions.
    openCredit(streamId) {
        if (this.flowControl) this.credit.set(streamId, new StreamCredit());
    }

    // Send a frame once the stream's credit allows it. Resolves false if the
    // stream or the channel ended first, so a caller knows to stop.
    async sendOnStream(streamId, flags, payload) {
        if (this.flowControl) {
            const credit = this.credit.get(streamId);
            if (!credit) return false;
            const bytes = (flags & FLAG_SYN) ? 0 : payload.byteLength;
            if (bytes > 0 && !(await credit.reserve(bytes))) return false;
        }
        if (!this.open) return false;
        this.send(streamId, flags, payload);
        return true;
    }

    // Send frames on a WebSocket-style stream, behind whatever it is already
    // sending. ws.send() returns at once, so in a v4 session one send can be
    // waiting for credit while the page sends the next; the chain, kept on
    // the stream's own record, keeps them in order, and a close behind the
    // data before it. What waits here is what a real WebSocket would count
    // in bufferedAmount.
    queueOnStream(stream, streamId, frames) {
        stream.sendChain = (stream.sendChain || Promise.resolve()).then(async () => {
            for (const [flags, payload] of frames) {
                if (!(await this.sendOnStream(streamId, flags, payload))) return;
            }
        });
        return stream.sendChain;
    }

    // A frame arrived. consumedNow says whether delivering it was consuming
    // it: true for a stream whose reader cannot be slowed (a WebSocket's
    // onmessage), false for an http response, whose bytes count only once
    // the worker reports the reader took them (onConsumed).
    onArrived(frame, consumedNow) {
        if (frame.flags & FLAG_SYN) return;
        const credit = this.credit.get(frame.streamId);
        if (!credit) return;
        credit.arrived(frame.payload.byteLength, frame.streamId);
        if (consumedNow) this.onConsumed(frame.streamId, frame.payload.byteLength);
    }

    onConsumed(streamId, bytes) {
        const credit = this.credit.get(streamId);
        if (!credit || credit.closed || bytes <= 0) return;
        const max = credit.consume(bytes);
        if (max) this.sendControl({ type: 'window_update', stream_id: streamId, max_bytes: max });
    }

    // The device's window_update: it may be sent up to `max` on the stream.
    raiseSendLimit(streamId, max) {
        if (this.flowControl && max > 0) this.credit.get(streamId)?.raiseSendLimit(max);
    }

    // Forget a stream's credit, releasing anything waiting on it.
    dropCredit(streamId) {
        const credit = this.credit.get(streamId);
        if (!credit) return;
        credit.close();
        this.credit.delete(streamId);
    }

    // End a stream in both directions, for when its reader has gone: a
    // cancelled download, a request that timed out. Without it the device
    // would keep sending a stream nobody reads until its credit ran out, and
    // hold it open after. v2/v3 have no way to say this.
    resetStream(streamId, code, message) {
        if (!this.flowControl) return;
        this.dropCredit(streamId);
        this.sendControl({ type: 'stream_reset', stream_id: streamId, code, message });
    }
}

// The HTTP requests the label worker hands this frame (proxy_request), each
// on a stream of its own: the request out, with its body if it has one, and
// the response back to the worker's port as it arrives.
//
// hooks (Lem):
//   resource()        this frame's own app ID, the only one a SYN names
//   upstreamOrigin()  'http://<literal upstream authority>' (ADR-0003 §6.2)
// The SYN is built here from this frame's state; nothing in it comes from
// the page but the method, path and filtered headers (ADR-0003 §5). There
// is no recovery hook: a frame never reconnects on its own (ADR-0003 §5).
export class ProxyRequests {
    constructor(swsp, hooks, debug) {
        this.swsp = swsp;
        this.hooks = hooks;
        this.debug = debug;
        this.pending = new Map();      // streamId -> request state
        this.keptAliveAt = 0;          // last keepalive sent (keepWorkerAlive)
        // Backstop for keepWorkerAlive, which otherwise runs on arriving
        // frames: an upload sends and receives nothing until it finishes, and
        // a stalled response receives nothing either.
        setInterval(() => this.keepWorkerAlive(), SW_KEEPALIVE_MS);
    }

    has(streamId) { return this.pending.has(streamId); }

    // Tell the label worker it is still busy, at most every SW_KEEPALIVE_MS
    // and only while a proxied request is open.
    //
    // The worker streams every proxied response, but its bytes come from here
    // over a MessagePort, and the browser does not count port traffic as the
    // worker doing anything. Firefox stopped one inside 45s of quiet, and the
    // response did not fail -- it ended short, as if complete. Chromium kept
    // it alive through 330s (measured 2026-10-18), but nothing promises that.
    // A posted message is an event, which is the one thing that counts.
    //
    // Called on every arriving frame rather than only from a timer, because a
    // download usually runs in a tab nobody is looking at, and a hidden tab's
    // timers can be held to one wake-up a minute; frames are not throttled.
    // The constructor's interval covers a request with no frames arriving.
    keepWorkerAlive() {
        if (this.pending.size === 0) return;
        const now = Date.now();
        if (now - this.keptAliveAt < SW_KEEPALIVE_MS) return;
        this.keptAliveAt = now;
        // The registration's worker rather than .controller, which Chrome can
        // drop from a page that is still very much alive (see proxyToDevice).
        navigator.serviceWorker.ready
            .then((reg) => reg.active?.postMessage({ type: 'keepalive' }))
            .catch(() => {});
    }

    start(data, responsePort) {
        const { method, url, headers, hasBody, contentLength, attributed } = data;
        if (this.debug) console.log(`[Connection] Received proxy request: ${method} ${new URL(url).pathname}, DC state: ${this.swsp.state}`);

        if (!this.swsp.open) {
            console.warn('[Connection] Data channel not open, rejecting request');
            responsePort.postMessage({ type: 'proxy_error', message: 'Data channel not open' });
            return;
        }

        // The path as the app sees it: this origin is the one app's, so
        // nothing is added or stripped. A path must start with '/' and carry
        // no CR, LF or whitespace (ADR-0003 §5); URL serialization already
        // percent-encodes those, and this is the check that says so.
        const parsed = new URL(url);
        const fullPath = parsed.pathname + parsed.search;
        if (parsed.origin !== location.origin || !isSynPath(fullPath) || !isMethod(method)) {
            responsePort.postMessage({ type: 'proxy_error', message: 'Refused request' });
            return;
        }

        const streamId = this.swsp.newStreamId();

        // Initial 30s timeout to catch "device not responding". Cleared once
        // response headers arrive (SYN). After that we rely on FIN / data
        // channel close to signal end -- inactivity is normal during streaming
        // when the consumer (e.g. video player) backpressures the channel,
        // which in a v4 session it really does.
        let timeout;
        const resetTimeout = () => {
            clearTimeout(timeout);
            timeout = setTimeout(() => {
                this.pending.delete(streamId);
                this.swsp.resetStream(streamId, 'timeout', 'no response within 30s');
                responsePort.postMessage({ type: 'proxy_error', message: 'Request timeout' });
            }, 30000);
            /* Kept on the entry too, which is the one other code clears: it
               held the first timer's id for good, so after a reset, clearing
               req.timeout cleared a timer that had already been replaced. */
            const req = this.pending.get(streamId);
            if (req) req.timeout = timeout;
        };
        resetTimeout();

        this.pending.set(streamId, {
            responsePort,
            timeout,
            resetTimeout,
            bytesReceived: 0,
            startTime: Date.now(),
            nextLogMB: 50,
            isUpload: hasBody
        });

        // The SYN (ADR-0004 §6.3): type and resource are this frame's own.
        // Origin is the page's real one (ADR-0003 §6.2 as amended): the worker
        // never sees the browser's Origin header, but an attributed request
        // came from a page of this origin, so an attributed unsafe method
        // carries location.origin, which the engine rewrites to the upstream's
        // own; it refuses an unsafe method whose Origin is anything else. A
        // GET carries none, as a browser's would; an unattributed request
        // (GET only, no cookies) carries none either, since its true origin
        // is unknown and nothing is synthesised.
        // Unsafe as the engine's rule counts it (ADR-0003 §6.2): any method but
        // GET, HEAD and OPTIONS, or any request with a method-override header.
        const synHeaders = filterRequestHeaders(headers);
        const unsafe = !['GET', 'HEAD', 'OPTIONS'].includes(method)
            || ['x-http-method-override', 'x-method-override', 'x-http-method'].some((h) => h in synHeaders);
        if (attributed && unsafe) synHeaders.origin = location.origin;
        const requestMeta = { type: 'http', resource: this.hooks.resource(), method, pathname: fullPath, headers: synHeaders };
        if (hasBody) requestMeta.contentLength = contentLength;

        // Besides the upload, the worker's end of this request's port says
        // how much of the response its reader has taken (proxy_consumed),
        // which is the credit a v4 session grants back, and that the reader
        // has gone (proxy_cancel).
        let onUpload = null;  // set below for a request with a body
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

        if (!hasBody) {
            // No body: SYN and FIN together.
            this.swsp.send(streamId, FLAG_SYN | FLAG_FIN, JSON.stringify(requestMeta));
            return;
        }

        // A body: the SYN with the metadata, then the body's chunks as the
        // worker hands them over.
        try {
            this.swsp.send(streamId, FLAG_SYN, JSON.stringify(requestMeta));
        } catch (e) {
            this.swsp.dropCredit(streamId);
            responsePort.postMessage({ type: 'proxy_error', message: 'Failed to start upload' });
            return;
        }

        let bytesSent = 0;
        let lastProgress = 0;
        let processingChain = Promise.resolve();
        let failed = false;

        // Once: the chunks queued behind the one that failed would each
        // say so again.
        const failUpload = (msg) => {
            if (failed) return;
            failed = true;
            this.pending.delete(streamId);
            responsePort.postMessage({ type: 'proxy_error', message: msg });
        };

        const isOpen = () => this.swsp.open;

        onUpload = (msg) => {
            processingChain = processingChain.then(async () => {
                if (failed) return;
                if (!isOpen()) return failUpload('Connection lost');

                if (msg.type === 'upload_chunk') {
                    const data = msg.data;

                    for (let i = 0; i < data.byteLength; i += SWSP_CHUNK_SIZE) {
                        // Backpressure: wait while buffer is full
                        while (isOpen() && this.swsp.bufferedAmount > 1024 * 1024) {
                            await new Promise(r => setTimeout(r, 10));
                        }
                        if (!isOpen()) return failUpload('Connection lost');

                        // And in a v4 session for the device's credit,
                        // which is what a slow target looks like from
                        // here. False means the stream ended meanwhile:
                        // the device reset it, or the channel went.
                        const chunk = data.subarray(i, Math.min(i + SWSP_CHUNK_SIZE, data.byteLength));
                        if (!(await this.swsp.sendOnStream(streamId, FLAG_DAT, chunk))) {
                            return failUpload(isOpen() ? 'Upload stopped by device' : 'Connection lost');
                        }
                    }

                    bytesSent += data.byteLength;
                    // Let the worker hand over more. Without this it read
                    // the whole body as fast as it could and every chunk
                    // queued here, so an upload over a slow link sat in
                    // the tab's memory -- for every listener, v4 or not.
                    responsePort.postMessage({ type: 'upload_credit', max: bytesSent + UPLOAD_CREDIT });

                    const now = Date.now();
                    if (now - lastProgress > 100) {
                        lastProgress = now;
                        resetTimeout();
                    }

                } else if (msg.type === 'upload_end') {
                    if (!isOpen()) return failUpload('Connection lost');
                    await this.swsp.sendOnStream(streamId, FLAG_FIN, new Uint8Array(0));
                }
            });
        };
    }

    // A frame on one of the requests' streams: the response's headers (SYN),
    // its body, its end (FIN). Handed to the worker as it comes.
    onFrame(frame) {
        const req = this.pending.get(frame.streamId);
        if (!req) return;
        this.keepWorkerAlive();
        // Not consumed yet: the worker reports that as its reader takes
        // the bytes (proxy_consumed).
        this.swsp.onArrived(frame, false);

        // Cancelled in a v2/v3 session, which cannot stop the device: the
        // rest goes nowhere.
        if (req.cancelled) {
            if (frame.flags & FLAG_FIN) this.pending.delete(frame.streamId);
            return;
        }

        if (frame.flags & FLAG_SYN) {
            // Metadata frame - send headers to SW, it will create the stream
            const text = new TextDecoder().decode(frame.payload);
            const metadata = JSON.parse(text);
            const status = metadata.status || 200;
            if (this.debug) console.log(`[Connection] Response for stream ${frame.streamId}: ${status}`);

            // Clear timeout once response starts. After this, inactivity
            // between chunks is normal (consumer backpressure for streams)
            // and shouldn't kill the request.
            clearTimeout(req.timeout);

            // upstream: the worker turns a Location naming the upstream's
            // literal address into a path, and any other origin into the
            // "open in a new tab" page (ADR-0003 §6.4).
            req.responsePort.postMessage({
                type: 'proxy_headers',
                status: status,
                headers: metadata.headers || {},
                upstream: this.hooks.upstreamOrigin(),
            });
        }

        if (frame.flags & FLAG_FIN) {
            // End of stream
            if (frame.payload.byteLength > 0 && !(frame.flags & FLAG_SYN)) {
                req.bytesReceived += frame.payload.byteLength;
                const data = new Uint8Array(frame.payload);
                req.responsePort.postMessage({ type: 'proxy_chunk', data }, [data.buffer]);
            }

            // Log completion for large transfers
            if (req.bytesReceived > 1024 * 1024) {
                const elapsed = (Date.now() - req.startTime) / 1000;
                const sizeMB = req.bytesReceived / (1024 * 1024);
                const speed = elapsed > 0 ? (sizeMB / elapsed).toFixed(1) : '0';
                console.log(`Download complete: ${sizeMB.toFixed(0)} MB in ${elapsed.toFixed(1)}s (${speed} MB/s)`);
            }

            req.responsePort.postMessage({ type: 'proxy_end' });
            this.pending.delete(frame.streamId);
            this.swsp.dropCredit(frame.streamId);
        } else if (!(frame.flags & FLAG_SYN) && frame.payload.byteLength > 0) {
            // Data chunk - use transferable to avoid copy
            req.bytesReceived += frame.payload.byteLength;
            const data = new Uint8Array(frame.payload);
            req.responsePort.postMessage({ type: 'proxy_chunk', data }, [data.buffer]);

            // Log progress at each 50MB milestone
            const currentMB = req.bytesReceived / (1024 * 1024);
            if (currentMB >= req.nextLogMB) {
                const elapsed = (Date.now() - req.startTime) / 1000;
                const speed = elapsed > 0 ? (currentMB / elapsed).toFixed(1) : '0';
                console.log(`Download: ${currentMB.toFixed(0)} MB (${speed} MB/s)`);
                req.nextLogMB += 50;
            }
        }
    }

    // The response's reader went away: a download cancelled in the browser,
    // a media element that has what it needs. A v4 session tells the device,
    // which stops reading its target; v2/v3 cannot, so the rest of the
    // response is dropped as it arrives instead of being handed to nobody.
    cancel(streamId) {
        const req = this.pending.get(streamId);
        if (!req) return;
        clearTimeout(req.timeout);
        if (this.swsp.flowControl) {
            this.pending.delete(streamId);
            this.swsp.resetStream(streamId, 'cancelled', 'the reader went away');
        } else {
            req.cancelled = true;
        }
    }

    // The device reset one request's stream.
    onReset(streamId, why) {
        const req = this.pending.get(streamId);
        if (!req) return;
        clearTimeout(req.timeout);
        this.pending.delete(streamId);
        req.responsePort.postMessage({ type: 'proxy_error', message: why });
    }

    // The channel every request was on has gone. One sent on it can never be
    // answered, and used to wait out its own 30 s timeout instead. A
    // settings poll sent as Wi-Fi's Apply took the device off the network
    // held the panel's polling that long, since the panel waits for its
    // outstanding poll before sending another: the page had reconnected, and
    // still showed the device busy for 14 s more (2026-10-10). Ended here,
    // the caller hears at once and its next request goes out on the new
    // channel.
    failAll(message) {
        for (const [, req] of this.pending) {
            clearTimeout(req.timeout);
            try { req.responsePort.postMessage({ type: 'proxy_error', message }); } catch (e) {}
        }
        this.pending.clear();
    }
}

// The device page's WebSockets, each a stream on the data channel. ws-shim.js
// in the page posts ws_open, ws_send and ws_close (its vocabulary is listed at
// the top of that file); this sends them on, and answers with ws_assign,
// ws_opened, ws_message and ws_closed.
//
// One kind of stream, websocket: the app's own WebSocket. Each message
// carries a type byte (0 text, 1 binary) and is split at SWSP_CHUNK_SIZE,
// with FLAG_MORE on every piece but the last; the FIN carries the close code
// and reason. (Lem: upstream's magic /__bitbang/<type> path, which let page
// script open a stream of any type, is deleted, ADR-0003 §5.)
//
// hooks (Lem): resource() and upstreamOrigin() as ProxyRequests', and
// cookies(path), the worker jar's Cookie header for a path. The SYN's
// cookie and origin come from those, never from the page; only the path
// and the requested subprotocols are the page's (ADR-0003 App. B).
export class SocketBridge {
    constructor(swsp, hooks, debug) {
        this.swsp = swsp;
        this.hooks = hooks;
        this.debug = debug;
        // streamId -> { page, kind, sendChain (SwspChannel.queueOnStream),
        // rx (a websocket message's pieces so far) }
        this.streams = new Map();
    }

    has(streamId) { return this.streams.has(streamId); }

    // To the page, which is this origin's: a frame that has navigated
    // somewhere else doesn't get a socket's traffic.
    static post(page, msg) { page.postMessage(msg, location.origin); }

    // A message from ws-shim.js in the content frame (`page`, its window).
    // The caller has already checked event.source and event.origin; the
    // shape is checked here (shimMessage).
    onPageMessage(raw, page) {
        const msg = shimMessage(raw);
        if (msg === null) return;
        if (msg.type === 'ws_open') this.open(msg, page);
        else if (!this.swsp.open) return;
        else if (msg.type === 'ws_send') this.send(msg);
        else if (msg.type === 'ws_close') this.close(msg);
    }

    async open(msg, page) {
        // The jar's cookies for the path first: the worker answers on a
        // port, and the stream id must not be taken before the SYN can go.
        const cookies = await this.hooks.cookies(msg.pathname.split('?')[0]);
        const streamId = this.swsp.newStreamId();
        // The shim matches a socket still waiting by openId, and everything
        // after by streamId, so the id goes back first, whatever follows.
        const assign = () => SocketBridge.post(page, { type: 'ws_assign', openId: msg.openId, streamId });
        const refuse = (code, reason) => {
            assign();
            SocketBridge.post(page, { type: 'ws_closed', streamId, code, reason });
        };

        // No transport, so an open fails rather than being dropped. Dropped,
        // the socket waited in CONNECTING for an answer that never came, and
        // a page retrying across a reconnect -- the console panel -- retried
        // once and then hung.
        if (!this.swsp.open) return refuse(1006, '');

        if (this.debug) console.log(`[Connection] ws_open ${msg.pathname}, streamId=${streamId}`);
        // ADR-0004 §6.3 as amended: cookie from the jar, origin the page's
        // real one (this origin: only this frame's content can reach this
        // listener), which the engine rewrites to the upstream's, and the
        // page's subprotocols.
        const headers = { origin: location.origin };
        if (cookies) headers.cookie = cookies;
        if (msg.protocols.length > 0) headers['sec-websocket-protocol'] = msg.protocols.join(', ');
        const syn = { type: 'websocket', resource: this.hooks.resource(), pathname: msg.pathname, headers };
        this.streams.set(streamId, { page, kind: 'websocket', protocols: msg.protocols });
        assign();
        this.swsp.openCredit(streamId);
        this.swsp.send(streamId, FLAG_SYN, JSON.stringify(syn));
    }

    send(msg) {
        const s = this.streams.get(msg.streamId);
        if (!s) return;
        const bytes = msg.isText ? new TextEncoder().encode(msg.data) : new Uint8Array(msg.data);

        // [1 byte type: 0 text, 1 binary][message], in pieces of at most
        // SWSP_CHUNK_SIZE (the data-channel message limit). Every piece but
        // the last carries FLAG_MORE, so the device reassembles one message;
        // the type byte rides in the first.
        const payload = new Uint8Array(1 + bytes.length);
        payload[0] = msg.isText ? 0 : 1;
        payload.set(bytes, 1);
        const frames = [];
        for (let off = 0; off < payload.length; off += SWSP_CHUNK_SIZE) {
            const end = off + SWSP_CHUNK_SIZE;
            const flags = end >= payload.length ? FLAG_DAT : (FLAG_DAT | FLAG_MORE);
            frames.push([flags, payload.subarray(off, Math.min(end, payload.length))]);
        }
        this.swsp.queueOnStream(s, msg.streamId, frames);
    }

    close(msg) {
        const s = this.streams.get(msg.streamId);
        if (!s) return;
        this.streams.delete(msg.streamId);
        // Behind whatever the page sent before closing, then the stream's
        // credit is done with.
        const streamId = msg.streamId;
        this.swsp.queueOnStream(s, streamId, [[FLAG_FIN, new Uint8Array(0)]])
            .then(() => this.swsp.dropCredit(streamId));
        // The stream is forgotten, so whatever the device answers is
        // dropped. The app's close event comes from here, carrying the code
        // it asked to close with; without it the socket sat in CLOSING and
        // onclose never ran.
        SocketBridge.post(s.page, {
            type: 'ws_closed', streamId,
            code: msg.code || 1000, reason: msg.reason || '',
        });
    }

    // A frame on one of the sockets' streams. A WebSocket's reader cannot be
    // slowed, so handing a frame on is consuming it; a piece counts as it
    // joins reassembly, or a message larger than the window could never
    // complete.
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
            // The host accepted the open. Its payload, if any, is
            // {protocol}: the subprotocol the upstream selected, which must
            // be one the page asked for (ADR-0004 §6.3 as amended).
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
            // Device closed the WebSocket. Parse the JSON close-info payload
            // (added in adapter.py) for the actual close code + reason from
            // the upstream WS. Fall back to 1006 if missing or malformed --
            // we always want SockJS-style clients to retry (code 1000 would
            // be treated as terminal).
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
        // A piece of a message; FLAG_MORE on all but the last. Buffered
        // until the last, then delivered whole, keeping the WS message
        // boundary.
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

    // The device reset one socket's stream.
    onReset(streamId, why) {
        const s = this.streams.get(streamId);
        if (!s) return;
        this.streams.delete(streamId);
        SocketBridge.post(s.page, { type: 'ws_closed', streamId, code: 1011, reason: why });
    }

    // Every socket was on a data channel that has gone, and none of them will
    // be carried over: a new peer connection is a new set of streams on the
    // device too. Closed here, as a device FIN would, so each socket's close
    // handler runs and the page can open it again. Left alone, a socket
    // stayed OPEN with nothing ever arriving on it -- the console panel sat at
    // "connected" and silent after a soft reconnect, and only a reload
    // brought it back (2026-10-01).
    closeAll() {
        for (const [streamId, s] of this.streams) {
            SocketBridge.post(s.page, { type: 'ws_closed', streamId, code: 1006, reason: '' });
        }
        this.streams.clear();
    }
}

// The app's documents: an iframe of this origin inside the connection frame,
// served by the label worker over the data channel.
//
// Lem: nothing about the frame goes to the dashboard -- no title, icon or
// location (ADR-0003 §5, "What D displays") -- so upstream's IconWatcher,
// retitle, report and navigateTo are gone, and with them every message a
// content page could use to steer the top page.
export class ContentFrame {
    constructor() {
        this.el = null;
    }

    // Whether a message came from the page in the frame. Together with an
    // origin check (app-frame.js), this is the defect-5 fix: upstream's
    // listener checked the source only.
    isFrom(source) { return !!this.el && source === this.el.contentWindow; }

    create(path = '/') {
        if (this.el) return;
        const iframe = this.el = document.createElement('iframe');
        iframe.id = 'app-frame';
        // ADR-0003 §4: the connection frame's own sandbox, which a nested
        // frame inherits anyway; no top navigation. Popups escape the
        // sandbox so an app's external link opens as an ordinary page.
        iframe.sandbox = 'allow-scripts allow-same-origin allow-forms allow-popups ' +
            'allow-popups-to-escape-sandbox allow-downloads allow-modals';
        // Only what the dashboard granted this frame: camera, microphone and
        // clipboard-read are dropped from upstream (ADR-0003 §4).
        iframe.allow = 'clipboard-write; fullscreen';
        iframe.className = 'app';
        iframe.src = path;
        document.body.appendChild(iframe);
    }
}
