// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

/**
 * The resource frame's half of the dashboard <-> frame protocol (the
 * wire contract's frame channel) and of the connection,
 * shared by the app connection frame (app-frame.js) and the terminal frame
 * (term.js).
 *
 *   D -> F  init     once; recompute the host from the IDs, else inert for good
 *           prepare  new certificate, report its fingerprint
 *           offer    the host's offer, already checked by D (HP, fp_H); a
 *                    terminal's may say mode:"view": the
 *                    connection's permit only views, and the session says so
 *                    (session.mode). An app frame given a mode connects not.
 *           ice      remote candidates, single m-line, <= 100 per cid (and
 *                    per restart round)
 *           restart  an ICE restart of the open connection: the
 *                    host's new offer, checked by D (HP, fp_H unchanged),
 *                    and the fresh ICE servers. Taken only for this cid,
 *                    with the session open and no restart to answer, and
 *                    only when its fp_H is the first offer's (checked here
 *                    again); anything else ends the connection. The same
 *                    certificate, the same ICE transport policy.
 *           close    end the connection
 *           copy     a terminal: the machine's program-copy decision (term.js)
 *           ping     D asks whether this document still runs
 *           timings_ask  a terminal: D asks for its speed figures (term.js),
 *                    reset drops them first
 *           files    a terminal: the user chose Files in its pane's menu
 *                    (term.js); carries nothing
 *           agent_ask  a terminal: the user chose Agent view there (agent-ask.js);
 *                    carries nothing
 *           agent_start  a terminal just made for a new session: start its agent
 *                    in it, and hold its first message (agent-start.js)
 *           open_answer  a terminal: what became of an open_ask (open-stream.js)
 *           open_return  a terminal: the address the sign-in of an open_ask ended on
 *           screen   a terminal: this browser may keep its last screen, the key to seal
 *                    it with, and the one kept before (saved-screen.js)
 *           screen_off  a terminal: no longer; the one kept before goes from sight
 *           go       an app: its content frame goes to a page the user
 *                    chose in D's question about a pressed link
 *   F -> D  ready    on load, with the build stamp
 *           fp       answer to prepare
 *           answer   the answer made with that certificate
 *           ice      local candidates, <= 100 per cid
 *           state    display only: open (with the path) | disconnected (the
 *                    open connection's ICE went disconnected: a hint D
 *                    never restarts on) | closed | failed; open again, with
 *                    the path, once ICE is back
 *           copy_ask a terminal: ask the user (no text; it grants nothing)
 *           open_ask a terminal: a program on the machine wants a web page
 *                    opened (open-stream.js); D asks the user, and opens it
 *                    only on their press. open_gone: it no longer does.
 *                    open_returned: what became of an open_return
 *           agent_setup  a terminal: whether there is a plugin to ask about
 *                    (agent-ask.js), for the pane's menu
 *           agent_started  a terminal: what became of agent_start (agent-start.js)
 *           copy_supported  a terminal: its engine carries program copies
 *                    (the SYN reply said so); D shows the machine's setting
 *           kept       a terminal (term.js): its screen is the last connection's,
 *                    until the next one's is drawn; display only
 *           view_size  a view (term.js): the size it draws at, display only
 *           stream_end a view: its stream was refused or ended, display only
 *           focus_out  a terminal (term.js): the user pressed the pane-mode
 *                    chord there; it carries nothing
 *           title, status, bell  a terminal (term.js, Status): its
 *                    program's title (cleaned text), OSC 7501 state (an
 *                    enum) and bell, for its tab; display only
 *           link     a terminal (term.js): the user pressed a link to the
 *                    machine itself; its port, path and fragment only, which D
 *                    opens as an app of that machine, asking first
 *           screen_keep  a terminal: its screen, sealed with that key, to keep;
 *                    or that none is to be kept
 *           timings  a terminal: answer to timings_ask, durations only
 *           pong     answer to ping, one each; it says only that this
 *                    document's event loop turns, and app script can send
 *                    or withhold it
 *           at       an app (app-frame.js), to a tab's shell only: where
 *                    its content frame is, path and fragment; app script
 *                    can forge it, and it names only a page of this app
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
 * Parents. D is the parent, as ever. Where the control plane
 * serves resources in their own tab (config.ownTab "on"), the frame also
 * admits its tab shell, https://t<own core>.<suffix>[:port]: its own host
 * with the prefix swapped to t (lem-label.js tabOrigin), never a value from a
 * message, and still only window.parent, only as the top window. Before init
 * the frame says ready to each admitted origin, each with that exact
 * targetOrigin, so a parent window of any other origin receives nothing.
 * The accepted init fixes the parent's origin: every later message is taken
 * only from it, and every post goes only to it. An app init's path and hash
 * (the content frame's first document) come from whichever parent init came
 * from, each sending them only after the user chose that page in its own
 * chrome; the app frame holds them to the first path's rule again. go moves an
 * open app's content frame the same way, after init, from that parent alone.
 * at goes to a tab's shell alone (app-frame.js).
 *
 * Stream 0, after the data channel opens (Lem's handshake, which the host
 * engine must speak):
 *   host -> browser  {type:"session.hello", cid}   the first frame, or close
 *   browser -> host  {type:"connect", version:4}
 *   host -> browser  {type:"ready", negotiated_version}
 * then SWSP v4 window_update / stream_reset. After a restart's answer,
 * once per round:
 *   host -> browser  {type:"session.ping", n}
 *   browser -> host  {type:"session.pong", n}   n as received
 */

import { acceptFrameEvent, iceCandidateInit, WireError } from './lem-wire.js';
import { bytesEqual, parseSdpFingerprint, x5tS256, ProtocolError } from './lem-protocol.js';
import { frameParents, originHost } from './lem-label.js';
import { FLAG_SYN, SWSP_VERSION, SwspChannel } from './connection.js';

export const MAX_ICE_PER_CID = 100;

/**
 * How long a relay-only connection waits for a relay candidate over UDP
 * before it gathers over TCP and TLS instead; the engine
 * waits as long (wire.RelayFallbackAfter).
 */
export const RELAY_FALLBACK_MS = 2000;

/**
 * How long at most a PeerConnection given up on stays open for its
 * gathering to end: no browser's close() gives back an allocation whose
 * answer is still on its way, and it would hold the user's relay quota
 * until coturn's lifetime ends (up to 600 s). As the engine's retireGrace.
 */
export const RETIRE_GRACE_MS = 10000;

/**
 * An ICE server URL's tier: 0 for stun: and stuns:, 1 for
 * turn: over UDP (transport=udp, or none, which is UDP), 2 for turn: over
 * TCP and for turns:. As wire.RelayURLTier.
 */
export function relayUrlTier(url) {
    const u = String(url).toLowerCase();
    const i = u.indexOf(':');
    const scheme = i < 0 ? u : u.slice(0, i);
    if (scheme === 'stun' || scheme === 'stuns') return 0;
    if (scheme !== 'turn') return 2;
    const q = u.indexOf('?');
    if (q >= 0) {
        for (const kv of u.slice(q + 1).split('&')) {
            const [k, v] = kv.split('=');
            if (k === 'transport' && v !== 'udp') return 2;
        }
    }
    return 1;
}

/**
 * A relay-only connection's ICE servers in the order it gathers on them:
 * [first, fallback], the turn: URLs over UDP first and the
 * TCP and TLS ones only if UDP gave no relay candidate within
 * RELAY_FALLBACK_MS. coturn's user-quota counts every allocation, and a
 * browser allocates once per TURN URL (Chromium twice for turns:), so all at
 * once cost a relay-only tab three; in tiers it costs one, and a network
 * that blocks UDP still reaches the relay over TLS. STUN entries go into
 * both. null when either tier has no TURN URL: then all at once. As
 * wire.RelayTiers.
 */
export function relayTiers(servers) {
    const first = [];
    const fallback = [];
    let udpN = 0;
    let otherN = 0;
    for (const s of servers) {
        const by = [[], [], []];
        for (const u of s.urls) by[relayUrlTier(u)].push(u);
        const as = (urls) => ({ ...s, urls });
        if (by[0].length) { first.push(as(by[0])); fallback.push(as(by[0])); }
        if (by[1].length) first.push(as(by[1]));
        if (by[2].length) fallback.push(as(by[2]));
        udpN += by[1].length;
        otherN += by[2].length;
    }
    return udpN > 0 && otherN > 0 ? [first, fallback] : null;
}

/**
 * The ICE servers one gather uses, for the start and for an
 * ICE restart alike: every one unless relay, or unless the servers have both
 * tiers; then tier 1 (UDP) or tier 2 (TCP and TLS). Returns
 * { servers, tier }, tier 0 when there are no tiers.
 */
export function iceServersFor(servers, relay, tier) {
    const tiers = relay ? relayTiers(servers) : null;
    if (tiers === null) return { servers, tier: 0 };
    return tier === 2 ? { servers: tiers[1], tier: 2 } : { servers: tiers[0], tier: 1 };
}

/**
 * Whether a STUN server among servers answers over UDP within ms. An auto
 * connection then asks for the relay over UDP alone, which takes one
 * allocation where all its URLs take Chromium three. Asked first, since a
 * PeerConnection keeps what it has gathered; a question allocates nothing.
 */
export function udpAnswers(PC, servers, ms = RELAY_FALLBACK_MS) {
    const urls = servers.flatMap((s) => s.urls).filter((u) => relayUrlTier(u) === 0);
    if (urls.length === 0) return Promise.resolve(false);
    const pc = new PC({ iceServers: [{ urls }] });
    return new Promise((resolve) => {
        const timer = setTimeout(() => done(false), ms);
        const done = (answers) => {
            clearTimeout(timer);
            pc.onicecandidate = null;
            pc.close();
            resolve(answers);
        };
        pc.onicecandidate = (e) => {
            if (!e.candidate) done(false);
            else if (/ typ srflx( |$)/.test(e.candidate.candidate)) done(true);
        };
        pc.createDataChannel('');
        pc.createOffer().then((o) => pc.setLocalDescription(o)).catch(() => done(false));
    });
}

/** A (schema-checked) offer's stream mode: 'view' only when it says so. */
export function offerMode(msg) {
    return msg !== null && typeof msg === 'object' && msg.mode === 'view' ? 'view' : 'control';
}
const HELLO_TIMEOUT_MS = 30000;
const PATH_AGAIN_MS = 1000;

/** A restart's session.ping n: 16 bytes, base64url without padding. */
const PING_N = /^[A-Za-z0-9_-]{22}$/;

export const D_TO_F = new Set(['init', 'prepare', 'offer', 'restart', 'ice', 'close', 'copy', 'focus', 'ping', 'timings_ask', 'files', 'agent_ask', 'agent_start', 'agent_layout', 'agent_panes', 'agent_session', 'overhang', 'sessions_ask', 'open_answer', 'open_return', 'agent_push', 'agent_unpush', 'screen', 'screen_off', 'wheel', 'touch', 'look', 'go']);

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
 *   onStreamReset(id, why, code)  the host reset a stream
 *   onSessionEnd()          the session's channel is gone
 *   onCopy(msg)             a terminal: D's program-copy decision
 *   onFocus()               D gives this frame the keys
 *   onPrepare()             D decided to connect
 *   onOffer()               the host's offer came, for the certificate reported
 *   onWheel(msg)            a terminal: the wheel was turned over its cover
 *   onTouch(msg)            a terminal: a finger on its cover
 *   onLook(look)            a terminal: this browser's appearance changed
 *   onOverhang(px)          a terminal: how far the frame reaches below its pane
 *   onTimings(reset)        a terminal: D asks for its speed figures; returns
 *                           the timings message's members, or null
 *   onFiles()               a terminal: D asks it to open its Files panel
 *   onAgentAsk()            a terminal: D asks it to open its question about the
 *                           Claude Code plugin
 *   onAgentPanes(panes)     a terminal: 'focused' or 'every', whose conversation it shows
 *   onAgentSession(key)     a terminal: the user opened this session
 *   onOpenAnswer(id, state) a terminal: what became of an open_ask
 *   onOpenReturn(id, url)   a terminal: the address its sign-in ended on
 *   onSessionsAsk(on, panes) a terminal, or a machine's own connection: whether D wants the
 *                           machine's live agent sessions told, and of which panes
 *   onAgentPush(sub)        a terminal: this browser's push subscription, for the machine
 *   onAgentUnpush(endpoint) a terminal: that subscription is over
 *   onScreen(msg)           a terminal: this browser may keep its last screen
 *   onScreenOff()           a terminal: it may no longer
 *   onGo(path, hash)        an app: the content frame goes to this page of the app, which D sends
 *                           only after the user's click on its question about a pressed link
 */
export class ResourceFrame {
    constructor({ kind, win, rtc, config, hooks = {}, relayFallbackMs = RELAY_FALLBACK_MS, retireGraceMs = RETIRE_GRACE_MS }) {
        this.kind = kind;
        this.relayFallbackMs = relayFallbackMs;
        this.retireGraceMs = retireGraceMs;
        this.win = win;
        this.rtc = rtc;
        this.config = config;
        this.hooks = hooks;
        this.state = 'new';        // new | waiting | ready | inert
        this.broken = false;       // fail(): no connection is made or kept
        this.init = null;          // the accepted init
        this.parents = [];         // the admitted parent origins (start)
        this.parentOrigin = null;  // the accepted init's origin: the only one after it
        this.cert = null;          // this connection's RTCCertificate
        this.first = null;         // the first connection's, from start() until its prepare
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
        this.remoteSeen = [];      // remote candidates taken, for a fallback's new PC
        this.relayWait = null;     // a relay-only tier's wait for its first relay candidate
        this.tier = 0;             // the tier gathered on: 0 all, 1 UDP, 2 TCP and TLS (iceServersFor)
        this.retired = new Map();  // PeerConnections given up on, each with its close (retire)
        this.answered = false;
        this.swsp = new SwspChannel();
        this.swsp.onSendFailed = (dc) => this.onSendFailed(dc);
        this.session = null;
        this.helloTimer = null;
        this.preparing = 0;        // generation counter for prepare
    }

    /** Starts listening, and says ready, if this frame may act at all. To be called before the
     *  document has loaded: the dashboard gives up a frame that is not ready a second after it. */
    start() {
        const w = this.win;
        // A frame does nothing at top level, nor below anything but the
        // top-level page itself: the dashboard tab, or its own tab shell.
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
        // of it only when ICE consent lapses, 20-30 s later.
        // Not on a bfcache hide (persisted): the page may come back, as
        // BitBang's connection.js reasons too.
        w.addEventListener('pagehide', (event) => {
            if (event && event.persisted) return;
            this.teardown('closed');
            for (const close of this.retired.values()) close();
        });
        // The browser makes it on another thread, while this one goes on with the page.
        this.first = this.makeCertificate();
        this.first.catch(() => {});     // its prepare says so
        // To each admitted parent origin, each exactly.
        for (const o of this.parents) w.parent.postMessage({ v: 1, t: 'ready', build: this.config.build }, o);
        return true;
    }

    /** Whether the accepted init came from the tab shell. */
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
        if (t === 'prepare') {
            this.hooks.onPrepare?.();
            void this.onPrepare().catch((e) => console.error('[lem-frame] prepare failed:', e));
        } else if (t === 'offer') void this.onOffer(msg);
        else if (t === 'restart') void this.onRestart(msg);
        else if (t === 'ice') this.onRemoteIce(msg);
        else if (t === 'close') this.onClose(msg);
        else if (t === 'copy' && this.kind === 'terminal') this.hooks.onCopy?.(msg);
        else if (t === 'focus') this.hooks.onFocus?.();
        else if (t === 'ping') this.post({ v: 1, t: 'pong' });
        else if (t === 'wheel' && this.kind === 'terminal') this.hooks.onWheel?.(msg);
        else if (t === 'touch' && this.kind === 'terminal') this.hooks.onTouch?.(msg);
        else if (t === 'look' && this.kind === 'terminal') this.hooks.onLook?.(msg.look);
        else if (t === 'overhang' && this.kind === 'terminal') this.hooks.onOverhang?.(msg.px);
        else if (t === 'files' && this.kind === 'terminal') this.hooks.onFiles?.();
        else if (t === 'agent_ask' && this.kind === 'terminal') this.hooks.onAgentAsk?.();
        else if (t === 'agent_start' && this.kind === 'terminal' && !this.viaTab) this.hooks.onAgentStart?.(msg.agent ?? 'claude-code', msg.do, msg.text ?? '', msg.again === true);
        else if (t === 'agent_layout' && this.kind === 'terminal') this.hooks.onAgentLayout?.(msg.layout);
        // Never an app's: its realm is app script's, which is told nothing of the machine's agents.
        // Nor through a tab's shell, which shows one resource and is told of no other terminal.
        else if (t === 'sessions_ask' && this.kind === 'terminal' && !this.viaTab) this.hooks.onSessionsAsk?.(msg.on === true, msg.panes ?? 'focused');
        else if (t === 'agent_panes' && this.kind === 'terminal' && !this.viaTab) this.hooks.onAgentPanes?.(msg.panes);
        else if (t === 'agent_session' && this.kind === 'terminal' && !this.viaTab) this.hooks.onAgentSession?.(msg.session);
        else if (t === 'open_answer' && this.kind === 'terminal' && !this.viaTab) this.hooks.onOpenAnswer?.(msg.id, msg.state);
        else if (t === 'open_return' && this.kind === 'terminal' && !this.viaTab) this.hooks.onOpenReturn?.(msg.id, msg.url);
        // A terminal's alone: an app's realm is app script's, which is never handed the browser's
        // subscription.
        else if (t === 'agent_push' && this.kind === 'terminal') this.hooks.onAgentPush?.({ endpoint: msg.endpoint, p256dh: msg.p256dh, auth: msg.auth, key: msg.key });
        else if (t === 'agent_unpush' && this.kind === 'terminal') this.hooks.onAgentUnpush?.(msg.endpoint);
        // Nor through a tab's shell: what is kept is the dashboard's, for its panes.
        else if (t === 'screen' && this.kind === 'terminal' && !this.viaTab) this.hooks.onScreen?.(msg);
        else if (t === 'screen_off' && this.kind === 'terminal' && !this.viaTab) this.hooks.onScreenOff?.();
        // An app's: after init, from its origin alone (above), so never the content frame's own
        // script, whose window is not the parent. The hook holds the page to the first path's rule.
        else if (t === 'go' && this.kind === 'app') this.hooks.onGo?.(msg.path, msg.hash);
        else if (t === 'timings_ask' && this.kind === 'terminal') {
            const f = this.hooks.onTimings?.(msg.reset === true) ?? null;
            if (f !== null) this.post({ v: 1, t: 'timings', ...f });
        }
        return undefined;
    }

    // init: once. The frame recomputes its own host from the IDs and acts only
    // if it is exactly this document's host and port.
    // kind is checked against the resource_id prefix by the schema, and
    // against this page's kind here. A path, from either admitted parent: each sends one only
    // after the user chose it in its own chrome, and the app frame holds it to its rule again.
    // The origin it came from is then the only one.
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
        // Not awaited: the messages queued behind init wait for its check
        // above, not for its hook. The app frame's hook starts the label
        // worker, which can take WORKER_READY_MS and then a registration
        // again; a prepare held that long outlived the dashboard's wait for
        // its fp, and the open failed though the connection needs no worker.
        // What does need the hook waits for it itself (app-frame.js: the
        // content frame, behind the worker's session-cookie sweep).
        if (this.hooks.onInit) {
            Promise.resolve(this.hooks.onInit(msg)).catch((e) => console.error('[lem-frame] init hook failed:', e));
        }
    }

    get resourceId() { return this.init?.resource_id ?? null; }

    get machineId() { return this.init?.machine_id ?? null; }

    // The upstream's literal authority, as an origin.
    get upstreamOrigin() {
        const u = this.init?.upstream;
        if (!u) return null;
        return u.family === 'v6' ? `http://[::1]${u.port === 80 ? '' : `:${u.port}`}`
            : `http://127.0.0.1${u.port === 80 ? '' : `:${u.port}`}`;
    }

    // prepare: a fresh certificate per connection, never stored. Ends any connection this frame still has.
    async onPrepare() {
        this.teardown('closed');
        // No fingerprint, so no permit is minted for a frame that would only answer failed: the
        // dashboard's wait for it ends as a failed connection.
        if (this.broken) return;
        const gen = ++this.preparing;
        const first = this.first;
        this.first = null;
        const { cert, fp } = await (first ?? this.makeCertificate());
        // A later prepare won, or the page failed while the certificate was made.
        if (gen !== this.preparing || this.broken) return;
        this.cert = cert;
        this.fpB = fp;
        this.post({ v: 1, t: 'fp', fp_b: x5tS256(fp) });
    }

    async makeCertificate() {
        const PC = this.rtc.RTCPeerConnection;
        const cert = await PC.generateCertificate({ name: 'ECDSA', namedCurve: 'P-256' });
        const said = cert.getFingerprints?.().find((f) => f.algorithm === 'sha-256');
        if (said !== undefined) return { cert, fp: Uint8Array.from(said.value.split(':'), (h) => parseInt(h, 16)) };
        // Else from an offer, though a page's first one can hold this thread for 100 ms and more.
        const probe = new PC({ certificates: [cert] });
        try {
            probe.createDataChannel('probe');
            const offer = await probe.createOffer();
            return { cert, fp: parseSdpFingerprint(offer.sdp) };
        } finally {
            probe.close();
        }
    }

    // offer: only for the certificate just reported, and only once. D has
    // already verified HP over this SDP's fp_H; the strict grammar is applied
    // again here so the SDP this frame applies has exactly one fingerprint.
    async onOffer(msg) {
        if (this.broken) {
            this.post({ v: 1, t: 'state', cid: msg.cid, s: 'failed' });
            return;
        }
        if (this.cert === null || this.pc !== null) return;
        this.hooks.onOffer?.();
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
        // Relay only: over UDP first, over TCP and TLS only if UDP gives no
        // relay candidate. The answer waits for the choice,
        // so the host only ever sees the one PeerConnection's.
        const all = msg.ice_servers.map((s) => ({ ...s, urls: [...s.urls] }));
        this.cid = msg.cid;
        this.fpH = fpH;
        this.mode = mode;
        this.relay = relay;
        this.iceIn = 0;
        this.answered = false;
        this.remoteQueue = [];
        this.remoteSeen = [];
        let gather = iceServersFor(all, relay, 1);
        this.tier = gather.tier;
        let pc = this.newPeerConnection(gather.servers, relay);
        try {
            await this.answerWith(pc, msg.sdp);
            if (pc !== this.pc) return;
            if (gather.tier === 1 && !(await this.relayGathered(pc))) {
                if (pc !== this.pc) return;
                const old = pc;
                gather = iceServersFor(all, relay, 2);
                this.tier = gather.tier;
                pc = this.newPeerConnection(gather.servers, relay);
                this.retire(old);
                await this.answerWith(pc, msg.sdp);
                if (pc !== this.pc) return;
            }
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

    // restart: the host's new offer on the open connection.
    // Only for this cid, with the session open and no offer of its own
    // still to answer; the offer's fp_H by the strict grammar, and it must be the one
    // the connection was opened with (D checked it and HP; a frame that
    // finds another ends the connection). The certificate stays (no
    // setConfiguration can change it), and so does the ICE transport policy:
    // relay only stays relay only, and onLocalIce still filters. The fresh
    // servers replace the old ones. The answer must carry fp_b, as the first.
    async onRestart(msg) {
        const pc = this.pc;
        if (pc === null || msg.cid !== this.cid || this.session === null) return;
        if (this.restart !== null && this.restart !== 'answered') return;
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
        this.remoteSeen = [];
        this.localQueue = [];
        // Relay only: the tier it gathers on, one tier's
        // TURN URLs only, so a restart takes one allocation as the first
        // round does. The PeerConnection stays (no re-gather on another),
        // so the tier is the one it was left on.
        const all = msg.ice_servers.map((s) => ({ ...s, urls: [...s.urls] }));
        const gather = iceServersFor(all, this.relay, this.tier);
        try {
            if (!this.relay && relayTiers(all) !== null && await udpAnswers(this.rtc.RTCPeerConnection, all, this.relayFallbackMs)) gather.servers = relayTiers(all)[0];
            if (pc !== this.pc) return;
            pc.setConfiguration({
                ...pc.getConfiguration(),
                iceServers: gather.servers,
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
            const answer = await pc.createAnswer();
            if (pc !== this.pc) return;
            await pc.setLocalDescription(answer);
            if (pc !== this.pc) return;
            // The answer waits for a relay candidate on its tier, as the
            // first round's; none within relayFallbackMs: the answer goes
            // anyway, and the next restart gathers on the other tier.
            if (gather.tier !== 0 && !(await this.relayGathered(pc))) {
                if (pc !== this.pc) return;
                this.tier = gather.tier === 1 ? 2 : 1;
            }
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

    // The open connection's ICE, for display only (a hint D never
    // restarts on): disconnected once when it goes, open with the path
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

    // Not while ICE is down: open would call the connection back before it is.
    async saySelected(pc) {
        const path = await selectedPath(pc);
        if (pc !== this.pc || this.session === null) return;
        this.swsp.relayed = path === 'relay';
        if (this.iceDown) return;
        this.post(path ? { v: 1, t: 'state', cid: this.cid, s: 'open', path } : { v: 1, t: 'state', cid: this.cid, s: 'open' });
    }

    // The browser may select another pair at any time, also just after the
    // channel opened. One that has no event for it is asked once more.
    followSelected(pc) {
        const ice = iceTransportOf(pc);
        if (ice && 'onselectedcandidatepairchange' in ice) ice.onselectedcandidatepairchange = () => void this.saySelected(pc);
        else setTimeout(() => void this.saySelected(pc), PATH_AGAIN_MS);
    }

    // A new PeerConnection for this connection, with servers; it replaces
    // any other (a tier that gave no relay candidate), and its candidates
    // start again from none.
    newPeerConnection(servers, relay) {
        const PC = this.rtc.RTCPeerConnection;
        const pc = new PC({
            certificates: [this.cert],
            iceServers: servers,
            iceTransportPolicy: relay ? 'relay' : 'all',
            bundlePolicy: 'max-bundle',
        });
        this.pc = pc;
        this.iceOut = 0;
        this.endSent = false;
        this.localQueue = [];
        pc.onicecandidate = (e) => this.onLocalIce(pc, e.candidate);
        pc.onconnectionstatechange = () => {
            if (pc !== this.pc) return;
            if (pc.connectionState === 'failed' || pc.connectionState === 'closed') this.teardown('failed');
        };
        pc.oniceconnectionstatechange = () => this.onIceState(pc);
        pc.ondatachannel = (e) => this.onDataChannel(pc, e.channel);
        return pc;
    }

    // Closed once its gathering has ended, or after retireGraceMs: a late
    // allocation is then released, not left to expire (RETIRE_GRACE_MS).
    retire(pc) {
        const close = () => {
            clearTimeout(timer);
            this.retired.delete(pc);
            try { pc.close(); } catch (e) { /* already closed */ }
        };
        const timer = setTimeout(close, this.retireGraceMs);
        this.retired.set(pc, close);
        pc.onicecandidate = (e) => { if (!e.candidate) close(); };
        if (pc.iceGatheringState === 'complete') close();
    }

    // The offer applied and the answer made on pc, with every remote
    // candidate taken so far.
    async answerWith(pc, sdp) {
        await pc.setRemoteDescription({ type: 'offer', sdp });
        if (pc !== this.pc) return;
        for (const c of this.remoteSeen) pc.addIceCandidate(iceCandidateInit(c)).catch(() => {});
        this.remoteQueue = [];
        const answer = await pc.createAnswer();
        if (pc !== this.pc) return;
        await pc.setLocalDescription(answer);
    }

    // Whether pc gathers a relay candidate within relayFallbackMs: false at
    // the end of its candidates without one, or when it is replaced.
    relayGathered(pc) {
        return new Promise((resolve) => {
            const timer = setTimeout(() => done(false), this.relayFallbackMs);
            const done = (got) => {
                clearTimeout(timer);
                if (this.relayWait?.pc === pc) this.relayWait = null;
                resolve(got);
            };
            if (this.localQueue.some((c) => / typ relay( |$)/.test(c))) return done(true);
            if (this.endSent) return done(false);
            this.relayWait = { pc, done };
        });
    }

    onLocalIce(pc, candidate) {
        if (pc !== this.pc) return;
        let c = candidate ? candidate.candidate : '';
        if (this.relayWait?.pc === pc && (!c || / typ relay( |$)/.test(c))) this.relayWait.done(Boolean(c));
        // Relay-only: nothing but relay candidates leaves this frame, whatever
        // the browser gathers (iceTransportPolicy already restricts it).
        if (c && this.relay && !/ typ relay( |$)/.test(c)) return;
        if (c && (!c.startsWith('candidate:') || c.length > 512 || /[^\x20-\x7e]/.test(c))) return;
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
        // sends no other, in every round).
        if (this.relay && !/ typ relay( |$)/.test(msg.candidate)) return;
        this.remoteSeen.push(msg.candidate);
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
    // session.hello for this cid; anything else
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
            if (frame === null) return phase === 'open' ? undefined : this.teardown('failed');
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
                // The restart's round trip, once per round,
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
                if (this.hooks.onStreamReset) this.hooks.onStreamReset(msg.stream_id, why, msg.code);
            }
        };
        dc.onclose = () => { if (pc === this.pc) this.teardown('closed'); };
    }

    // A frame that could not be sent, and with it the connection: the channel is gone, whether
    // or not a close event ever says so, or it is open and refused what cannot be done without
    // (the end of a stream, a terminal's one stream). The connection ends as on a closed
    // channel. Not from inside the send: its caller (a session's hook, opening its stream) first
    // finishes what it was doing, so the end finds the state it clears complete. Only for the
    // channel still attached: by then a teardown, which sends nothing, may have come first, from
    // another failed send or the close event.
    onSendFailed(dc) {
        if (dc !== this.swsp.dc) return;
        queueMicrotask(() => {
            if (dc === this.swsp.dc) this.teardown('closed');
        });
    }

    async opened(pc) {
        this.followSelected(pc);
        const path = await selectedPath(pc);
        if (pc !== this.pc) return;
        this.swsp.relayed = path === 'relay';
        // Chromium can take the channel back to connecting for good after the hello's answer went:
        // messages still come in, and nothing can go out.
        if (!this.swsp.open) return this.teardown('closed');
        this.session = { cid: this.cid, swsp: this.swsp, mode: this.mode };
        this.post(path ? { v: 1, t: 'state', cid: this.cid, s: 'open', path } : { v: 1, t: 'state', cid: this.cid, s: 'open' });
        if (this.hooks.onSession) this.hooks.onSession(this.session);
    }

    // Ends the connection, if there is one, and says so (display only).
    // The page cannot show what it connects to: its connection ends as failed, a prepare after
    // gets no fingerprint and an offer after is answered failed, so the dashboard shows the
    // failure rather than an open connection.
    fail() {
        this.broken = true;
        this.teardown('failed');
    }

    teardown(s) {
        clearTimeout(this.helloTimer);
        const pc = this.pc;
        const cid = this.cid;
        const hadSession = this.session !== null;
        this.pc = null;
        this.cid = null;
        this.mode = 'control';
        this.cert = null;              // never reused
        this.fpB = null;
        this.fpH = null;
        this.restart = null;
        this.iceDown = false;
        this.session = null;
        this.endSent = false;
        this.remoteSeen = [];
        this.tier = 0;
        if (this.relayWait) this.relayWait.done(false);
        this.swsp.detach();
        if (pc) {
            this.retire(pc);
            this.post({ v: 1, t: 'state', cid, s });
        }
        if (hadSession && this.hooks.onSessionEnd) this.hooks.onSessionEnd();
    }
}

// The one ICE transport: the data channel's (max-bundle).
const iceTransportOf = (pc) => pc.sctp?.transport?.iceTransport;

// The selected candidate pair's kind: relay when either end is a relay
// candidate, otherwise direct. null when the browser does not say.
// The transport is asked first: Chromium's and WebKit's stats are cached for
// 50 ms, and a change of pair does not clear them.
export async function selectedPath(pc) {
    const selected = iceTransportOf(pc)?.getSelectedCandidatePair?.();
    if (selected) return pathKind(selected.local.type, selected.remote.type);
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
    return pathKind(local?.candidateType, remote?.candidateType);
}

function pathKind(local, remote) {
    if (!local && !remote) return null;
    return local === 'relay' || remote === 'relay' ? 'relay' : 'direct';
}
