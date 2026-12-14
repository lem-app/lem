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

// Acts only as a direct child of top, on a message from top at an admitted parent origin,
// with no ports and in the schema; anything else does nothing. The answer goes only to
// the origin the clear came from.

import { acceptFrameEvent, WireError } from './lem-wire.js';
import { CP_ORIGIN, ORIGIN_PORT, ORIGIN_SUFFIX, OWN_TAB } from './lem-config.js';
import { frameParents } from './lem-label.js';

const PARENTS = frameParents(location, { cpOrigin: CP_ORIGIN, suffix: ORIGIN_SUFFIX, port: ORIGIN_PORT, ownTab: OWN_TAB });

const settle = (p, ms) => Promise.race([p.catch(() => {}), new Promise((r) => setTimeout(r, ms))]);
const within = (p, ms) => Promise.race([p.then(() => true, () => true), new Promise((r) => setTimeout(() => r(false), ms))]);

async function wipe() {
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
    try {
        const regs = await settle(navigator.serviceWorker.getRegistrations(), 1000) ?? [];
        await Promise.all(regs.map((r) => settle(r.unregister(), 1000)));
    } catch (e) { /* none */ }
    // Bounded as a whole: an app can create caches without end.
    let complete = await within((async () => {
        const names = await caches.keys();
        await Promise.all(names.map((n) => caches.delete(n)));
    })(), 2000);
    try {
        const dbs = typeof indexedDB.databases === 'function' ? await indexedDB.databases() : [];
        // A deletion blocked by a connection open elsewhere waits; within the bound it counts as
        // not done.
        const done = await Promise.all(dbs.map((db) => within(new Promise((resolve, reject) => {
            const req = indexedDB.deleteDatabase(db.name);
            req.onsuccess = () => resolve();
            req.onerror = () => reject(req.error);
        }), 2000)));
        if (done.includes(false)) complete = false;
    } catch (e) { complete = false; }
    try { localStorage.clear(); } catch (e) {  }
    try { sessionStorage.clear(); } catch (e) {  }
    try {
        for (const part of document.cookie.split(';')) {
            const name = part.split('=')[0].trim();
            if (name) document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
        }
    } catch (e) {  }
    // Cleared means read back empty; otherwise the dashboard keeps the origin pending and retries.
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
