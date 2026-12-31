// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

/**
 * An app's connection frame: https://a<core>.<suffix>/__bb/start, framed by
 * the dashboard or, where own tabs are on, by its tab shell. Either may name the content frame's
 * first page (init path and hash), the dashboard may move it later (go), each only after the
 * user chose that page in its own chrome; a tab's shell alone is told where it is (at), and for a pane of the
 * dashboard this frame keeps it in its own origin (keepPage). It holds this connection's certificate and
 * RTCPeerConnection, registers the label worker, carries the worker's HTTP
 * requests and the app's WebSockets over SWSP, and frames the app's
 * documents (the content frame) in this same origin. It tells the dashboard,
 * for display only, whether the content frame has shown a document yet
 * (`content`: loading, loaded, failed); the dashboard never acts on it but to
 * show a hint, since app script can forge it (see RESIDUAL).
 *
 * RESIDUAL (narrowed as far as the alpha allows and no further). The app's script runs in the content frame, which
 * is this origin: it shares this realm's prototypes and can reach this
 * frame's objects -- for example by patching RTCDataChannel.prototype.send
 * from parent before the next send, or by reading frames[0].parent's DOM.
 * So it can drive this connection within the permit's single app.open
 * scope, read the PC's stats, read and rewrite the cookie jar, Cache and
 * IndexedDB, and substitute its own fp_b on a legitimate prepare to relay
 * the connection outside while the tab is open (plus the 300 s lease).
 * What this file removes are invitations, not capabilities: there is no
 * __bitbang / __bitbangConnection global, no PC handed to the page, no
 * magic /__bitbang/ stream path, and every listener checks source AND
 * origin. What app script cannot do is bounded elsewhere: other origins
 * (same-origin policy), other stream types or resources (SYNs built from
 * this frame's own state, and the host's per-SYN admission), a permit or a
 * label (no such message), its own worker (the control plane serves no app
 * script here). The LATER runtime/content split closes the
 * realm sharing.
 */

import { ResourceFrame } from './lem-frame.js';
import { BUILD, CP_ORIGIN, ORIGIN_PORT, ORIGIN_SUFFIX, OWN_TAB } from './lem-config.js';
import { appTarget } from './lem-wire.js';
import { ContentFrame, ProxyRequests, SocketBridge, firstPage, keepPage, startLabelWorker, waitForController } from './connection.js';

const START_PATH = '/__bb/start';
const ALIVE_EVERY_MS = 60 * 1000;

// The worker's Cookie header for a path, from its jar (the canonical copy;
// document.cookie is a mirror). Asked on a port, so it works before this
// page is controlled.
function jarCookies(path) {
    return navigator.serviceWorker.ready.then((reg) => new Promise((resolve) => {
        const ch = new MessageChannel();
        const timer = setTimeout(() => resolve(''), 1000);
        ch.port1.onmessage = (e) => {
            clearTimeout(timer);
            resolve(typeof e.data?.cookies === 'string' ? e.data.cookies : '');
        };
        reg.active?.postMessage({ type: 'get_cookies', path }, [ch.port2]);
    })).catch(() => '');
}

// Ask the worker to claim this page (label-sw.js `claim`), and hear whether it
// controls it. Through the registration, so it works while this page is not controlled.
function askClaim(answered) {
    const ch = new MessageChannel();
    ch.port1.onmessage = (e) => answered(e.data?.controls === true);
    navigator.serviceWorker.ready.then((r) => r.active?.postMessage({ type: 'claim' }, [ch.port2])).catch(() => {});
}

// Whether a content frame's document is this start page, which the network
// answers every a-host path with: the content frame's navigation went past
// the worker. A document this frame cannot read (an app's own CSP sandbox
// without allow-same-origin) is the app's.
function isStartPage(iframe) {
    try {
        const doc = iframe.contentDocument;
        return doc !== null && doc.querySelector('script[src="/__bitbang__/app-frame.js"]') !== null;
    } catch {
        return false;
    }
}

// What the content frame holds now: null while its document has not
// committed (the initial about:blank, or still parsing), 'start' for this
// start page, 'unsent' for the worker's word that it asked the app for nothing
// (label-sw.js), 'app' for any other document, or for one this frame cannot
// read (the app's own CSP sandbox without allow-same-origin).
function contentState(iframe) {
    try {
        const w = iframe.contentWindow;
        if (w === null || w.location.href === 'about:blank') return null;
        const doc = iframe.contentDocument;
        if (doc === null) return 'app';
        if (doc.readyState === 'loading') return null;
        if (isStartPage(iframe)) return 'start';
        return doc.querySelector('meta[name="lem-not-sent"]') === null ? 'app' : 'unsent';
    } catch {
        return 'app';
    }
}

// The client IDs the worker wrote into the documents below win (claimScript in label-sw.js), nested
// ones too; not those this frame cannot read, nor what is below them.
function documentIds(win, out = []) {
    for (let i = 0; win[i]; i++) {
        try {
            const id = win[i].__bbClient;
            if (typeof id === 'string') out.push(id);
            documentIds(win[i], out);
        } catch { /* another origin's */ }
    }
    return out;
}

// How often the content frame is looked at until its document has committed.
const COMMIT_POLL_MS = 250;
// How often a tab's content frame's location is looked at while the tab is shown, where no
// event says it changed (history.pushState fires none without the Navigation API).
const AT_POLL_MS = 1000;

// Where the content frame is, as a page of this app: null for the start page, another origin's
// document, or a location that does not fit the wire's app_path and app_hash.
function contentAt(iframe) {
    let loc;
    try {
        loc = iframe.contentWindow?.location;
        if (!loc || loc.origin !== location.origin || loc.pathname === START_PATH) return null;
    } catch {
        return null;
    }
    const path = loc.pathname + loc.search;
    const hash = loc.hash === '' ? undefined : loc.hash;
    if (appTarget(path, hash, location.origin) === null) return null;
    return hash === undefined ? { path } : { path, hash };
}

function main() {
    // The network answers every path of an a-host it is asked for with this
    // page (label host rules), so a content frame that reached the network
    // before the worker controlled the origin lands here too. Only the
    // connection frame, at START_PATH, starts.
    if (location.pathname !== START_PATH) return;

    let frame = null;
    const content = new ContentFrame();
    // There, and empty, before the dashboard's first give, so that the keys of an app opened for the
    // first time go into it by that give, and its window keeps them as the app's page comes. Handed
    // on only then, they could be taken back from where the user has gone meanwhile: the browser
    // tells this frame late that it has lost them. And the page cannot ask for itself: Chromium
    // refuses a window that does not hold the keys and had no act of the user's.
    content.create();
    // This frame's window takes the keys (the dashboard's give: its focus()
    // of this window, in the user's tap or click): on to the app's page in
    // that act, as term.js gives its grid them there. The `focus` message
    // (onFocus below) is handled after the act, and iOS's Safari moves no
    // keys inside a cross-origin frame outside one (an app pane, from its
    // header too, had no ring there). Once the window's focus is done (a
    // microtask, still within the act), and by the content frame's window:
    // asked during that focus, or by the frame element's focus(), Chromium
    // and WebKit left the app's page without them (measured; on WebKit too
    // at every give after the first, the element still named active here).
    window.addEventListener('focus', () => {
        queueMicrotask(() => {
            if (document.hasFocus()) content.el.contentWindow?.focus();
        });
    });
    const show = () => content.el.classList.add('shown');
    // A document can be on the screen long before it is parsed. Not before its first paint: a dark
    // app would flash white.
    const showAtPaint = () => {
        if (content.el.classList.contains('shown')) return;
        try {
            new content.el.contentWindow.PerformanceObserver(show).observe({ type: 'paint', buffered: true });
        } catch { /* another origin's document: shown once loaded */ }
    };
    // What the dashboard is told of the content frame (`content`, display
    // only: loading, loaded, failed; nothing of the app's, no title or
    // location), and only when it changes.
    let said = null;
    const say = (s) => {
        if (s === said) return;
        said = s;
        if (s === 'loaded') show();
        frame.post({ v: 1, t: 'content', s });
    };
    let workerFailed = false;
    let firstPath = '/';
    let making = false;       // the content frame is being opened, or was
    let opened = false;       // its first page was given it
    let goFirst = null;       // a go that came before that: the first page instead
    let renavigated = false;  // the start page, navigated again once
    // `loaded` once a document of the app has committed (parsed: readyState
    // past loading), not on its `load` event, which waits for every image,
    // font and nested frame: an app with one that never finishes (a stuck
    // image, a camera stream) is working, and must not carry the hint. The
    // content frame is looked at every COMMIT_POLL_MS until then; its `load`
    // is the fallback.
    let watching = null;
    const stopWatching = () => {
        if (watching !== null) clearInterval(watching);
        watching = null;
    };
    const watch = () => {
        if (watching !== null) return;
        watching = setInterval(() => {
            if (contentState(content.el) === 'app') {
                stopWatching();
                say('loaded');
            }
        }, COMMIT_POLL_MS);
    };
    // A document in the content frame has loaded: the app's, or this start
    // page if its navigation went past the worker. The start page is
    // navigated again once, when this page is controlled; a second time it
    // is a failure, which the dashboard shows.
    const onContentLoad = async () => {
        const el = content.el;
        const now = contentState(el);
        if (now === null) return;
        if (now === 'app') {
            stopWatching();
            say('loaded');
            watchAt();
            return;
        }
        if (now === 'unsent' || renavigated) {
            stopWatching();
            say('failed');
            return;
        }
        renavigated = true;
        say('loading');
        watch();
        await waitForController(askClaim);
        try {
            el.contentWindow.location.replace(new URL(firstPath, location.origin).href);
        } catch {
            el.src = firstPath;
        }
    };
    // A tab's shell keeps the content frame's location in its own address, so a reload in that tab
    // opens the same page. Only to a tab's shell (viaTab), never to the dashboard, and only when it
    // changes. App script can forge it: it names a page of this app only, which the app can open
    // itself. In a pane of the dashboard the page stays in this origin, by the key init named.
    let atSaid = null;
    const tellAt = () => {
        const at = contentAt(content.el);
        if (at === null) return;
        const key = at.path + (at.hash ?? '');
        if (key === atSaid) return;
        atSaid = key;
        if (frame.viaTab) frame.post({ v: 1, t: 'at', ...at });
        else keepPage(frame.init?.page_key, key);
    };
    let atPoll = null;
    const atWatched = new WeakSet();
    const watchAt = () => {
        if (!frame.viaTab && frame.init?.page_key === undefined) return;
        tellAt();
        // Each document of the content frame has a window of its own, whose events are watched
        // anew: by its document, since the frame's window proxy stays the same object.
        try {
            const w = content.el.contentWindow;
            const doc = w?.document;
            if (w && doc && !atWatched.has(doc)) {
                atWatched.add(doc);
                w.navigation?.addEventListener('currententrychange', tellAt);
                w.addEventListener('hashchange', tellAt);
                w.addEventListener('popstate', tellAt);
            }
        } catch { /* another origin's document */ }
        if (atPoll === null) {
            atPoll = setInterval(() => {
                if (document.visibilityState === 'visible') tellAt();
            }, AT_POLL_MS);
        }
    };
    const hooks = {
        resource: () => frame.resourceId,
        upstreamOrigin: () => frame.upstreamOrigin,
        cookies: jarCookies,
    };
    let requests = null;
    let sockets = null;
    let open = false;
    // The init hook's run (begin): the frame does not wait for it before the
    // connection, but the content frame does (onSession).
    let started = null;

    // What the worker is told of the documents below, numbered: its question is answered on a port of
    // its own, and a busy frame's answer can arrive after a word that is newer.
    let words = 0;
    const below = () => ({ nth: ++words, documents: documentIds(window) });

    const begin = async () => {
        requests = new ProxyRequests(frame.swsp, hooks, false);
        sockets = new SocketBridge(frame.swsp, hooks, false);
        // The worker's requests, and its question whether this frame
        // is connected (pickConnection in label-sw.js).
        navigator.serviceWorker.addEventListener('message', (event) => {
            if (event.data?.type === 'proxy_request' && event.ports[0]) {
                requests.start(event.data, event.ports[0]);
                // It waits for the next session: this one's channel is gone, told or not.
                if (open && !frame.swsp.open) frame.onSendFailed(frame.swsp.dc);
            } else if (event.data?.type === 'connection_state' && event.ports[0]) {
                event.ports[0].postMessage({ type: 'connection_state', connected: open, ...below() });
            }
        });
        // A document below has its ID: the worker sends its requests to this
        // frame from now on, not to another tab's on this app.
        window.addEventListener('bb-document', () => {
            showAtPaint();
            navigator.serviceWorker.controller?.postMessage({ type: 'documents', ...below() });
        });
        // ws-shim.js in the content frame. Exactly that window, from
        // exactly this origin.
        window.addEventListener('message', (event) => {
            if (!content.isFrom(event.source) || event.origin !== location.origin) return;
            if (event.ports && event.ports.length !== 0) return;
            sockets.onPageMessage(event.data, event.source);
        });
        let reg = null;
        try {
            reg = await startLabelWorker();
        } catch (e) {
            // Kept and said, never swallowed: the connection may
            // still open, and the dashboard shows that the app
            // cannot load yet. The wait for a controller goes on
            // (onSession): a worker that comes up late still serves.
            console.error('[app-frame] label worker:', e);
            workerFailed = true;
            say('failed');
        }
        // The worker leaves this page's navigation to the network
        // (the control plane requires Sec-Fetch-Dest: iframe), and
        // Firefox then leaves the page uncontrolled: ask for a claim.
        if (reg !== null && !navigator.serviceWorker.controller) reg.active?.postMessage({ type: 'claim' });
        // Only now, after a valid init, may the worker sweep session
        // cookies: a navigation to another app's
        // start page must not drop that app's sessions.
        reg?.active?.postMessage({ type: 'started' });
        setInterval(() => {
            navigator.serviceWorker.ready.then((r) => r.active?.postMessage({ type: 'alive' })).catch(() => {});
        }, ALIVE_EVERY_MS);
    };

    frame = new ResourceFrame({
        kind: 'app',
        win: window,
        rtc: { RTCPeerConnection },
        config: { cpOrigin: CP_ORIGIN, suffix: ORIGIN_SUFFIX, port: ORIGIN_PORT, build: BUILD, ownTab: OWN_TAB },
        hooks: {
            onInit() {
                started = begin();
                return started;
            },
            // D gives this frame the keys: to the app's page,
            // by this frame's own focus. D's own iframe.focus() leaves them
            // where a sibling frame can take them with no change D can read
            // (Chromium, WebKit: measured); this frame's focus of its own
            // content frame does not.
            // Handled after the give's act: the window's focus above has put
            // the keys in the app's page already, unless it did not land; and
            // a focus of the element now would be outside the act (and may
            // take them off the app's own field).
            // By the content frame's window, never by its element: an element
            // focused here is one Chromium takes the focus off when D hides
            // this frame, and that puts the keys back in this window, unasked,
            // which D counts as the app taking them.
            // D's go, after the user's click on its question about a pressed link: the content
            // frame goes there, held to the first path's rule. Only once the worker controls this
            // page, so the navigation is the worker's and never reaches the control plane.
            // One that comes before the content frame is opened is its first page.
            async onGo(path, hash) {
                const target = appTarget(path, hash, location.origin);
                if (target === null) return;
                if (!opened) {
                    goFirst = target;
                    return;
                }
                await waitForController(askClaim);
                const url = new URL(target, location.origin).href;
                try {
                    content.el.contentWindow.location.href = url;
                } catch {
                    content.el.src = url;
                }
            },
            onFocus() {
                if (!document.hasFocus() || document.activeElement !== content.el) content.el.contentWindow?.focus();
            },
            async onSession() {
                open = true;
                requests?.resume();
                if (making) return;
                // The content frame's first fetch must reach the worker: on
                // the network, an a-host answers every path with this page.
                // However long the controller takes (waitForController).
                making = true;
                if (!workerFailed) say('loading');
                // Not before the init hook has ended: it asks the worker to
                // sweep session cookies (`started`), and a page an old worker
                // already controls would otherwise load the app first, its
                // requests carrying cookies the sweep drops. A hook that
                // failed loads nothing.
                try {
                    if (started === null) throw new Error('no init');
                    await started;
                } catch (e) {
                    console.error('[app-frame] init:', e);
                    workerFailed = true;
                    say('failed');
                    return;
                }
                await waitForController(askClaim);
                firstPath = goFirst ?? firstPage(frame.init ?? {}, location.origin);
                goFirst = null;
                opened = true;
                content.el.addEventListener('load', () => void onContentLoad());
                content.open(firstPath);
                say('loading');
                watch();
            },
            onStreamFrame(f) {
                if (sockets.has(f.streamId)) sockets.onFrame(f);
                else if (requests.has(f.streamId)) requests.onFrame(f);
            },
            onStreamReset(id, why, code) {
                requests.onReset(id, why, code);
                sockets.onReset(id, why);
            },
            onSessionEnd() {
                open = false;
                sockets.closeAll();
                requests.failAll('Connection lost');
            },
        },
    });
    frame.start();
}

main();
