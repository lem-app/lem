// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Acts only as a direct child of top, on a message from top at an admitted parent origin,
// with no ports and in the schema; anything else does nothing. The answer goes only to
// the origin the clear came from.

import { acceptFrameEvent, WireError } from './lem-wire.js';
import { CP_ORIGIN, ORIGIN_PORT, ORIGIN_SUFFIX, OWN_TAB } from './lem-config.js';
import { frameParents } from './lem-label.js';

const PARENTS = frameParents(location, { cpOrigin: CP_ORIGIN, suffix: ORIGIN_SUFFIX, port: ORIGIN_PORT, ownTab: OWN_TAB });

const settle = (p, ms) => Promise.race([p.catch(() => {}), new Promise((r) => setTimeout(r, ms))]);
const within = (p, ms) => Promise.race([p.then(() => true, () => true), new Promise((r) => setTimeout(() => r(false), ms))]);

// Whether a worker has said that it is wiped. One that cannot be asked has not.
const wiped = async (worker) => {
    const ch = new MessageChannel();
    const reply = new Promise((resolve) => { ch.port1.onmessage = resolve; });
    try { worker.postMessage({ type: 'wipe' }, [ch.port2]); } catch (e) { return false; }
    return within(reply, 1000);
};

async function wipe() {
    // A worker that does not answer may still write, and so may those the browser was too slow to
    // name: the origin is not cleared then. The next try counts on this one having unregistered a
    // worker that stayed silent, not on the worker's word. One it could not name keeps its
    // registration, so that the next try finds it and asks.
    let answered = true;
    let regs = [];
    // The next version too, while it is installed or waits: it has read the app's cookies as it
    // started, and writes them all back with the next one it is given.
    const asked = new Set();
    const wipeWorkers = async () => {
        const next = regs.flatMap((r) => [r.active, r.waiting, r.installing]).filter((w) => w && !asked.has(w));
        for (const w of next) asked.add(w);
        if ((await Promise.all(next.map(wiped))).includes(false)) answered = false;
    };
    try {
        answered = await within(navigator.serviceWorker.getRegistrations().then((r) => { regs = r; }), 1000);
    } catch (e) { /* no workers here */ }
    await wipeWorkers();
    await Promise.all(regs.map((r) => settle(r.unregister(), 1000)));
    // Going to this page makes the browser look for a new version, which can have come meanwhile.
    await wipeWorkers();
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
    if (!answered || !complete) return false;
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
