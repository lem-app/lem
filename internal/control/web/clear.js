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
 * https://a<core>.<suffix>/__bb/clear: sign-out cleanup of one app origin
 * (ADR-0003 §9.4). The dashboard frames this page hidden, after every tab has
 * torn its frames down, and posts `clear`. The page acts only when it is a
 * direct child of the top window, the message comes from that window, from
 * an admitted parent origin, with no ports and in the schema. Opened
 * top-level, or framed by anything else (frame-ancestors lists only the
 * admitted parents), it does nothing. The label worker reserves /__bb/*, so
 * the app cannot answer here.
 *
 * Parents (ADR-0014 §3.2, §8): the dashboard, and, where own tabs are on,
 * this app's own tab shell (https://t<own core>…, computed from this host),
 * which clears its tab's storage after a sign-out. The answer goes only to
 * the origin the clear came from.
 */

import { acceptFrameEvent, WireError } from './lem-wire.js';
import { CP_ORIGIN, ORIGIN_PORT, ORIGIN_SUFFIX, OWN_TAB } from './lem-config.js';
import { frameParents } from './lem-label.js';

const PARENTS = frameParents(location, { cpOrigin: CP_ORIGIN, suffix: ORIGIN_SUFFIX, port: ORIGIN_PORT, ownTab: OWN_TAB });

const settle = (p, ms) => Promise.race([p.catch(() => {}), new Promise((r) => setTimeout(r, ms))]);
// Like settle, but says whether p finished in time.
const within = (p, ms) => Promise.race([p.then(() => true, () => true), new Promise((r) => setTimeout(() => r(false), ms))]);

async function wipe() {
    // 1. The worker drops its in-memory jar and stops answering.
    try {
        const reg = await settle(navigator.serviceWorker.getRegistration('/'), 1000);
        const w = reg?.active;
        if (w) {
            await settle(new Promise((resolve) => {
                const ch = new MessageChannel();
                ch.port1.onmessage = () => resolve();
                w.postMessage({ type: 'wipe' }, [ch.port2]);
            }), 1000);
        }
    } catch (e) { /* no worker: nothing to wipe */ }
    // 2. Every registration goes.
    try {
        const regs = await settle(navigator.serviceWorker.getRegistrations(), 1000) ?? [];
        await Promise.all(regs.map((r) => settle(r.unregister(), 1000)));
    } catch (e) { /* none */ }
    // 3. Cache and IndexedDB (indexedDB.databases(), B-7).
    // Bounded as a whole: an app can create caches without end.
    let complete = await within((async () => {
        const names = await caches.keys();
        await Promise.all(names.map((n) => caches.delete(n)));
    })(), 2000);
    try {
        const dbs = typeof indexedDB.databases === 'function' ? await indexedDB.databases() : [];
        // A blocked deletion (a connection still open elsewhere) waits
        // for it; within the bound it counts as not done.
        const done = await Promise.all(dbs.map((db) => within(new Promise((resolve, reject) => {
            const req = indexedDB.deleteDatabase(db.name);
            req.onsuccess = () => resolve();
            req.onerror = () => reject(req.error);
        }), 2000)));
        if (done.includes(false)) complete = false;
    } catch (e) { complete = false; }
    // 4. Web storage, and the native cookies script can see.
    try { localStorage.clear(); } catch (e) { /* blocked */ }
    try { sessionStorage.clear(); } catch (e) { /* blocked */ }
    try {
        for (const part of document.cookie.split(';')) {
            const name = part.split('=')[0].trim();
            if (name) document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
        }
    } catch (e) { /* blocked */ }
    // 5. Cleared means read back empty (review 2): otherwise D keeps the
    // origin pending and tries again on a later load.
    if (!complete) return false;
    const left = await settle((async () => {
        const names = await caches.keys();
        const dbs = typeof indexedDB.databases === 'function' ? await indexedDB.databases() : [];
        return names.length + dbs.length;
    })(), 1000);
    return left === 0;
}

let done = false;
window.addEventListener('message', async (event) => {
    if (done || window.parent === window || window.parent !== window.top) return;
    const origin = PARENTS.includes(event.origin) ? event.origin : CP_ORIGIN;
    let t;
    try {
        t = acceptFrameEvent(event, { source: window.parent, origin });
    } catch (e) {
        if (e instanceof WireError) return;
        throw e;
    }
    if (t !== 'clear') return;
    done = true;
    const ok = await wipe().catch(() => false);
    window.parent.postMessage({ v: 1, t: ok ? 'cleared' : 'clear_failed' }, origin);
});
