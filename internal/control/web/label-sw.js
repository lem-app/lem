// Spliced in as this file is served; a page whose BUILD differs runs older code.
const BUILD = '__BB_BUILD__';

console.log('[label-sw] booted', BUILD);

// At the top: a worker can only importScripts while it first runs.
importScripts('/__bitbang__/runtime-common.js');

// Spliced in as this file is served: the only origin that may frame anything here. Never derived
// from the first dot.
const CP_ORIGIN = '__LEM_PUBLIC_ORIGIN__';

// Never from a message, and only for an a<core> host under the configured suffix.
const OWN_TAB = '__LEM_OWN_TAB__';
const ORIGIN_SUFFIX = '__LEM_ORIGIN_SUFFIX__';
const TAB_ORIGIN = (() => {
    const host = self.location.hostname.toLowerCase();
    if (OWN_TAB !== 'on' || self.location.protocol !== 'https:') return null;
    if (!/^a[a-z2-7]{20}$/.test(host.slice(0, 21)) || host.slice(21) !== '.' + ORIGIN_SUFFIX.toLowerCase()) return null;
    return `https://t${self.location.host.toLowerCase().slice(1)}`;
})();
const FRAME_ANCESTORS = `frame-ancestors 'self' ${CP_ORIGIN}${TAB_ORIGIN ? ` ${TAB_ORIGIN}` : ''}`;

self.addEventListener('install', () => self.skipWaiting());
// A worker registered at any scope but the origin's root (an app registering label-sw.js at /x/)
// removes itself.
self.addEventListener('activate', (event) => event.waitUntil((async () => {
    if (self.registration.scope !== self.location.origin + '/') {
        await self.registration.unregister();
        return;
    }
    await self.clients.claim();
})()));

const START_PATH = '/__bb/start';
const OPEN_PATH = '/__bb/open';

// Without this, the dashboard's framed /__bb/clear would be an unattributed GET the app could
// answer
// with a forged "cleared". Apps that use these paths are shadowed.
function isReserved(pathname) {
    return pathname === '/__bb' || pathname.startsWith('/__bb/') || pathname.startsWith('/__bitbang__/');
}

let wiped = false;

function forget() {
    wiped = true;
    cookieJar.clear();
    sandboxed.clear();
}

// The clear page's word to the workers it cannot name. Listened for before anything kept is read:
// a worker that comes too late for it finds the cookies gone. Nothing is deleted on it, as it can be
// heard late, when the user has signed in again.
new BroadcastChannel('lem-wipe').onmessage = forget;

// Every write to Cache Storage goes through here, and resolves to whether it was made. None begins
// after a wipe, and the wipe waits for those begun before it: opening a cache makes it anew, and the
// app's cookies would stay in the browser after a sign-out.
const writing = new Set();
function store(cacheName, key, body, options) {
    if (wiped) return Promise.resolve(false);
    const write = caches.open(cacheName)
        .then((cache) => cache.put(key, new Response(body(), options)))
        .then(() => true, () => false)
        .finally(() => writing.delete(write));
    writing.add(write);
    return write;
}

// Every save writes a full snapshot, so writes are chained, each taking its snapshot when its turn
// comes.
// The chain starts behind the load, and the load never overwrites an entry set while it ran. save
// returns
// the write for keepAlive(): an unawaited cache.put is dropped if the worker is terminated first.
function persistedMap(cacheName, key, { revive = (v) => v, forSave = (v) => v, max = Infinity } = {}) {
    const map = new Map();
    const ready = (async () => {
        try {
            const resp = await caches.match(key, { cacheName });
            if (!resp) return;
            const data = await resp.json();
            // A wipe empties the map, and what was still being read must not fill it again.
            if (wiped || !data || typeof data !== 'object') return;
            for (const [k, v] of Object.entries(data).slice(0, max)) {
                if (map.has(k)) continue;
                const entry = revive(v);
                if (entry !== undefined) map.set(k, entry);
            }
        } catch (e) {}
    })();
    function snapshot() {
        const data = {};
        for (const [k, v] of map) {
            const entry = forSave(v);
            if (entry !== undefined) data[k] = entry;
        }
        return JSON.stringify(data);
    }
    let chain = ready;
    function save() {
        chain = chain.then(() => store(cacheName, key, snapshot, { headers: { 'Content-Type': 'application/json' } }));
        return chain;
    }
    return { map, ready, save };
}

// Every sender is a page of this origin and could be app script: trust nothing beyond this one app.

// connection.js sends one at most every 10s; 25s leaves room for a late one while staying well
// under
// Chrome's 5-minute cap on a single event.
const KEEPALIVE_HOLD_MS = 25000;

// Fixed, never taken from a client: a page of this origin must not be able to turn the jar off.
const config = { debug: false, noCookieJar: false };

// Constant, but the shim's broadcast listener filters on it.
const JAR_KEY = 'device';

self.addEventListener('message', async (event) => {
    const type = event.data?.type;
    // Port traffic is not an event: Firefox stops a quiet worker within 45s and the response ends
    // short.
    // Before any await: waitUntil is only accepted while the event is dispatched.
    if (type === 'keepalive') {
        event.waitUntil(new Promise(r => setTimeout(r, KEEPALIVE_HOLD_MS)));
        return;
    }
    // Answered on the page's own port, so it works before a claim has landed.
    if (type === 'get_build') {
        event.ports[0]?.postMessage({ type: 'build', build: BUILD });
        return;
    }
    if (type === 'wipe') {
        // Any page of this origin can send it, which only signs this app out of itself.
        forget();
        keepAlive(event, (async () => {
            await Promise.all(writing);
            for (const name of await caches.keys()) await caches.delete(name);
        })().catch(() => {}).then(() => event.ports?.[0]?.postMessage({ wiped: true })));
        return;
    }
    if (wiped) return;
    if (type === 'claim') {
        // Firefox leaves the connection frame uncontrolled when this worker declined its
        // navigation.
        event.waitUntil(self.clients.claim());
        event.waitUntil(self.clients.matchAll({ type: 'window' }).then((own) =>
            event.ports?.[0]?.postMessage({ controls: own.some((c) => c.id === event.source?.id) })));
        return;
    }
    if (type === 'started') {
        // Only after the connection frame accepted an init, never on the navigation to /__bb/start.
        const id = event.source?.id;
        if (typeof id === 'string') keepAlive(event, startSweep(id).then(noteAlive));
        return;
    }
    if (type === 'documents') {
        keepAlive(event, noteDocuments(event.source?.id, event.data));
        return;
    }
    if (type === 'alive') {
        keepAlive(event, sweepKept.then(noteAlive));
        return;
    }
    if (type === 'get_cookies') {
        const port = event.ports?.[0];
        if (!port) return;
        const settled = await swept;
        const path = String(event.data.path || '/').split('?')[0];
        port.postMessage({ cookies: config.noCookieJar || !settled ? '' : (getCookieHeader(path) || '') });
        return;
    }
    if (type === 'cookie_write') {
        if (typeof event.data.value !== 'string') return;
        await swept;
        keepAlive(event, storeCookies(event.data.value));
    }
});

// CONSUMED_REPORT_BYTES must stay well under the half window (512 KiB) connection.js returns at a
// time.
// BUFFERED_BODY_PIECE also slices bodies read whole where there is no Request.body (Firefox).
const CONSUMED_REPORT_BYTES = 64 * 1024;
const BUFFERED_BODY_PIECE = 256 * 1024;

// HttpOnly keeps a cookie out of the mirror, not out of app script's reach; what reaches a page
// goes through jsonForScript.
const {
    map: cookieJar, ready: cookieJarReady, save: saveCookieJar,
} = persistedMap('bitbang-cookies', '/__bitbang__/cookie-jar', {
    revive: reviveCookies,
    forSave: unexpiredCookies,
});

// Whether the jar holds what it should: read, and rid of the last browser session's cookies. Awaited
// before a request is sent, so that none carries a cookie the sweep is about to drop, and the sweep
// drops none that an answer sets. False when a sweep failed or took too long: nothing of the app is
// sent then, until a start page's sweep works.
let swept;
// Whether what the last sweep dropped is gone from the disk too. Until it is, the browser is not
// noted as alive, and the next start page sweeps again.
let sweepKept;
let sweeps = Promise.resolve();
// Until a sweep of this worker's works: the browser stops an idle worker, and the one before it may
// have failed to.
let sweepOwed = true;
let unsaved = false;

// A session cookie never expires, so without a bound the jar only grows. The oldest go first.
const MAX_JAR_COOKIES = 500;

function pruneCookieJar() {
    const jar = cookieJar.get(JAR_KEY);
    if (!jar || jar.length <= MAX_JAR_COOKIES) return false;
    jar.splice(0, jar.length - MAX_JAR_COOKIES);
    return true;
}

// Only when a frame or this worker starts and none has been alive for a while, never on a page going away:
// a reload would otherwise log people out.
function dropSessionCookies() {
    let changed = false;
    for (const [key, cookies] of [...cookieJar]) {
        const keep = cookies.filter(c => c.expires !== null);
        if (keep.length === cookies.length) continue;
        changed = true;
        if (keep.length > 0) {
            cookieJar.set(key, keep);
        } else {
            cookieJar.delete(key);
        }
    }
    return changed;
}

// Normalized, not trusted: a corrupt or old-shape entry would throw inside the response handler and
// hang
// the fetch, breaking cookies until site data is cleared.
function reviveCookies(cookies) {
    if (!Array.isArray(cookies)) return undefined;
    const clean = [];
    for (const c of cookies) {
        if (!c || typeof c.name !== 'string' || typeof c.value !== 'string') continue;
        clean.push({
            name: c.name,
            value: c.value,
            path: typeof c.path === 'string' && c.path ? c.path : '/',
            expires: typeof c.expires === 'number' ? c.expires : null,
            httpOnly: !!c.httpOnly,
        });
    }
    // Dropped on the way in too, or an expired cookie is resurrected on restart.
    return unexpiredCookies(clean);
}

function unexpiredCookies(cookies) {
    const now = Date.now();
    const valid = cookies.filter(c => c.expires === null || c.expires > now);
    return valid.length > 0 ? valid : undefined;
}

// Chrome terminates an idle worker about 30s after the last event; an unawaited cache.put may never
// run.
function keepAlive(event, promise) {
    try {
        if (typeof event?.waitUntil === 'function') event.waitUntil(promise);
    } catch (e) {
        // waitUntil throws once the event is no longer active; the write is in flight either way.
    }
    return promise;
}

// The browsers' 400-day ceiling: never more permissive than the browser. Also contains servers that
// send
// an absolute timestamp as Max-Age, which would otherwise land decades out.
const MAX_COOKIE_LIFETIME_MS = 400 * 24 * 60 * 60 * 1000;

function parseCookie(setCookieStr) {
    const parts = setCookieStr.split(';').map(p => p.trim());
    const [nameValue, ...attrs] = parts;
    const eqIdx = nameValue.indexOf('=');
    if (eqIdx < 0) return null;

    const cookie = {
        name: nameValue.substring(0, eqIdx),
        value: nameValue.substring(eqIdx + 1),
        // Deliberately not RFC 6265's default-path (there is no request path here): "/" over-shares
        // within this
        // one origin. Correcting it narrows scope and can break apps that work; retest every
        // proxied app if you do.
        path: '/',
        expires: null,
        httpOnly: false,
    };

    for (const attr of attrs) {
        // Split on the first '=' only: an attribute value can contain '='.
        const eq = attr.indexOf('=');
        const k = (eq < 0 ? attr : attr.slice(0, eq)).trim();
        const v = eq < 0 ? undefined : attr.slice(eq + 1).trim();
        const kl = k.toLowerCase();
        if (kl === 'path') {
            cookie.path = v || '/';
        } else if (kl === 'max-age') {
            const sec = parseInt(v, 10);
            if (!isNaN(sec)) cookie.expires = Date.now() + sec * 1000;
        } else if (kl === 'expires' && cookie.expires === null) {
            const d = new Date(v);
            if (!isNaN(d.getTime())) cookie.expires = d.getTime();
        } else if (kl === 'httponly') {
            cookie.httpOnly = true;
        }
    }

    // After the attribute loop, so it covers both Max-Age and Expires.
    if (cookie.expires !== null) {
        const ceiling = Date.now() + MAX_COOKIE_LIFETIME_MS;
        if (cookie.expires > ceiling) cookie.expires = ceiling;
    }
    return cookie;
}

// HttpOnly cookies live only in the jar and are never mirrored: the browser ignores HttpOnly on a
// document.cookie write, so mirroring would make a session token readable by XSS.
function isMirrorable(cookie) {
    return !cookie.httpOnly;
}

// The expiry goes with each: without it every mirrored cookie becomes a session one.
function mirrorStrings() {
    const now = Date.now();
    return (cookieJar.get(JAR_KEY) || [])
        .filter(c => (c.expires === null || c.expires > now) && isMirrorable(c))
        .map(c => c.name + '=' + c.value + ';path=' + c.path
            + (c.expires !== null ? ';expires=' + new Date(c.expires).toUTCString() : ''));
}

// JSON.stringify alone is not safe in an inline <script>: a cookie value containing "</script>"
// would end
// the tag and inject markup into every later page. Escaping < closes </script and <!--; U+2028 and
// U+2029
// are line terminators in JS source.
function jsonForScript(value) {
    return JSON.stringify(value)
        .replace(/</g, '\\u003c')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
}

function storeCookies(setCookieHeaders) {
    if (wiped || !setCookieHeaders) return Promise.resolve();
    const headers = Array.isArray(setCookieHeaders) ? setCookieHeaders : [setCookieHeaders];

    if (!cookieJar.has(JAR_KEY)) cookieJar.set(JAR_KEY, []);
    const jar = cookieJar.get(JAR_KEY);

    for (const h of headers) {
        const cookie = parseCookie(h);
        if (!cookie) continue;

        const idx = jar.findIndex(c => c.name === cookie.name && c.path === cookie.path);
        if (idx !== -1) jar.splice(idx, 1);

        if (cookie.value === '' || cookie.value === '""') continue;
        if (cookie.expires !== null && cookie.expires <= Date.now()) continue;

        jar.push(cookie);
    }

    pruneCookieJar();
    return saveCookieJar();
}

function getCookieHeader(requestPath) {
    const jar = cookieJar.get(JAR_KEY);
    if (!jar || jar.length === 0) return null;

    const now = Date.now();
    const valid = jar.filter(c => {
        if (c.expires !== null && c.expires <= now) return false;
        if (!requestPath.startsWith(c.path)) return false;
        if (!c.path.endsWith('/')) {
            const remainder = requestPath.substring(c.path.length);
            if (remainder !== '' && !remainder.startsWith('/')) return false;
        }
        return true;
    });

    let pruned = false;
    for (let i = jar.length - 1; i >= 0; i--) {
        if (jar[i].expires !== null && jar[i].expires <= now) {
            jar.splice(i, 1);
            pruned = true;
        }
    }
    if (pruned) saveCookieJar();

    if (valid.length === 0) return null;
    valid.sort((a, b) => b.path.length - a.path.length);
    return valid.map(c => `${c.name}=${c.value}`).join('; ');
}

const FRAME_DESTINATIONS = new Set(['iframe', 'frame', 'object', 'embed']);

self.addEventListener('fetch', (event) => {
    const req = event.request;
    const url = new URL(req.url);
    if (url.origin !== self.location.origin) return;

    // Top level: never the app with this jar, but the control plane's own page for it, asked for at
    // one path that names nothing of the app: the address would otherwise reach the host in the
    // request line. That page moves on to the app's own tab, or is the refusal page.
    if (req.mode === 'navigate' && req.destination === 'document' && !isReserved(url.pathname)) {
        event.respondWith(req.method === 'GET' ? fetch(OPEN_PATH, { referrerPolicy: 'no-referrer' })
            : new Response('Lem: this page can only be opened from its own app.',
                { status: 403, headers: { 'Content-Type': 'text/plain; charset=utf-8',
                    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'" } }));
        return;
    }

    // Left to the browser: its fetch carries Sec-Fetch-Dest: iframe, which entry pages require; a
    // worker's
    // fetch(req) would carry empty and be refused.
    if (isReserved(url.pathname)) return;

    if (wiped) {
        event.respondWith(new Response('Lem: signed out', { status: 503 }));
        return;
    }

    if (req.mode === 'navigate' && FRAME_DESTINATIONS.has(req.destination)) {
        event.respondWith(attributable(event).then((ok) => {
            if (ok) return proxyToDevice(event, true);
            // Unattributed is GET only, with no cookies and no Origin.
            if (req.method === 'GET') return proxyToDevice(event, false);
            console.warn('[label-sw] refused a navigation from outside this origin:', url.pathname);
            return new Response('Lem: this page can only be opened from its own app.',
                { status: 403, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
        }));
        return;
    }

    // Its client is a page of this origin: another site's request is handled by that site's worker.
    event.respondWith(proxyToDevice(event, true));
});

// Any page that knows the label can navigate a frame here, and frame-ancestors stops only the
// rendering,
// after the request has gone. A foreign clientId means the referrer is not consulted; a referrer
// counts only
// if it names a window this worker controls, never a sandboxed (opaque-origin) document it served.
async function attributable(event) {
    const req = event.request;
    if (event.clientId) {
        const c = await self.clients.get(event.clientId);
        return !!c;
    }
    if (!req.referrer) return false;
    let ref;
    try { ref = new URL(req.referrer); } catch { return false; }
    if (ref.origin !== self.location.origin) return false;
    ref.hash = '';
    await sandboxedReady;
    if (sandboxed.has(ref.href)) return false;
    const windows = await self.clients.matchAll({ type: 'window' });
    return windows.some((c) => {
        try {
            const u = new URL(c.url);
            u.hash = '';
            return u.href === ref.href;
        } catch { return false; }
    });
}

// Kept with the jar, so a worker restart between serving and the request keeps it.
const {
    map: sandboxed, ready: sandboxedReady, save: saveSandboxed,
} = persistedMap('bitbang-cookies', '/__bitbang__/sandboxed');
const MAX_SANDBOXED = 500;

function opaqueSandbox(headers) {
    for (const k of Object.keys(headers || {})) {
        if (k.toLowerCase() !== 'content-security-policy') continue;
        const value = Array.isArray(headers[k]) ? headers[k].join(', ') : String(headers[k]);
        for (const policy of value.split(',')) {
            for (const d of policy.split(';')) {
                const parts = d.trim().toLowerCase().split(/\s+/);
                if (parts[0] === 'sandbox' && !parts.includes('allow-same-origin')) return true;
            }
        }
    }
    return false;
}

function rememberSandboxed(event, url) {
    const u = new URL(url);
    u.hash = '';
    sandboxed.delete(u.href);
    sandboxed.set(u.href, Date.now());
    while (sandboxed.size > MAX_SANDBOXED) sandboxed.delete(sandboxed.keys().next().value);
    keepAlive(event, saveSandboxed());
}

// The last tab closing is measured, not inferred: a reload, or a reopen within SESSION_GAP_MS,
// keeps session cookies.
const SESSION_GAP_MS = 5 * 60 * 1000;
const ALIVE_CACHE = 'bitbang-cookies';
const ALIVE_KEY = '/__bitbang__/alive';
const ALIVE_FRAMES = 'Lem-Frames';

async function startPages() {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    return all.filter((c) => new URL(c.url).pathname === START_PATH).map((c) => c.id);
}

// With the start pages open then: one of them still open is the same browser session, however long
// the computer slept.
async function noteAlive(kept) {
    if (!kept) return;
    const frames = await startPages();
    await store(ALIVE_CACHE, ALIVE_KEY, () => String(Date.now()), { headers: { [ALIVE_FRAMES]: frames.join(' ') } });
}

async function lastAlive() {
    try {
        const r = await caches.match(ALIVE_KEY, { cacheName: ALIVE_CACHE });
        if (r) return { at: Number(await r.text()) || 0, frames: (r.headers.get(ALIVE_FRAMES) ?? '').split(' ') };
    } catch {}
    return { at: 0, frames: [] };
}

const SWEEP_WAIT_MS = 10_000;

function startSweep(clientId) {
    swept = sweeps.then(async () => {
        let timer;
        const slow = new Promise((resolve) => { timer = setTimeout(resolve, SWEEP_WAIT_MS, null); });
        const due = await Promise.race([sweepDue(clientId).catch(() => null), slow]);
        clearTimeout(timer);
        if (due) unsaved = dropSessionCookies() || unsaved;
        sweepOwed = due === null;
        return !sweepOwed;
    });
    sweeps = swept;
    sweepKept = swept.then(async (ok) => {
        if (!unsaved) return ok;
        unsaved = !(await saveCookieJar());
        sweepOwed ||= unsaved;
        return ok && !unsaved;
    });
    return sweepKept;
}

async function sweepDue(clientId) {
    await cookieJarReady;
    const others = (await startPages()).filter((id) => id !== clientId);
    const { at, frames } = await lastAlive();
    if (Date.now() - at <= SESSION_GAP_MS) return false;
    return others.length === 0 || (sweepOwed && !others.some((id) => frames.includes(id)));
}

startSweep(null);

// The documents in each connection frame, by client ID, as the frame last said: each takes its ID
// from the preamble, and the frame reads it there. A page can give itself another document's ID, but only a frame of this origin is
// ever chosen, and an ID two frames name is nobody's.
// Kept with the jar: the browser stops an idle worker, and one that started again would send a busy
// tab's requests over the tab that answers. A worker stopped before a write lands forgets that one.
// App script can write there too, which can only move this app's requests between this user's own
// tabs. The number of the word is not kept, so whatever is read gives way to a frame's next word.
const MAX_FRAMES = 100;
const MAX_DOCUMENTS = 500;
const MAX_ID = 100;
const keptIds = (ids) => (Array.isArray(ids) && ids.length <= MAX_DOCUMENTS
    && ids.every((id) => typeof id === 'string' && id.length <= MAX_ID) ? ids : undefined);
const {
    map: documents, ready: documentsReady, save: saveDocuments,
} = persistedMap('bitbang-cookies', '/__bitbang__/documents', {
    revive: (v) => keptIds(v) && { nth: undefined, ids: new Set(v) },
    forSave: ({ ids }) => keptIds([...ids]),
    max: MAX_FRAMES,
});

// Documents given an ID that no frame has named yet. The preamble has the frame name it before the
// page's own script runs, but a preload can come sooner. After this long the request goes as one of
// a document with no ID does, and so do the document's later ones: its preamble did not run.
const CLAIM_WAIT_MS = 1000;
const MAX_UNCLAIMED = 500;
const unclaimed = new Map();

function expectClaim(id) {
    const claim = { timer: null };
    claim.named = new Promise((resolve) => { claim.resolve = resolve; });
    unclaimed.set(id, claim);
    if (unclaimed.size > MAX_UNCLAIMED) unclaimed.delete(unclaimed.keys().next().value);
}

function claimed(id) {
    const claim = unclaimed.get(id);
    if (!claim) return null;
    claim.timer ??= setTimeout(claim.resolve, CLAIM_WAIT_MS);
    return claim.named;
}

function noteDocuments(frameId, word) {
    const ids = word?.documents;
    if (typeof frameId !== 'string' || !Array.isArray(ids)) return;
    // An answer from before a page came would take that page's requests from its own tab.
    // App script can still claim the highest number there is, and hold its frame's list until the
    // worker starts again: that moves this app's own requests between this user's own tabs.
    const nth = Number.isSafeInteger(word.nth) ? word.nth : undefined;
    const last = documents.get(frameId);
    if (nth < last?.nth) return;
    documents.set(frameId, { nth, ids: new Set(ids) });
    for (const id of ids) {
        unclaimed.get(id)?.resolve();
        unclaimed.delete(id);
    }
    if (last?.ids.size !== ids.length || !ids.every((id) => last.ids.has(id))) return saveDocuments();
}

function ownerOf(id, frames) {
    const named = id ? frames.filter((c) => documents.get(c.id)?.ids.has(id)) : [];
    return named.length === 1 ? named[0] : null;
}

const STATE_WAIT_MS = 300;
const CONNECTED_WAIT_MS = 10000;

// A tab's requests go over its own connection: over another tab's they would end when that one
// closes, and the focus does not tell the tabs apart.
async function pickConnection(clientId) {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const frames = all.filter(c => {
        try { return new URL(c.url).pathname === START_PATH; } catch { return false; }
    });
    await documentsReady;
    const gone = [...documents.keys()].filter((id) => !frames.some((c) => c.id === id));
    for (const id of gone) documents.delete(id);
    if (gone.length > 0) saveDocuments();
    if (frames.length === 0) return null;
    if (frames.length === 1) return frames[0];
    await claimed(clientId);
    const states = frames.map(() => ({}));
    const ask = () => within(Promise.all(frames.map(async (c, i) => { states[i] = await askState(c); })), STATE_WAIT_MS);
    const connected = () => states.some((s) => s.connected);
    await ask();
    const own = ownerOf(clientId, frames);
    // Silence is a busy page, not a lost connection: only its own word sends a request elsewhere,
    // and only to a tab that is connected. Its own holds the request until it is.
    if (own && (states[frames.indexOf(own)].connected !== false || !connected())) return own;
    // A silent frame may be one still starting, which does not listen yet: a request sent to it is
    // lost, and so was the question.
    for (let waited = STATE_WAIT_MS; waited < CONNECTED_WAIT_MS; waited += STATE_WAIT_MS) {
        if (connected() || states.every((s) => s.connected === false)) break;
        await ask();
    }
    const rank = (c, connected) => (connected ? 4 : 0) + (c.focused ? 2 : 0)
        + (c.visibilityState === 'visible' ? 1 : 0);
    let best = null, bestRank = -1;
    frames.forEach((c, i) => {
        const r = rank(c, states[i].connected);
        if (r > bestRank) { best = c; bestRank = r; }
    });
    return best;
}

function within(promise, ms) {
    return Promise.race([promise, new Promise((resolve) => { setTimeout(resolve, ms); })]);
}

// Never settles for a frame that gives no answer.
function askState(client) {
    return new Promise((resolve) => {
        const ch = new MessageChannel();
        ch.port1.onmessage = (e) => {
            noteDocuments(client.id, e.data);
            resolve({ connected: !!e.data?.connected });
        };
        try {
            client.postMessage({ type: 'connection_state' }, [ch.port2]);
        } catch {
            resolve({});
        }
    });
}

// The app's own framing rules would blank it here, so they are replaced by this origin's ancestors.
// The rest of the app's CSP stands, so its XSS defences do.
function reframe(headers, admit) {
    for (const k of Object.keys(headers)) {
        const kl = k.toLowerCase();
        if (kl === 'x-frame-options') {
            delete headers[k];
        } else if (kl === 'content-security-policy') {
            const value = Array.isArray(headers[k]) ? headers[k].join(', ') : String(headers[k]);
            const policies = value.split(',').map((p) => p.split(';').map(d => d.trim())
                .filter(d => d && !/^frame-ancestors\b/i.test(d))).filter((p) => p.length > 0);
            const out = policies.map((p) => admit ? admitShim(p, admit) : p).map((p) => p.join('; '));
            if (out.length) headers[k] = out.join(', ');
            else delete headers[k];
        }
    }
    return [FRAME_ANCESTORS];
}

// Nothing of the app's own is widened. No hash where inline script is already allowed without
// hashes or
// nonces: adding one would switch 'unsafe-inline' off. 'strict-dynamic' without a nonce ignores
// host
// sources, so the shim then does not load.
function admitShim(directives, admit) {
    const idx = ['script-src-elem', 'script-src', 'default-src']
        .map((name) => directives.findIndex((d) => d.toLowerCase().split(/\s+/)[0] === name))
        .find((i) => i >= 0);
    if (idx === undefined) return directives;
    const parts = directives[idx].split(/\s+/);
    const name = parts[0];
    let sources = parts.slice(1).filter((s) => s.toLowerCase() !== "'none'");
    const lower = sources.map((s) => s.toLowerCase());
    if (admit.nonce && lower.includes(`'nonce-${admit.nonce}'`)) return directives;
    const hasHashOrNonce = lower.some((s) => s.startsWith("'nonce-") || s.startsWith("'sha"));
    if (!(lower.includes("'unsafe-inline'") && !hasHashOrNonce)) sources.push(`'${admit.hash}'`);
    sources = sources.concat(admit.urls);
    const out = directives.slice();
    out[idx] = [name, ...sources].join(' ');
    return out;
}

// Plain base64 only: it is written into an attribute.
function appNonce(headers) {
    for (const k of Object.keys(headers)) {
        if (k.toLowerCase() !== 'content-security-policy') continue;
        const value = Array.isArray(headers[k]) ? headers[k].join(', ') : String(headers[k]);
        const m = /'nonce-([A-Za-z0-9+/_=-]{1,128})'/.exec(value);
        if (m) return m[1];
    }
    return null;
}

// Another origin gets the new-tab page instead of a redirect: frame-src 'self' would refuse it
// anyway.
function locationRule(headers, upstream) {
    const key = Object.keys(headers).find((k) => k.toLowerCase() === 'location');
    if (key === undefined) return { external: null };
    const value = String(Array.isArray(headers[key]) ? headers[key][0] : headers[key]);
    let u;
    try { u = new URL(value, self.location.origin + '/'); } catch { return { external: null }; }
    if (u.origin === self.location.origin) return { external: null };
    if (typeof upstream === 'string' && u.origin === upstream) {
        headers[key] = u.pathname + u.search + u.hash;
        return { external: null };
    }
    return { external: value };
}

function escapeHTML(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

// No script; the link only for http(s).
function newTabPage(target) {
    let link = '';
    try {
        const u = new URL(target);
        if (u.protocol === 'https:' || u.protocol === 'http:') {
            link = `<p><a href="${escapeHTML(u.href)}" target="_blank" rel="noopener noreferrer">Open ${escapeHTML(u.origin)} in a new tab</a></p>`;
        }
    } catch {  }
    return ownPage('Leaving the app', '<p>The app sent you to another site, which cannot open inside Lem:</p>'
        + `<p><code>${escapeHTML(target)}</code></p>` + link);
}

function ownPage(title, html, { status = 200, style = '' } = {}) {
    return new Response(`<!DOCTYPE html><meta charset="utf-8"><title>${title}</title>${style && `<style>${style}</style>`}${html}`, {
        status,
        headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Security-Policy': `default-src 'none'; ${style && "style-src 'unsafe-inline'; "}${FRAME_ANCESTORS}`,
            'Referrer-Policy': 'no-referrer',
            'Origin-Agent-Cluster': '?1',
        },
    });
}

async function sha256Base64(text) {
    const h = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
    let bin = '';
    for (const b of h) bin += String.fromCharCode(b);
    return btoa(bin);
}

async function proxyToDevice(event, attributed) {
    const request = event.request;
    const url = new URL(request.url);
    const devicePath = url.pathname;

    // includeUncontrolled: Chrome may drop control after idle while the page is still alive.
    const connection = await pickConnection(event.clientId);
    if (config.debug) console.log(`[label-sw] ${request.method} ${devicePath} -> connection: ${!!connection}`);
    if (!connection) {
        console.warn('[label-sw] no connection frame');
        return new Response('Lem: no connection', { status: 503 });
    }

    if (attributed && !(await swept)) {
        return ownPage('Not sent', '<meta name="lem-not-sent">'
            + '<p>The cookies of the last browser session could not be cleared, so nothing was sent to the app.</p>'
            + '<p>Press Reload to try again.</p>', {
            status: 503,
            // Below the pane's own Reload.
            style: 'body{margin:8rem auto 0;max-width:26rem;padding:0 1rem;font:1rem system-ui;text-align:center}',
        });
    }

    const channel = new MessageChannel();
    const port = channel.port1;
    const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
    const bufferedBody = hasBody ? await readUnstreamableBody(request) : null;

    const contentLength = bufferedBody !== null ? bufferedBody.byteLength : parseInt(
        request.headers.get('content-length') ||
        request.headers.get('x-file-size') ||
        '0', 10
    );

    connection.postMessage({
        type: 'proxy_request',
        url: url.origin + devicePath + url.search,
        method: request.method,
        headers: await deviceRequestHeaders(request, devicePath, attributed),
        hasBody,
        contentLength,
        attributed,
    }, [channel.port2]);

    const upload = new UploadCredit();

    // On the port before the body is sent, so an answer during the upload (a 413, a reset) is acted
    // on.
    const response = new Promise((resolve) => {
        const body = new PulledBody(port);
        let resolved = false;
        let timeout = null;
        // Told to the connection frame, which may still hold the request in its queue: a request
        // nobody waits for must not take a stream there.
        const giveUp = (answer) => {
            if (resolved) return;
            resolved = true;
            clearTimeout(timeout);
            upload.stop();
            port.postMessage({ type: 'proxy_cancel' });
            resolve(answer);
        };
        const deadline = (ms = 30000) => {
            clearTimeout(timeout);
            if (!hasBody) timeout = setTimeout(() => giveUp(new Response('Lem: request timeout', { status: 504 })), ms);
        };
        deadline();
        request.signal?.addEventListener('abort', () => giveUp(Response.error()), { once: true });

        port.onmessage = async (msg) => {
            const { type, status, headers, data, message, upstream } = msg.data;
            if (type === 'upload_credit') {
                upload.raise(msg.data.max);
            } else if (type === 'proxy_queued') {
                // Waiting its turn in the connection frame: the 30 s count from its start. The wait
                // itself has a bound of its own, or an app holding every stream open would keep
                // its later requests, and this worker, waiting for good.
                if (!resolved) deadline(QUEUED_FOR);
            } else if (type === 'proxy_begun') {
                if (!resolved) deadline();
            } else if (type === 'proxy_headers') {
                clearTimeout(timeout);
                resolved = true;
                // Only from an attributed response: an unattributed one must not plant cookies in
                // this app's jar. None after a wipe: the page would be given them too.
                if (!wiped && !config.noCookieJar && attributed) keepSetCookies(event, headers);
                else dropSetCookies(headers);

                const { external } = locationRule(headers, upstream);
                if (external !== null && request.mode === 'navigate') {
                    body.cancelQuietly();
                    resolve(newTabPage(external));
                    return;
                }

                // Attachments get no preamble: a saved .html would otherwise come out with our
                // script tags in it.
                const ct = headers?.['Content-Type'] || headers?.['content-type'] || '';
                const disposition = headers?.['Content-Disposition']
                    || headers?.['content-disposition'] || '';
                const isAttachment = /^\s*attachment\b/i.test(disposition);
                const isNav = !isAttachment && request.mode === 'navigate';
                const sealed = isNav && opaqueSandbox(headers);
                if (sealed) rememberSandboxed(event, request.url);
                const html = ct.includes('text/html') && isNav;
                const nonce = html ? appNonce(headers) : null;
                // A sealed document's ID could not be read.
                const id = html && attributed && !sealed ? event.resultingClientId : '';
                if (id) expectClaim(id);
                const script = html ? preambleScript(attributed, id) : '';
                const preamble = html ? pagePreamble(nonce, script) : null;
                const admit = html ? {
                    nonce,
                    hash: 'sha256-' + await sha256Base64(script),
                    urls: SHIM_SCRIPTS.map((p) => self.location.origin + p),
                } : null;
                if (html && hasHeader(headers, 'cross-origin-embedder-policy')) {
                    console.warn('[label-sw] app wants cross-origin isolation, which Lem does not support');
                }

                const nullBodyStatus = (status === 204 || status === 304 || request.method === 'HEAD');
                const encoding = nullBodyStatus ? null : takeContentEncoding(headers);
                const stream = encoding
                    ? prepend(decoded(body.stream(null), encoding), preamble)
                    : body.stream(preamble);
                const outHeaders = deviceResponseHeaders(headers, isNav, admit);
                // A document sandboxed without allow-same-origin can, on Firefox, trim its referrer
                // to the bare origin
                // and be attributed; form-action 'none' keeps it to GET. An added policy only
                // restricts.
                if (sealed) outHeaders.append('Content-Security-Policy', "form-action 'none'");
                resolve(new Response(nullBodyStatus ? null : stream, { status, headers: outHeaders }));
            } else if (type === 'proxy_chunk') {
                body.push(data);
            } else if (type === 'proxy_end') {
                body.end();
            } else if (type === 'proxy_error') {
                clearTimeout(timeout);
                upload.stop();
                body.fail(message);
                if (!resolved) resolve(new Response(`Lem: ${message}`, { status: 500 }));
            }
        };
    });

    if (hasBody) await sendBody(request, bufferedBody, port, upload);
    return response;
}

// Firefox has no Request.body: without buffering, the body was silently never sent.
async function readUnstreamableBody(request) {
    if (request.body) return null;
    try {
        return new Uint8Array(await request.arrayBuffer());
    } catch (e) {
        // An empty body rather than leaving the page waiting forever.
        return new Uint8Array(0);
    }
}

// The browser's Cookie header is never this app's: the jar's go instead, and only when attributed.
async function deviceRequestHeaders(request, devicePath, attributed) {
    const headers = Object.fromEntries(request.headers);
    delete headers['cookie'];
    delete headers['origin'];
    delete headers['referer'];
    // The browser keeps its own Accept-Encoding from a worker, so without this the app sends its
    // answers uncompressed, several times the bytes over a slow link. Only what
    // takeContentEncoding decodes is offered.
    for (const k of Object.keys(headers)) {
        if (k.toLowerCase() === 'accept-encoding') delete headers[k];
    }
    // A range counts identity bytes: a compressed 206 would not match its Content-Range.
    if (Object.keys(headers).some((k) => k.toLowerCase() === 'range')) headers['accept-encoding'] = 'identity';
    else if (typeof DecompressionStream === 'function') headers['accept-encoding'] = DECODED_ENCODINGS.join(', ');
    if (!config.noCookieJar && attributed) {
        const cookies = getCookieHeader(devicePath);
        if (cookies) headers['cookie'] = cookies;
    }
    try {
        if (attributed && request.referrer && new URL(request.referrer).origin === self.location.origin) {
            headers['referer'] = request.referrer;
        }
    } catch {  }
    return headers;
}

// Without the credit the whole body was read at once and queued in the page.
class UploadCredit {
    constructor() {
        this.allowed = UPLOAD_CREDIT;
        this.sent = 0;
        this.waiter = null;
        this.stopped = false;
        this.reader = null;
    }

    raise(max) {
        if (max <= this.allowed) return;
        this.allowed = max;
        this.wake();
    }

    stop() {
        this.stopped = true;
        this.wake();
        this.reader?.cancel().catch(() => {});
    }

    wake() {
        const w = this.waiter;
        this.waiter = null;
        w?.();
    }

    async take(bytes) {
        while (!this.stopped && this.sent >= this.allowed) {
            await new Promise((r) => { this.waiter = r; });
        }
        if (this.stopped) return false;
        this.sent += bytes;
        return true;
    }
}

async function sendBody(request, bufferedBody, port, upload) {
    const post = async (piece) => {
        if (!(await upload.take(piece.byteLength))) return false;
        port.postMessage({ type: 'upload_chunk', data: piece }, [piece.buffer]);
        return true;
    };
    if (bufferedBody !== null) {
        // Already in memory, but sliced to keep connection.js on the same credit as a streamed
        // body.
        // Copies, since each is transferred.
        for (let off = 0; off < bufferedBody.byteLength; off += BUFFERED_BODY_PIECE) {
            if (!(await post(bufferedBody.slice(off, off + BUFFERED_BODY_PIECE)))) break;
        }
    } else if (request.body) {
        const reader = request.body.getReader();
        upload.reader = reader;
        try {
            // WebKit can hand a Blob body over as one chunk: cut it to the credit's pieces, or it
            // bypasses the credit
            // and connection.js gives up.
            read: while (!upload.stopped) {
                const { done, value } = await reader.read();
                if (done) break;
                if (value.byteLength <= BUFFERED_BODY_PIECE) {
                    if (!(await post(value))) break;
                    continue;
                }
                for (let off = 0; off < value.byteLength; off += BUFFERED_BODY_PIECE) {
                    if (!(await post(value.slice(off, off + BUFFERED_BODY_PIECE)))) break read;
                }
            }
        } catch (e) {
        } finally {
            try { reader.releaseLock(); } catch (e) {}
        }
    }
    if (!upload.stopped) port.postMessage({ type: 'upload_end' });
}

function dropSetCookies(headers) {
    for (const k of Object.keys(headers || {})) {
        if (k.toLowerCase() === 'set-cookie') delete headers[k];
    }
}

function hasHeader(headers, name) {
    return Object.keys(headers || {}).some((k) => k.toLowerCase() === name);
}

function keepSetCookies(event, headers) {
    const setCookie = headers?.['Set-Cookie'] || headers?.['set-cookie'];
    if (!setCookie) return;
    // The worker can be terminated the moment this response is done streaming.
    keepAlive(event, storeCookies(setCookie));
    // A custom header so device-shim syncs document.cookie before the app's handler runs; JSON so
    // values survive
    // comma joins. Domain= is stripped so the cookie scopes to this label instead of being refused
    // or set for a parent.
    const stripCookieAttrs = (s) => s.split(';')
        .map(p => p.trim())
        .filter(p => !p.toLowerCase().startsWith('domain='))
        .join('; ');
    const isHttpOnlyHeader = (s) => s.split(';').slice(1)
        .some(p => p.trim().toLowerCase() === 'httponly');
    const list = (Array.isArray(setCookie) ? setCookie : [setCookie])
        .filter(s => !isHttpOnlyHeader(s))
        .map(stripCookieAttrs);
    if (list.length > 0) {
        headers['X-BB-Set-Cookie'] = JSON.stringify(list);
    }
    // Harmless only because the shim writes broadcasts to the native setter, never the forwarding
    // one:
    // otherwise every cookie loses its expiry.
    const bc = new BroadcastChannel('bitbang-cookies');
    bc.postMessage({ jarKey: JAR_KEY, cookies: mirrorStrings() });
    bc.close();
    delete headers['Set-Cookie'];
    delete headers['set-cookie'];
}

// The shims replace XMLHttpRequest, popups and WebSocket, so they must precede the page's own
// script.
// An unattributed document mirrors no cookies.
const SHIM_SCRIPTS = ['/__bitbang__/device-shim.js', '/__bitbang__/ws-shim.js'];

// The document's ID, and a word to the connection frame above it, which reads it (app-frame.js): an
// event, as it is handled before the next line of the page runs.
function claimScript(id) {
    if (!id) return '';
    return `try{Object.defineProperty(window,'__bbClient',{value:${jsonForScript(id)}});`
        + `for(let w=parent;w!==w.parent;w=w.parent)if(w.location.pathname===${jsonForScript(START_PATH)})`
        + `{w.dispatchEvent(new Event('bb-document'));break}}catch{}`;
}

function preambleScript(attributed, id) {
    const cookieSync = config.noCookieJar || !attributed ? [] : mirrorStrings();
    return `window.__bbJarKey=${jsonForScript(JAR_KEY)};window.__bbDebug=false;window.__bbCookies=${jsonForScript(cookieSync)};${claimScript(id)}`;
}

// The shims come from the network, which is the control plane: with no referrer, so the app
// page's own path and query, which the documents' same-origin policy would name, never reach it.
function pagePreamble(nonce, script) {
    const n = nonce ? ` nonce="${nonce}"` : '';
    return '<!DOCTYPE html>'
        + `<script${n}>${script}</script>`
        + '<script src="/__bitbang__/device-shim.js" referrerpolicy="no-referrer"' + n + '></script>'
        + '<script src="/__bitbang__/ws-shim.js" referrerpolicy="no-referrer"' + n + '></script>';
}

// The browser never decodes a Response built here, so the page would get the compressed bytes:
// decompress
// here. With no DecompressionStream for the encoding, it passes as it is.
const DECODED_ENCODINGS = ['gzip', 'deflate'];
// The longest a request waits in the connection frame's queue before it is answered 504.
const QUEUED_FOR = 5 * 60 * 1000;

// An empty body marked as compressed is an empty body: DecompressionStream would fail on it.
function decoded(stream, encoding) {
    const reader = stream.getReader();
    let out = null;
    return new ReadableStream({
        async pull(controller) {
            if (out === null) {
                const first = await reader.read();
                if (first.done) {
                    controller.close();
                    return;
                }
                const ds = new DecompressionStream(encoding);
                const w = ds.writable.getWriter();
                (async () => {
                    try {
                        await w.write(first.value);
                        for (;;) {
                            const { done, value } = await reader.read();
                            if (done) break;
                            await w.write(value);
                        }
                        await w.close();
                    } catch (e) {
                        w.abort(e).catch(() => {});
                    }
                })();
                out = ds.readable.getReader();
            }
            const { done, value } = await out.read();
            if (done) controller.close();
            else controller.enqueue(value);
        },
        cancel(reason) {
            reader.cancel(reason).catch(() => {});
            if (out !== null) out.cancel(reason).catch(() => {});
        },
    }, { highWaterMark: 0 });
}

function takeContentEncoding(headers) {
    if (!headers || typeof DecompressionStream !== 'function') return null;
    const key = Object.keys(headers).find(k => k.toLowerCase() === 'content-encoding');
    if (!key) return null;
    const encoding = String(headers[key]).trim().toLowerCase();
    if (!DECODED_ENCODINGS.includes(encoding)) return null;
    delete headers[key];
    for (const k of Object.keys(headers)) {
        if (k.toLowerCase() === 'content-length') delete headers[k];
    }
    return encoding;
}

function prepend(stream, preamble) {
    if (!preamble) return stream;
    const reader = stream.getReader();
    let first = true;
    return new ReadableStream({
        async pull(controller) {
            if (first) {
                first = false;
                controller.enqueue(new TextEncoder().encode(preamble));
                return;
            }
            const { done, value } = await reader.read();
            if (done) controller.close();
            else controller.enqueue(value);
        },
        cancel(reason) { return reader.cancel(reason); },
    }, { highWaterMark: 0 });
}

function deviceResponseHeaders(headers, isNav, admit) {
    // Only this origin's own pages see a response from here, so this opens nothing to other sites.
    if (!headers['access-control-allow-origin']) {
        headers['access-control-allow-origin'] = '*';
    }

    const ours = reframe(headers, admit);
    const out = new Headers();
    for (const [k, v] of Object.entries(headers)) {
        try { out.set(k, Array.isArray(v) ? v.join(', ') : String(v)); } catch (e) {  }
    }
    for (const csp of ours) out.append('Content-Security-Policy', csp);
    // This origin's documents must name it in their navigations' referrer: that is how attributable
    // knows them.
    if (isNav) {
        out.set('Referrer-Policy', 'same-origin');
        out.set('Origin-Agent-Cluster', '?1');
    }
    return out;
}

// Pulled, not pushed, and each chunk taken is reported as consumed, so a stalled reader stops the
// device
// instead of filling this worker.
class PulledBody {
    constructor(port) {
        this.port = port;
        this.pending = [];
        this.ended = false;
        this.waiting = null;
        this.unreported = 0;
        this.controller = null;
    }

    // High-water mark 0: pull runs only when the reader wants a chunk.
    stream(preamble) {
        const body = this;
        return new ReadableStream({
            start(controller) {
                body.controller = controller;
                if (preamble) controller.enqueue(new TextEncoder().encode(preamble));
            },
            pull(controller) {
                if (body.give(controller)) return;
                return new Promise((r) => { body.waiting = r; });
            },
            cancel() {
                body.pending.length = 0;
                body.port.postMessage({ type: 'proxy_cancel' });
            },
        }, { highWaterMark: 0 });
    }

    push(chunk) {
        this.pending.push(chunk);
        this.answerPull();
    }

    end() {
        this.ended = true;
        this.answerPull();
    }

    cancelQuietly() {
        this.pending.length = 0;
        this.port.postMessage({ type: 'proxy_cancel' });
    }

    fail(message) {
        this.pending.length = 0;
        if (this.waiting) { const w = this.waiting; this.waiting = null; w(); }
        try { this.controller?.error(new Error(message)); } catch (e) {}
    }

    report(now) {
        if (this.unreported > 0 && (now || this.unreported >= CONSUMED_REPORT_BYTES)) {
            this.port.postMessage({ type: 'proxy_consumed', bytes: this.unreported });
            this.unreported = 0;
        }
    }

    // Reported at once when nothing is left behind it, so the last credit before a lull is never
    // held back.
    give(controller) {
        if (this.pending.length > 0) {
            const chunk = this.pending.shift();
            controller.enqueue(chunk);
            this.unreported += chunk.byteLength;
            this.report(this.pending.length === 0);
            return true;
        }
        if (this.ended) {
            try { controller.close(); } catch (e) {}
            return true;
        }
        return false;
    }

    answerPull() {
        if (this.waiting && this.controller && this.give(this.controller)) {
            const w = this.waiting;
            this.waiting = null;
            w();
        }
    }
}
