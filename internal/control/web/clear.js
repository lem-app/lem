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
// Whether it was done in time: neither refused nor still going.
const within = (p, ms) => Promise.race([p.then(() => true, () => false), new Promise((r) => setTimeout(() => r(false), ms))]);

// Whether a worker has said that it is wiped. One that cannot be asked has not.
const wiped = async (worker) => {
    const ch = new MessageChannel();
    const reply = new Promise((resolve) => { ch.port1.onmessage = resolve; });
    try { worker.postMessage({ type: 'wipe' }, [ch.port2]); } catch (e) { return false; }
    return within(reply, 1000);
};

async function wipe() {
    // A worker that does not answer may still write, and so may those the browser was too slow to
    // name or refused to: the origin is not cleared then. The next try counts on this one having
    // unregistered a worker that stayed silent, not on the worker's word. One it could not name
    // keeps its registration, so that the next try finds it and asks.
    const undone = new Set();
    let regs = [];
    // The next version too, while it is installed or waits: it has read the app's cookies as it
    // started, and writes them all back with the next one it is given.
    const asked = new Set();
    const wipeWorkers = async () => {
        const next = regs.flatMap((r) => [r.active, r.waiting, r.installing]).filter((w) => w && !asked.has(w));
        for (const w of next) asked.add(w);
        if ((await Promise.all(next.map(wiped))).includes(false)) undone.add('a worker did not answer');
    };
    try {
        if (!await within(navigator.serviceWorker.getRegistrations().then((r) => { regs = r; }), 1000)) undone.add('the workers were not named');
    } catch (e) { /* no workers here */ }
    await wipeWorkers();
    const gone = await Promise.all(regs.map((r) => within(r.unregister().then((found) => {
        if (!found) throw new Error('not found');
    }), 1000)));
    // Going to this page makes the browser look for a new version, which can have come meanwhile.
    await wipeWorkers();
    // A registration that stays may have a version still starting, which has no name yet. Not while
    // it has one installing: the browser takes them in turn. That one is wiped, and can hold its
    // registration for good, as in WebKit when the page that asked for the update has gone.
    if (regs.some((r, i) => !gone[i] && !asked.has(r.installing))) undone.add('a registration stayed');
    // Bounded as a whole: an app can create caches without end.
    if (!await within((async () => {
        const names = await caches.keys();
        await Promise.all(names.map((n) => caches.delete(n)));
    })(), 2000)) undone.add('caches were not deleted');
    // The browser does not name a version that is still starting, and no later try can ask it once
    // its registration is gone. It hears this as it starts; one that comes to listen only now finds
    // no cookies to read.
    try {
        const ch = new BroadcastChannel('lem-wipe');
        ch.postMessage('wipe');
        ch.close();
    } catch (e) { undone.add('the wipe was not broadcast'); }
    try {
        const dbs = typeof indexedDB.databases === 'function' ? await indexedDB.databases() : [];
        // A deletion blocked by a connection open elsewhere waits; within the bound it counts as
        // not done.
        const done = await Promise.all(dbs.map((db) => within(new Promise((resolve, reject) => {
            const req = indexedDB.deleteDatabase(db.name);
            req.onsuccess = () => resolve();
            req.onerror = () => reject(req.error);
        }), 2000)));
        if (done.includes(false)) undone.add('a database was not deleted');
    } catch (e) { undone.add('the databases were not named'); }
    try { localStorage.clear(); } catch (e) {  }
    try { sessionStorage.clear(); } catch (e) {  }
    try {
        for (const part of document.cookie.split(';')) {
            const name = part.split('=')[0].trim();
            if (name) document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
        }
    } catch (e) {  }
    // Cleared means read back empty; otherwise the dashboard keeps the origin pending and retries.
    const left = undone.size > 0 ? null : await settle((async () => {
        const names = await caches.keys();
        const dbs = typeof indexedDB.databases === 'function' ? await indexedDB.databases() : [];
        return names.length + dbs.length;
    })(), 1000);
    if (left === 0) return true;
    console.error(`clear: ${[...undone].join(', ') || 'the origin did not read back empty'}`);
    return false;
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
