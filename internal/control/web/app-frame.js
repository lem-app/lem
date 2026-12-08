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
 * An app's connection frame: https://a<core>.<suffix>/__bb/start, framed by
 * the dashboard (ADR-0003 §4) or, where own tabs are on, by its tab shell,
 * which alone may name the content frame's first path (ADR-0014 §3.2). It holds this connection's certificate and
 * RTCPeerConnection, registers the label worker, carries the worker's HTTP
 * requests and the app's WebSockets over SWSP, and frames the app's
 * documents (the content frame) in this same origin.
 *
 * RESIDUAL (ADR-0003 §7, ADR-0001 defect 6, narrowed as far as the alpha
 * allows and no further). The app's script runs in the content frame, which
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
 * script here). The LATER runtime/content split (ADR-0003 §12) closes the
 * realm sharing.
 */

import { ResourceFrame } from './lem-frame.js';
import { BUILD, CP_ORIGIN, ORIGIN_PORT, ORIGIN_SUFFIX, OWN_TAB } from './lem-config.js';
import { appFirstPath } from './lem-wire.js';
import { ContentFrame, ProxyRequests, SocketBridge, startLabelWorker, waitForController } from './connection.js';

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

function main() {
    // The network answers every path of an a-host it is asked for with this
    // page (label host rules), so a content frame that reached the network
    // before the worker controlled the origin lands here too. Only the
    // connection frame, at START_PATH, starts.
    if (location.pathname !== START_PATH) return;

    let frame = null;
    const content = new ContentFrame();
    const hooks = {
        resource: () => frame.resourceId,
        upstreamOrigin: () => frame.upstreamOrigin,
        cookies: jarCookies,
    };
    let requests = null;
    let sockets = null;
    let open = false;

    frame = new ResourceFrame({
        kind: 'app',
        win: window,
        rtc: { RTCPeerConnection },
        config: { cpOrigin: CP_ORIGIN, suffix: ORIGIN_SUFFIX, port: ORIGIN_PORT, build: BUILD, ownTab: OWN_TAB },
        hooks: {
            async onInit() {
                requests = new ProxyRequests(frame.swsp, hooks, false);
                sockets = new SocketBridge(frame.swsp, hooks, false);
                // The worker's requests, and its question whether this frame
                // is connected (pickConnection in label-sw.js).
                navigator.serviceWorker.addEventListener('message', (event) => {
                    if (event.data?.type === 'proxy_request' && event.ports[0]) {
                        requests.start(event.data, event.ports[0]);
                    } else if (event.data?.type === 'connection_state' && event.ports[0]) {
                        event.ports[0].postMessage({ type: 'connection_state', connected: open });
                    }
                });
                // ws-shim.js in the content frame. Exactly that window, from
                // exactly this origin (ADR-0003 §5; the defect-5 fix).
                window.addEventListener('message', (event) => {
                    if (!content.isFrom(event.source) || event.origin !== location.origin) return;
                    if (event.ports && event.ports.length !== 0) return;
                    sockets.onPageMessage(event.data, event.source);
                });
                const reg = await startLabelWorker();
                // The worker leaves this page's navigation to the network
                // (the control plane requires Sec-Fetch-Dest: iframe), and
                // Firefox then leaves the page uncontrolled: ask for a claim.
                if (!navigator.serviceWorker.controller) reg.active?.postMessage({ type: 'claim' });
                // Only now, after a valid init, may the worker sweep session
                // cookies (ADR-0003 App. B): a navigation to another app's
                // start page must not drop that app's sessions.
                reg.active?.postMessage({ type: 'started' });
                setInterval(() => {
                    navigator.serviceWorker.ready.then((r) => r.active?.postMessage({ type: 'alive' })).catch(() => {});
                }, ALIVE_EVERY_MS);
            },
            // D gives this frame the keys (ADR-0015 §6): to the app's page,
            // by this frame's own focus. D's own iframe.focus() leaves them
            // where a sibling frame can take them with no change D can read
            // (Chromium, WebKit: measured); this frame's focus of its own
            // content frame does not.
            onFocus() {
                if (content.el) content.el.focus();
                else window.focus();
            },
            async onSession() {
                open = true;
                if (content.el) return;
                // The content frame's first fetch must reach the worker: on
                // the network, an a-host answers every path with this page.
                if (await waitForController()) content.create(appFirstPath(frame.init?.path, location.origin));
            },
            onStreamFrame(f) {
                if (sockets.has(f.streamId)) sockets.onFrame(f);
                else if (requests.has(f.streamId)) requests.onFrame(f);
            },
            onStreamReset(id, why) {
                requests.onReset(id, why);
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
