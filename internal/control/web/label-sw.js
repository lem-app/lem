/**
 * BitBang label worker -- in Lem, the app origin's worker (ADR-0003 §6)
 *
 * The service worker of one app origin, https://a<core>.<suffix>/. It serves
 * exactly one app -- whichever this origin is -- so there is no session to
 * find: every request from an app document goes to a connection frame of this
 * origin (app-frame.js, at /__bb/start), which carries it over the data
 * channel. Paths are the app's own, unprefixed.
 *
 * Rules (ADR-0003 §6, each tested in web/tests-runtime):
 *   - §6.1 a navigation whose destination is document always goes to the
 *     network, which answers with the refusal page;
 *   - App. B: /__bb/* and /__bitbang__/* are reserved: answered from the
 *     network, never proxied to the app, never from Cache;
 *   - §6.2 (as amended) an unattributed frame navigation is GET only, with
 *     no cookies and no Origin, and its Set-Cookie is not kept; an
 *     attributed unsafe request carries the page's real origin (set by the
 *     connection frame), which the engine rewrites to the upstream's;
 *   - §6.3 the keepalive is carried;
 *   - §6.4 a cross-origin Location becomes an "open in a new tab" page, and a
 *     Location naming the upstream's literal address becomes a path;
 *   - §6.5 on activation the worker unregisters itself unless its scope is
 *     the origin's root; it serves no runtime code from Cache;
 *   - §9.4 wipe: on sign-out the jar is dropped and the worker stops
 *     answering.
 *
 * Lem deleted from upstream: the device's UI files cached per firmware build
 * (deviceUIFile), and config/debug taken from any client. See
 * docs/fork/UPSTREAM.md.
 */

// BUILD is spliced in by the server as this file is served (see
// handler.buildStamp). Every asset in a given deploy carries the same
// value, so a page whose copy differs from ours is running older code.
const BUILD = '__BB_BUILD__';

console.log('[label-sw] booted', BUILD);

// What this worker shares with the connection frame (UPLOAD_CREDIT). At the
// top, as importScripts has to be: a worker can only import while it first
// runs.
importScripts('/__bitbang__/runtime-common.js');

// The dashboard origin, spliced in by the control plane as it serves this
// file (ADR-0003 §8.4), as it stamps BUILD. The only origin that may frame
// anything here, with this one between. Never derived from the first dot.
const CP_ORIGIN = '__LEM_PUBLIC_ORIGIN__';

// Lem (ADR-0014 §3.2): where the control plane serves resources in their own
// tab (OWN_TAB "on", spliced as the rest), this app's own tab shell,
// https://t<own core>.<suffix>[:port], may frame it too: this worker's host
// with the prefix swapped to t, and only for an a<core> host under the
// configured suffix. Never from a message; null otherwise.
const OWN_TAB = '__LEM_OWN_TAB__';
const ORIGIN_SUFFIX = '__LEM_ORIGIN_SUFFIX__';
const TAB_ORIGIN = (() => {
    const host = self.location.hostname.toLowerCase();
    if (OWN_TAB !== 'on' || self.location.protocol !== 'https:') return null;
    if (!/^a[a-z2-7]{20}$/.test(host.slice(0, 21)) || host.slice(21) !== '.' + ORIGIN_SUFFIX.toLowerCase()) return null;
    return `https://t${self.location.host.toLowerCase().slice(1)}`;
})();
// The ancestors of every document this worker builds: 'self', the dashboard,
// and the tab shell where own tabs are on.
const FRAME_ANCESTORS = `frame-ancestors 'self' ${CP_ORIGIN}${TAB_ORIGIN ? ` ${TAB_ORIGIN}` : ''}`;

self.addEventListener('install', () => self.skipWaiting());
// §6.5: a worker registered at any scope but the origin's root (an app
// registering /__bitbang__/label-sw.js at /x/) removes itself.
self.addEventListener('activate', (event) => event.waitUntil((async () => {
    if (self.registration.scope !== self.location.origin + '/') {
        await self.registration.unregister();
        return;
    }
    await self.clients.claim();
})()));

// The connection frame's document. Never an app path.
const START_PATH = '/__bb/start';

// Reserved for Lem (ADR-0003 App. B): answered from the network, never
// proxied to the app. Without it, the dashboard's framed /__bb/clear would
// be an unattributed GET the app could answer with a forged "cleared".
// Apps that use these paths are shadowed.
function isReserved(pathname) {
    return pathname === '/__bb' || pathname.startsWith('/__bb/') || pathname.startsWith('/__bitbang__/');
}

// Set by wipe (sign-out, ADR-0003 §9.4): the jar is gone and nothing more
// is answered from the app.
let wiped = false;

// -- Persisted maps ----------------------------------------------------------
//
// A Map kept in the Cache API, so SW idle-termination (Chrome ~30s) doesn't
// lose it. Here only the cookie jar uses one; the helper is sw.js's, kept
// whole because its ordering rules are subtle and already right.
//
// Every save writes a FULL snapshot, so two saves landing out of order would
// revert the whole table, not just lose one entry. So the writes are chained,
// each taking its snapshot when its turn comes: the last write is of the
// latest table, never an older one.
//
// The chain starts behind the load. Nothing stops a save while the map is
// still loading -- rememberClientSession doesn't wait, and on a cold start it
// is often first -- and a snapshot taken then would write a table missing
// everything persisted. For the same reason the load doesn't overwrite an
// entry set while it ran: that entry is newer than the persisted one.
//
// revive and forSave are per entry, and return undefined to drop it. Pruning
// stays with the callers: what to evict is a judgment about what entries
// mean, and it differs in kind between the three.
//
// save returns the write, for keepAlive() -- an unawaited cache.put is dropped
// outright if the SW is terminated first.
function persistedMap(cacheName, key, { revive = (v) => v, forSave = (v) => v } = {}) {
    const map = new Map();
    const ready = (async () => {
        try {
            const cache = await caches.open(cacheName);
            const resp = await cache.match(key);
            if (!resp) return;
            const data = await resp.json();
            if (!data || typeof data !== 'object') return;
            for (const [k, v] of Object.entries(data)) {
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
        chain = chain
            .then(() => caches.open(cacheName))
            .then(cache => cache.put(key, new Response(snapshot(), {
                headers: { 'Content-Type': 'application/json' },
            })))
            .catch(() => {});
        return chain;
    }
    return { map, ready, save };
}

// -- Messages from pages -------------------------------------------------------
//
// The whole vocabulary of the page <-> worker channel. Pages post to the
// worker; replies go back on the MessagePort the page sent, if any. Every
// sender is a page of this origin -- nothing else can reach this worker -- and
// so could be device script; nothing here trusts what it is told beyond this
// one device.
//
//   get_build         page -> worker   reply on port: build { build }
//   started           app-frame.js     {}, after a valid init: sweep session
//                                      cookies if this is the only frame
//   alive             app-frame.js     {}, every minute (sweepSessionCookies)
//   get_cookies       app-frame.js     { path }; reply on port: { cookies }
//                                      (no type)
//   cookie_write      device-shim.js   { value }
//   keepalive         connection.js    {}, while a proxied request is open
//   wipe              clear.js         {}, sign-out; reply on port: { wiped }
//
// And the other direction, worker -> connection.js: connection_state, asked
// on a port before choosing a connection frame (pickConnection), and for each
// request it proxies (proxyToDevice): proxy_request, then on that request's
// own port upload_chunk / upload_end, proxy_consumed { bytes } and
// proxy_cancel from the worker, and proxy_headers, proxy_chunk, proxy_end,
// proxy_error and upload_credit { max } back from connection.js.

// How long one keepalive holds the worker. connection.js sends one at most
// every 10s while data is moving (SW_KEEPALIVE_MS there), so 25s leaves room
// for a late one -- a hidden tab's timers can run late -- while staying well
// under Chrome's 5-minute cap on any single event.
const KEEPALIVE_HOLD_MS = 25000;

// Lem: upstream took { debug, noCookieJar } from any client (a config
// message); a page of this origin could turn the jar off. Fixed here.
const config = { debug: false, noCookieJar: false };

// The cookie jar's one partition. The jar used to be keyed by uid:target,
// one partition per device, because every device shared bitba.ng's origin;
// this origin is one device's, so the browser does the partitioning. The key
// stays, constant, because the shim's broadcast listener filters on it.
const JAR_KEY = 'device';

self.addEventListener('message', async (event) => {
    const type = event.data?.type;
    // A response this worker streams is fed over a MessagePort, and port
    // traffic is not an event: nothing else tells the browser the worker is
    // busy. Firefox stops it inside 45s of quiet and the response ends short,
    // as if complete (keepWorkerAlive in connection.js has the measurements).
    // Each keepalive holds the worker a little longer than the gap to the
    // next, so the holds overlap. Before any await: waitUntil is only
    // accepted while the event is being dispatched.
    if (type === 'keepalive') {
        event.waitUntil(new Promise(r => setTimeout(r, KEEPALIVE_HOLD_MS)));
        return;
    }
    // Answered on the port the page supplied, so it works before we
    // control the page (a claim may not have landed yet).
    if (type === 'get_build') {
        event.ports[0]?.postMessage({ type: 'build', build: BUILD });
        return;
    }
    if (type === 'wipe') {
        // ADR-0003 §9.4 step 3. Any page of this origin can send it, which
        // only signs this app out of itself.
        wiped = true;
        cookieJar.clear();
        sandboxed.clear();
        keepAlive(event, (async () => {
            for (const name of await caches.keys()) await caches.delete(name);
        })().catch(() => {}).then(() => event.ports?.[0]?.postMessage({ wiped: true })));
        return;
    }
    if (wiped) return;
    if (type === 'claim') {
        // The connection frame, left uncontrolled by Firefox when this
        // worker declined its navigation, asks to be claimed.
        event.waitUntil(self.clients.claim());
        return;
    }
    if (type === 'started') {
        // Only after the connection frame accepted an init (ADR-0003 App. B),
        // never on the navigation to /__bb/start.
        const id = event.source?.id;
        if (typeof id === 'string') keepAlive(event, sweepSessionCookies(id));
        return;
    }
    if (type === 'alive') {
        keepAlive(event, noteAlive());
        return;
    }
    if (type === 'get_cookies') {
        // ws-shim asks for the Cookie header for a WebSocket's path. The jar
        // is canonical: document.cookie can be stale, since Set-Cookie is
        // stripped from responses.
        const port = event.ports?.[0];
        if (!port) return;
        await cookieJarReady;
        const path = String(event.data.path || '/').split('?')[0];
        port.postMessage({ cookies: config.noCookieJar ? '' : (getCookieHeader(path) || '') });
        return;
    }
    if (type === 'cookie_write') {
        // App code wrote document.cookie. Mirror into the jar so the next
        // outbound request includes it.
        if (typeof event.data.value !== 'string') return;
        await cookieJarReady;
        keepAlive(event, storeCookies(event.data.value));
    }
});

// Flow between this worker and connection.js, per proxied request (see
// proxyToDevice).
//
// UPLOAD_CREDIT (runtime-common.js): how much of a request body may be
// handed over beyond what connection.js has sent on. connection.js raises
// the limit with upload_credit.
//
// CONSUMED_REPORT_BYTES: how much of a response the reader takes before it is
// reported back as consumed. connection.js returns credit to the device a
// half window (512 KiB) at a time, so this only has to be well under that.
//
// BUFFERED_BODY_PIECE: the size a body that had to be read whole (no
// Request.body: Firefox) is handed over in, and the largest piece of a
// streamed one.
const CONSUMED_REPORT_BYTES = 64 * 1024;
const BUFFERED_BODY_PIECE = 256 * 1024;

// -- Cookie jar (persisted to Cache API) -------------------------------------

// JAR_KEY -> [cookie], one partition: this origin is one device's. Loaded on
// worker startup; cookieJarReady is awaited before a request is sent, so the
// first one carries its cookies.
//
// Data only, in storage every script here can read and write
// (device-origins.md, "Cookies"): HttpOnly keeps a cookie out of the
// document.cookie mirror, but not out of reach of device script. What reaches
// the page from here goes through jsonForScript.
const {
    map: cookieJar, ready: cookieJarReady, save: saveCookieJar,
} = persistedMap('bitbang-cookies', '/__bitbang__/cookie-jar', {
    revive: reviveCookies,
    forSave: unexpiredCookies,
});

// A bound on the jar. Without one it only ever grew: entries leave when a
// cookie's own expiry passes, and a session cookie (expires === null) has
// none. The oldest go first.
const MAX_JAR_COOKIES = 500;

function pruneCookieJar() {
    const jar = cookieJar.get(JAR_KEY);
    if (!jar || jar.length <= MAX_JAR_COOKIES) return false;
    jar.splice(0, jar.length - MAX_JAR_COOKIES);
    return true;
}

// Discard session cookies when this device no longer has a tab open.
//
// Session cookies are the ones a browser drops at the end of a browsing
// session, and this is the equivalent moment: the last tab on this device is
// gone. Cookies with an explicit expiry survive, exactly as they would in a
// normal browser, so "remember me" still works.
//
// Called when a connection frame starts, finds no other, and none has been
// alive for a while (sweepSessionCookies) -- never on a page going away: a
// refresh is a page going away and a new one starting, and dropping then
// would log people out on every reload.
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

// One partition as it comes out of the cache, normalized rather than trusted.
//
// The persisted shape has already changed once (httpOnly was added), and a
// partial or corrupt write is possible. Without this, a non-array value makes
// every later jar.filter/findIndex throw -- inside the response handler,
// where an uncaught throw can leave the request promise unsettled and hang
// the fetch. One bad entry would break cookies permanently until the user
// cleared site data.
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
    // Expired ones are dropped on the way in as well as on the way out, or
    // the two sides disagree and an expired cookie is resurrected on restart.
    return unexpiredCookies(clean);
}

// One partition without its expired cookies; undefined if that leaves none.
function unexpiredCookies(cookies) {
    const now = Date.now();
    const valid = cookies.filter(c => c.expires === null || c.expires > now);
    return valid.length > 0 ? valid : undefined;
}

// Hold the service worker alive until an async persistence write settles.
// Chrome terminates an idle SW ~30s after the last event; without this a
// cache.put issued while responding can simply never run, silently
// reverting the persisted jar to an older state.
//
// Takes a FetchEvent or an ExtendableMessageEvent.
function keepAlive(event, promise) {
    try {
        if (typeof event?.waitUntil === 'function') event.waitUntil(promise);
    } catch (e) {
        // waitUntil throws if the event is no longer active. The write is
        // already in flight either way; losing the keepalive is not fatal.
    }
    return promise;
}

// Browsers cap cookie lifetime at 400 days (RFC 6265bis; Chrome 104+).
// The jar clamps to the same ceiling so it is never MORE permissive than
// the browser the app would be talking to directly -- a proxy whose cookies
// outlive the origin's own rules is a bug, not a feature.
//
// This also contains a real bug class: servers that put an absolute Unix
// timestamp in Max-Age, which is defined as a relative duration in seconds.
// Frigate does exactly this -- it sends Max-Age=<the JWT's own exp claim>,
// so Date.now() + maxAge*1000 lands ~57 years out. Unclamped, the jar keeps
// replaying a token that actually died 24 hours in and never expires it,
// producing an authenticated-looking session that 401s on every request and
// does not self-heal across reloads.
const MAX_COOKIE_LIFETIME_MS = 400 * 24 * 60 * 60 * 1000;

function parseCookie(setCookieStr) {
    const parts = setCookieStr.split(';').map(p => p.trim());
    const [nameValue, ...attrs] = parts;
    const eqIdx = nameValue.indexOf('=');
    if (eqIdx < 0) return null;

    const cookie = {
        name: nameValue.substring(0, eqIdx),
        value: nameValue.substring(eqIdx + 1),
        // KNOWN DIVERGENCE FROM RFC 6265 §5.1.4 -- deliberate, do not
        // "fix" casually. The spec's default-path is the directory of the
        // request URI (a Set-Cookie with no Path from /app/x defaults to
        // /app); we default to "/" instead, because parseCookie has no
        // access to the request path.
        //
        // Consequences, both currently latent:
        //   - Over-sharing: a cookie scoped to /app/ is sent to every path
        //     of this origin. Contained -- the origin is one device's (one
        //     LAN host's, for the CLI), so it cannot cross hosts or devices,
        //     only paths on one host.
        //   - Dedupe collision: storeCookies keys on (name, path), so two
        //     same-named cookies legitimately scoped to /a/ and /b/ both
        //     land at "/" and clobber each other.
        //
        // Left alone on purpose: correcting it NARROWS cookie scope, which
        // can only break apps that work today, and there is no coverage
        // against real apps to catch that. Reviewed 2026-07-30 -- no
        // observed misbehaviour, so it stays until an actual bug points
        // here. If you do fix it, thread the request path in from
        // storeCookies' caller and expect to retest every proxied app.
        path: '/',
        expires: null,
        // Tracked so the jar can keep HttpOnly cookies out of the
        // document.cookie mirror. See "HttpOnly invariant" below.
        httpOnly: false,
    };

    for (const attr of attrs) {
        // Split on the FIRST '=' only. attr.split('=') would truncate any
        // attribute value that itself contains '=' (e.g. Path=/a=b).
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

    // Clamp to the browser's 400-day ceiling. Applied after the attribute
    // loop so it covers both Max-Age and Expires.
    if (cookie.expires !== null) {
        const ceiling = Date.now() + MAX_COOKIE_LIFETIME_MS;
        if (cookie.expires > ceiling) cookie.expires = ceiling;
    }
    return cookie;
}

// -- HttpOnly invariant ------------------------------------------------------
//
// HttpOnly cookies live ONLY in the SW jar. They are attached to outbound
// requests (getCookieHeader, and the WebSocket upgrade via the get_cookies
// message) but are never written into document.cookie by any of the three
// mirror paths: the per-response X-BB-Set-Cookie header, the parse-time
// cookieSync injection, and the cross-tab BroadcastChannel.
//
// Rationale: the mirror exists so app code can read values it legitimately
// reads (CSRF tokens and the like). App code by definition never reads an
// HttpOnly cookie, so mirroring one buys nothing -- and costs the protection,
// because the browser ignores the HttpOnly attribute on a document.cookie
// write, turning a protected session token into a JS-readable one. For a
// proxied app that means XSS could exfiltrate a session it could not have
// touched on the origin site.
//
// Note: jars persisted before this flag existed have httpOnly === undefined
// (falsy), so their cookies keep mirroring until the app re-issues them.
function isMirrorable(cookie) {
    return !cookie.httpOnly;
}

// The jar's cookies as device-shim.js writes them into document.cookie:
// unexpired, HttpOnly left out (the invariant above), each a
// "name=value;path=...[;expires=...]" string. Both of the worker's mirror
// sources use it, the preamble's window.__bbCookies and the BroadcastChannel,
// so the shim writes one form whichever told it. The expiry goes with each:
// without it every mirrored cookie would be a session one.
function mirrorStrings() {
    const now = Date.now();
    return (cookieJar.get(JAR_KEY) || [])
        .filter(c => (c.expires === null || c.expires > now) && isMirrorable(c))
        .map(c => c.name + '=' + c.value + ';path=' + c.path
            + (c.expires !== null ? ';expires=' + new Date(c.expires).toUTCString() : ''));
}

// Serialize a value for embedding inside an inline <script> element.
//
// JSON.stringify alone is NOT safe here. It produces a valid JS literal but
// does not escape "<", and the HTML parser terminates a script block at the
// first "</script" sequence regardless of JS string context. A cookie whose
// value contains "</script><img src=x onerror=...>" would therefore close
// the shim's script tag and inject arbitrary markup into the device page.
//
// That path is reachable: app code writing document.cookie is mirrored into
// the jar via the cookie_write message, and the jar is replayed into every
// subsequent HTML navigation by cookieSync. So an XSS inside a proxied app
// could otherwise escalate into persistent injection into every later page
// of the app -- and persist across sessions, because the jar lives in the
// Cache API. (Device script can write the jar directly too; it stays within
// its own device's pages either way.)
//
// Escaping "<" closes both "</script" and "<!--". U+2028/U+2029 are escaped
// because they are literal line terminators in JS source.
function jsonForScript(value) {
    return JSON.stringify(value)
        .replace(/</g, '\\u003c')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
}

// Returns the persistence promise so callers can keepAlive() it. Always
// returns a promise, including on the no-op path.
function storeCookies(setCookieHeaders) {
    if (!setCookieHeaders) return Promise.resolve();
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
    // Persist the prune. Previously this read path mutated the in-memory jar
    // and left the cache untouched, so the two drifted apart.
    if (pruned) saveCookieJar();

    if (valid.length === 0) return null;
    valid.sort((a, b) => b.path.length - a.path.length);
    return valid.map(c => `${c.name}=${c.value}`).join('; ');
}

// -- Fetch handler -----------------------------------------------------------

// The destinations a frame navigation can have.
const FRAME_DESTINATIONS = new Set(['iframe', 'frame', 'object', 'embed']);

self.addEventListener('fetch', (event) => {
    const req = event.request;
    const url = new URL(req.url);
    if (url.origin !== self.location.origin) return;

    // §6.1. Top level: a link opened in a new tab, a page busting out of its
    // frame, another site or another app opening this origin. This origin is
    // only ever framed: the network answers with the refusal page, whatever
    // the path, and never with the app rendered with this jar's cookies.
    // Lem: left to the browser's own network fetch rather than answered with
    // fetch(req), as upstream did. Chromium sends a worker's re-fetch of a
    // navigation with Sec-Fetch-Dest: empty (measured in web/tests-runtime),
    // so the control plane could not tell it from a frame navigation and
    // answered with the start page instead of the refusal page.
    if (req.mode === 'navigate' && req.destination === 'document') return;

    // Lem's own paths, from the network, never proxied and never from Cache.
    // Not answered at all, navigations included: the browser's own fetch
    // carries Sec-Fetch-Dest: iframe, which the control plane requires of an
    // entry page; a worker's fetch(req) would carry `empty` and be refused
    // (internal/cp/serve page()). Upstream answered navigations because
    // Firefox leaves a page this worker declined uncontrolled; the start page
    // asks for a claim instead (the `claim` message).
    if (isReserved(url.pathname)) return;

    if (wiped) {
        event.respondWith(new Response('Lem: signed out', { status: 503 }));
        return;
    }

    if (req.mode === 'navigate' && FRAME_DESTINATIONS.has(req.destination)) {
        event.respondWith(attributable(event).then((ok) => {
            if (ok) return proxyToDevice(event, true);
            // §6.2: unattributed is GET only, with no cookies and no Origin.
            if (req.method === 'GET') return proxyToDevice(event, false);
            console.warn('[label-sw] refused a navigation from outside this origin:', url.pathname);
            return new Response('Lem: this page can only be opened from its own app.',
                { status: 403, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
        }));
        return;
    }

    // A subresource. Its client is a page of this origin, or it would not be
    // ours to handle: a fetch is handled by the requesting page's worker, so
    // another site's request for a URL here never reaches this one.
    event.respondWith(proxyToDevice(event, true));
});

// attributable says whether a frame navigation came from this origin's own
// pages. Any page that knows the label can make the browser navigate a frame
// here -- an iframe of its own, a form with a target -- and frame-ancestors
// only stops the response from rendering, after the request has gone. So the
// worker decides before anything reaches the device (device-origins.md,
// property 7).
//
// Evidence, strongest first:
//   - clientId: the page that started the navigation, if the browser says
//     (Chromium does; Firefox gives navigations an empty one). A client this
//     worker can see is a page of this origin.
//   - referrer: same-origin. Label responses carry Referrer-Policy:
//     same-origin, and so do device pages (proxyToDevice sets it), so this
//     origin's own navigations name it. Another site's carry that site, or
//     nothing.
//   - Lem: a clientId the browser gave that is not a client of this worker
//     (another origin, or an opaque-origin document: CSP sandbox) means
//     the initiator is known and foreign: the referrer is not consulted.
//   - Lem: a referrer is evidence only if it names a window this worker
//     controls right now, and never a document this worker served with a
//     CSP `sandbox` lacking allow-same-origin (an app's isolated untrusted
//     HTML: its origin is opaque, its Origin would be null, and on Firefox,
//     with no clientId, it could otherwise set an unsafe-url referrer and be
//     attributed, cookies and all). RESIDUAL: such a document that trims its
//     referrer to the origin while a page of the app at `/` is open is still
//     attributed on Firefox, which trims it so (measured, O-21): such a
//     document gets `form-action 'none'` added, so that is a GET only;
//     navigation tokens (LATER) close it.
//   - neither: a navigation that suppressed its referrer (rel=noreferrer,
//     a no-referrer policy) and has no client. Lem (ADR-0003 §6.2): not
//     attributed. The caller then allows it only as a GET, with no cookies
//     and no Origin, and keeps none of its Set-Cookie. (Upstream sent the
//     jar's cookies on it.) Firefox gives navigations an empty clientId, so
//     an app that suppresses same-origin referrers appears logged out there
//     (ADR-0003 §10, B-12).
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

// Documents this worker served with a CSP sandbox that lacks
// allow-same-origin: never attributed by a referrer naming them. Kept with
// the jar, so a worker restart between serving and the request keeps it.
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

// Session cookies end with the device's last tab -- but a reload is a tab
// ending and another starting, and must not log anyone out. So "the last tab
// closed" is measured, not inferred: connection frames say they are alive
// every ALIVE_EVERY_MS (connection.js), and the time is kept here. A frame
// starting with no other open, more than SESSION_GAP_MS after the last sign
// of one, is a new session. A reload, or a tab closed and reopened within a
// few minutes, keeps them -- as a browser restoring its session would.
const SESSION_GAP_MS = 5 * 60 * 1000;
const ALIVE_CACHE = 'bitbang-cookies';
const ALIVE_KEY = '/__bitbang__/alive';

function noteAlive() {
    return caches.open(ALIVE_CACHE)
        .then(c => c.put(ALIVE_KEY, new Response(String(Date.now()))))
        .catch(() => {});
}

async function lastAlive() {
    try {
        const r = await (await caches.open(ALIVE_CACHE)).match(ALIVE_KEY);
        return r ? Number(await r.text()) || 0 : 0;
    } catch {
        return 0;
    }
}

async function sweepSessionCookies(clientId) {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const others = all.filter(c => c.id !== clientId
        && new URL(c.url).pathname === START_PATH);
    if (others.length === 0 && Date.now() - await lastAlive() > SESSION_GAP_MS) {
        await cookieJarReady;
        if (dropSessionCookies()) await saveCookieJar();
    }
    await noteAlive();
}

// pickConnection finds the connection frame to carry a request: this origin's
// window clients at /__bb/start, asked whether they are connected. Two tabs on
// one link have two, both the same device at the same access level. A
// connected one is preferred over one reconnecting or waiting on a PIN, then
// the focused one, then a visible one -- most likely the tab the request came
// from, since the worker can't see which frame holds which.
async function pickConnection() {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const frames = all.filter(c => {
        try { return new URL(c.url).pathname === START_PATH; } catch { return false; }
    });
    if (frames.length === 0) return null;
    if (frames.length === 1) return frames[0];
    const states = await Promise.all(frames.map(askState));
    const rank = (c, connected) => (connected ? 4 : 0) + (c.focused ? 2 : 0)
        + (c.visibilityState === 'visible' ? 1 : 0);
    let best = null, bestRank = -1;
    frames.forEach((c, i) => {
        const r = rank(c, states[i].connected);
        if (r > bestRank) { best = c; bestRank = r; }
    });
    return best;
}

// What a connection frame says of itself: whether it is connected. A frame
// that doesn't answer -- a content frame that loaded the start page and did
// not start, or one mid-reload -- counts as not.
function askState(client) {
    return new Promise((resolve) => {
        const none = { connected: false };
        const ch = new MessageChannel();
        const timer = setTimeout(() => resolve(none), 300);
        ch.port1.onmessage = (e) => {
            clearTimeout(timer);
            resolve({ connected: !!e.data?.connected });
        };
        try {
            client.postMessage({ type: 'connection_state' }, [ch.port2]);
        } catch {
            clearTimeout(timer);
            resolve(none);
        }
    });
}

// The response headers that decide where an app document may be framed.
// The app's own, written for an app at its own address, almost always say
// "not framed by anyone but me" (X-Frame-Options: SAMEORIGIN, frame-ancestors
// 'self'). Here the page is framed by the connection frame and the
// dashboard, so they would blank it. They are replaced by this origin's own
// rule, listing each ancestor (ADR-0003 §9.2): the connection frame ('self')
// and the dashboard (Lem: or the tab shell, ADR-0014: FRAME_ANCESTORS). The rest of the app's CSP stands, so its own XSS
// defences do (stripping it is a rejected alternative, §13); the shim is
// admitted into it by admitShim.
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

// The shim's way into an app's CSP (ADR-0003 §9.2: through the app's nonce,
// else through a hash). `admit` is { nonce, hash, urls }: nonce is the one
// the preamble's tags carry (the app's own, if its policy has one), hash the
// preamble's inline script, urls the two shim scripts. In each policy that
// restricts scripts, the effective directive (script-src-elem, else
// script-src, else default-src) gets what it lacks: the hash, unless it
// already allows inline script without hashes or nonces (adding one would
// switch 'unsafe-inline' off), and the two exact shim URLs. Nothing of the
// app's own is widened. A 'strict-dynamic' policy without a nonce ignores
// host sources: the shim then does not load (ADR-0003 §10, B-12).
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

// The app's script nonce, if its CSP has one: the preamble's tags then
// carry it. A nonce is admitted only in the plain base64 alphabet, since it
// is written into an attribute.
function appNonce(headers) {
    for (const k of Object.keys(headers)) {
        if (k.toLowerCase() !== 'content-security-policy') continue;
        const value = Array.isArray(headers[k]) ? headers[k].join(', ') : String(headers[k]);
        const m = /'nonce-([A-Za-z0-9+/_=-]{1,128})'/.exec(value);
        if (m) return m[1];
    }
    return null;
}

// ADR-0003 §6.4: where a response's Location goes. A Location naming the
// upstream's literal address (the app redirecting to its own LAN URL) is
// rewritten to a path in this origin. One naming any other origin is
// returned as `external`, and a navigation then gets the "open in a new
// tab" page instead of a redirect: frame-src 'self' would refuse it anyway,
// and this way the user can still follow it. Relative and same-origin
// locations stand.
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

// The "open in a new tab" page. No script; the link only for http(s).
function newTabPage(target) {
    let link = '';
    try {
        const u = new URL(target);
        if (u.protocol === 'https:' || u.protocol === 'http:') {
            link = `<p><a href="${escapeHTML(u.href)}" target="_blank" rel="noopener noreferrer">Open ${escapeHTML(u.origin)} in a new tab</a></p>`;
        }
    } catch { /* not a URL: text only */ }
    const body = '<!DOCTYPE html><meta charset="utf-8"><title>Leaving the app</title>'
        + '<p>The app sent you to another site, which cannot open inside Lem:</p>'
        + `<p><code>${escapeHTML(target)}</code></p>` + link;
    return new Response(body, {
        status: 200,
        headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Security-Policy': `default-src 'none'; ${FRAME_ANCESTORS}`,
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

/**
 * Proxy a request through a connection frame's data channel. The path is the
 * device's own; connection.js puts a proxied app's target back on.
 */
// Hand a request to a connection frame, which sends it over its data channel,
// and build the response from what comes back on a MessageChannel port. The
// pieces, in the order a request meets them, are below this function:
//   readUnstreamableBody   a body this browser can't stream, read whole
//   deviceRequestHeaders   the request's headers, with the jar's cookies
//   UploadCredit, sendBody the body, as fast as connection.js allows
//   keepSetCookies         a response's cookies, into the jar and the mirror
//   pagePreamble           the scripts put in front of a device page
//   deviceResponseHeaders  the response's headers, reframed
//   PulledBody             the response body, as the reader pulls it
async function proxyToDevice(event, attributed) {
    const request = event.request;
    const url = new URL(request.url);
    const devicePath = url.pathname;

    // includeUncontrolled because Chrome may drop worker->client control
    // after idle, with the page still alive and its connection working.
    const connection = await pickConnection();
    if (config.debug) console.log(`[label-sw] ${request.method} ${devicePath} -> connection: ${!!connection}`);
    if (!connection) {
        console.warn('[label-sw] no connection frame');
        return new Response('Lem: no connection', { status: 503 });
    }

    const channel = new MessageChannel();
    const port = channel.port1;
    const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
    const bufferedBody = hasBody ? await readUnstreamableBody(request) : null;

    // Buffering has one upside: the exact size is known, so the listener can
    // send a real Content-Length instead of chunked encoding. The streaming
    // path has to fall back to the header, which browsers do not expose to a
    // service worker -- so it is usually absent and the request goes chunked.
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

    // The handler goes on the port before the body is sent, so an answer the
    // device gives while the upload is still going -- a 413, a reset -- is
    // acted on rather than queued behind a loop that only ends with the body.
    const response = new Promise((resolve) => {
        const body = new PulledBody(port);
        let resolved = false;
        let timeout = null;
        if (!hasBody) {
            timeout = setTimeout(() => {
                if (!resolved) resolve(new Response('Lem: request timeout', { status: 504 }));
            }, 30000);
        }

        port.onmessage = async (msg) => {
            const { type, status, headers, data, message, upstream } = msg.data;
            if (type === 'upload_credit') {
                upload.raise(msg.data.max);
            } else if (type === 'proxy_headers') {
                clearTimeout(timeout);
                resolved = true;
                // Kept only from an attributed response (ADR-0003 §6.2): an
                // unattributed one must not plant cookies in this app's jar.
                if (!config.noCookieJar && attributed) keepSetCookies(event, headers);
                else dropSetCookies(headers);

                // §6.4. A navigation sent elsewhere gets the new-tab page; a
                // Location naming the upstream's literal address becomes a
                // path. Relative locations resolve against this origin.
                const { external } = locationRule(headers, upstream);
                if (external !== null && request.mode === 'navigate') {
                    body.cancelQuietly();
                    resolve(newTabPage(external));
                    return;
                }

                // A download is a navigation too, so without the attachment
                // check a saved .html file would come out with our script
                // tags in front of it. The CLI's file browser hands its
                // downloads to the browser this way, and other devices' apps
                // can do the same.
                const ct = headers?.['Content-Type'] || headers?.['content-type'] || '';
                const disposition = headers?.['Content-Disposition']
                    || headers?.['content-disposition'] || '';
                const isAttachment = /^\s*attachment\b/i.test(disposition);
                const isNav = !isAttachment && request.mode === 'navigate';
                const sealed = isNav && opaqueSandbox(headers);
                if (sealed) rememberSandboxed(event, request.url);
                const html = ct.includes('text/html') && isNav;
                const nonce = html ? appNonce(headers) : null;
                const script = html ? preambleScript(attributed) : '';
                const preamble = html ? pagePreamble(nonce, script) : null;
                const admit = html ? {
                    nonce,
                    hash: 'sha256-' + await sha256Base64(script),
                    urls: SHIM_SCRIPTS.map((p) => self.location.origin + p),
                } : null;
                if (html && hasHeader(headers, 'cross-origin-embedder-policy')) {
                    // Unsupported (ADR-0003 §10). The frame channel has no
                    // message to tell the dashboard; logged only.
                    console.warn('[label-sw] app wants cross-origin isolation, which Lem does not support');
                }

                // 204/304 responses must not have a body per spec
                const nullBodyStatus = (status === 204 || status === 304);
                const encoding = nullBodyStatus ? null : takeContentEncoding(headers);
                const stream = encoding
                    ? prepend(body.stream(null).pipeThrough(new DecompressionStream(encoding)), preamble)
                    : body.stream(preamble);
                const outHeaders = deviceResponseHeaders(headers, isNav, admit);
                // Lem (review 1): a document the app sandboxes without
                // allow-same-origin submits no form. Without Lem its POST
                // would carry Origin: null and no SameSite cookies; here it
                // would be refused as unattributed -- unless it trimmed its
                // referrer to the bare origin (Firefox does, measured in
                // O-21) while a page of the app sits at /, which the
                // referrer rule cannot tell apart. An added policy only
                // restricts, so the app's own policy stands.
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

// Request.body is not available everywhere: Firefox does not support it in
// any version, Samsung Internet gained it in 20, Chrome in 105. Without a
// fallback the body was simply never sent -- the request went out empty and
// the server rejected it, which looked like a login failure rather than a
// missing body. Buffer it in that case; there is no streaming option there.
// null when the body can be streamed.
async function readUnstreamableBody(request) {
    if (request.body) return null;
    try {
        return new Uint8Array(await request.arrayBuffer());
    } catch (e) {
        // Nothing readable. Send an empty body rather than hanging: the
        // request still has to be completed or the page waits forever.
        return new Uint8Array(0);
    }
}

// The request's headers as the app gets them. The browser's Cookie header
// (if any) is never this app's; the jar's cookies go instead, and only on an
// attributed request (ADR-0003 §6.2). Origin is the connection frame's to set.
async function deviceRequestHeaders(request, devicePath, attributed) {
    const headers = Object.fromEntries(request.headers);
    delete headers['cookie'];
    delete headers['origin'];
    delete headers['referer'];
    if (!config.noCookieJar && attributed) {
        await cookieJarReady;
        const cookies = getCookieHeader(devicePath);
        if (cookies) headers['cookie'] = cookies;
    }
    // A same-origin referrer goes on as Referer, which the engine rewrites to
    // the upstream's origin; any other is dropped (the app's pages carry
    // Referrer-Policy: same-origin anyway).
    try {
        if (attributed && request.referrer && new URL(request.referrer).origin === self.location.origin) {
            headers['referer'] = request.referrer;
        }
    } catch { /* not a URL: none */ }
    return headers;
}

// How much of a request body this worker may hand over beyond what
// connection.js has put on the data channel. It starts at UPLOAD_CREDIT and
// connection.js raises it (upload_credit) as pieces go out. Before, the whole
// body was read as fast as it could be and queued in the page, so an upload
// over a slow link sat in the tab's memory.
class UploadCredit {
    constructor() {
        this.allowed = UPLOAD_CREDIT;
        this.sent = 0;
        this.waiter = null;      // a take() waiting for credit
        this.stopped = false;    // the device refused it, or the channel went
        this.reader = null;      // the body's reader, cancelled on stop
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

    // Resolves true once `bytes` may be handed over, false if the upload was
    // stopped while waiting.
    async take(bytes) {
        while (!this.stopped && this.sent >= this.allowed) {
            await new Promise((r) => { this.waiter = r; });
        }
        if (this.stopped) return false;
        this.sent += bytes;
        return true;
    }
}

// Hand the request's body to connection.js, a piece at a time as the credit
// allows, then upload_end.
async function sendBody(request, bufferedBody, port, upload) {
    const post = async (piece) => {
        if (!(await upload.take(piece.byteLength))) return false;
        port.postMessage({ type: 'upload_chunk', data: piece }, [piece.buffer]);
        return true;
    };
    if (bufferedBody !== null) {
        // Already all in memory (no Request.body here), so slicing it buys
        // nothing in this worker -- but it keeps connection.js to the same
        // credit as a streamed body. Copies, since each is transferred.
        for (let off = 0; off < bufferedBody.byteLength; off += BUFFERED_BODY_PIECE) {
            if (!(await post(bufferedBody.slice(off, off + BUFFERED_BODY_PIECE)))) break;
        }
    } else if (request.body) {
        const reader = request.body.getReader();
        upload.reader = reader;
        try {
            // A browser may hand the whole body over as one chunk (WebKit
            // does, for a Blob): cut it to the credit's pieces too. Handed
            // over whole, it bypassed the credit, and connection.js, which
            // counts progress per piece, saw none while it sent tens of
            // megabytes over a slow link and gave up after 30 s.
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
            // Cancelled by upload.stop(), or the page went away.
        } finally {
            try { reader.releaseLock(); } catch (e) {}
        }
    }
    if (!upload.stopped) port.postMessage({ type: 'upload_end' });
}

// Set-Cookie off `headers`, kept nowhere.
function dropSetCookies(headers) {
    for (const k of Object.keys(headers || {})) {
        if (k.toLowerCase() === 'set-cookie') delete headers[k];
    }
}

function hasHeader(headers, name) {
    return Object.keys(headers || {}).some((k) => k.toLowerCase() === name);
}

// A response's Set-Cookie: into the jar, and to the pages' document.cookie
// mirrors. Takes Set-Cookie off `headers`, since a page can't see it anyway.
function keepSetCookies(event, headers) {
    const setCookie = headers?.['Set-Cookie'] || headers?.['set-cookie'];
    if (!setCookie) return;
    // keepAlive: the jar write is async and the SW can be terminated the
    // moment this response is done streaming.
    keepAlive(event, storeCookies(setCookie));
    // Surface cookies via a custom header so device-shim can sync them into
    // document.cookie *synchronously* in the same Promise/event chain as the
    // response, before app code's handler runs. JSON-encoded so multiple
    // Set-Cookie values round-trip through a single header without ambiguity
    // from comma joins.
    //
    // Strip Domain= so the browser scopes the cookie to the current document
    // origin (this label) instead of silently refusing the write when the
    // upstream's Domain attribute (e.g. octoprint.local, 192.168.1.10)
    // doesn't match -- or, worse, writing it for the parent domain.
    const stripCookieAttrs = (s) => s.split(';')
        .map(p => p.trim())
        .filter(p => !p.toLowerCase().startsWith('domain='))
        .join('; ');
    // HttpOnly cookies are withheld from the mirror entirely (see "HttpOnly
    // invariant"). They are already in the jar, so outbound requests still
    // carry them.
    const isHttpOnlyHeader = (s) => s.split(';').slice(1)
        .some(p => p.trim().toLowerCase() === 'httponly');
    const list = (Array.isArray(setCookie) ? setCookie : [setCookie])
        .filter(s => !isHttpOnlyHeader(s))
        .map(stripCookieAttrs);
    if (list.length > 0) {
        headers['X-BB-Set-Cookie'] = JSON.stringify(list);
    }
    // Cross-tab fallback: another tab won't see X-BB-Set-Cookie (different
    // fetch). The broadcast keeps its document.cookie eventually consistent.
    // A BroadcastChannel is per origin, so it reaches this device's pages
    // only.
    //
    // It reaches the tab that made this request as well, and carries the
    // whole jar rather than what just changed. Both are harmless only because
    // the page writes what it receives straight to the native cookie setter,
    // never through the one that forwards to this jar -- see the cookie
    // section of device-shim.js. When it went through that one, every cookie
    // here came back without its expiry.
    const bc = new BroadcastChannel('bitbang-cookies');
    bc.postMessage({ jarKey: JAR_KEY, cookies: mirrorStrings() });
    bc.close();
    delete headers['Set-Cookie'];
    delete headers['set-cookie'];
}

// What goes in front of an app document: the jar's cookies, for
// device-shim.js to mirror into document.cookie as it starts, then the two
// shims, which replace XMLHttpRequest, popups and window.WebSocket and so
// must precede the page's own script. The tags carry the app's nonce when
// it has one; otherwise admitShim adds the inline script's hash and the two
// URLs to its CSP (ADR-0003 §9.2). An unattributed document mirrors no
// cookies.
const SHIM_SCRIPTS = ['/__bitbang__/device-shim.js', '/__bitbang__/ws-shim.js'];

function preambleScript(attributed) {
    const cookieSync = config.noCookieJar || !attributed ? [] : mirrorStrings();
    return `window.__bbJarKey=${jsonForScript(JAR_KEY)};window.__bbDebug=false;window.__bbCookies=${jsonForScript(cookieSync)};`;
}

function pagePreamble(nonce, script) {
    const n = nonce ? ` nonce="${nonce}"` : '';
    return '<!DOCTYPE html>'
        + `<script${n}>${script}</script>`
        + '<script src="/__bitbang__/device-shim.js"' + n + '></script>'
        + '<script src="/__bitbang__/ws-shim.js"' + n + '></script>';
}

// A compressed response's encoding, taken off `headers` along with its
// Content-Length (the length of the compressed bytes), since this worker hands
// the page the decompressed body. A Response built here is never decoded by
// the browser: Content-Encoding on it is only a label, and the page would get
// the gzip bytes (measured 2026-11-23, Chromium, Firefox, WebKit). Firmware sends its UI files gzipped (before_r1.md, item 7).
// null for an encoding there is no DecompressionStream for; such a response
// passes as before.
function takeContentEncoding(headers) {
    if (!headers || typeof DecompressionStream !== 'function') return null;
    const key = Object.keys(headers).find(k => k.toLowerCase() === 'content-encoding');
    if (!key) return null;
    const encoding = String(headers[key]).trim().toLowerCase();
    if (encoding !== 'gzip' && encoding !== 'deflate') return null;
    delete headers[key];
    for (const k of Object.keys(headers)) {
        if (k.toLowerCase() === 'content-length') delete headers[k];
    }
    return encoding;
}

// `stream` with `preamble` (a string) in front, if there is one. Pulled, so the
// reader still sets the pace for what is behind it.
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

// The app's response headers, as the browser gets them.
function deviceResponseHeaders(headers, isNav, admit) {
    // CORS headers for fonts with crossorigin attributes. Only this origin's
    // own pages ever see a response from here (a request is handled by the
    // requesting page's worker), so this opens nothing to other sites.
    if (!headers['access-control-allow-origin']) {
        headers['access-control-allow-origin'] = '*';
    }

    // Where this response may be framed: the app's own rule out, this
    // origin's in (reframe), and the shim admitted into the app's CSP.
    const ours = reframe(headers, admit);
    const out = new Headers();
    for (const [k, v] of Object.entries(headers)) {
        try { out.set(k, Array.isArray(v) ? v.join(', ') : String(v)); } catch (e) { /* forbidden or malformed */ }
    }
    for (const csp of ours) out.append('Content-Security-Policy', csp);
    // A document of this origin names it in the referrer of the navigations
    // it starts, which is how the worker knows them for its own
    // (attributable). A page's own meta tag or rel=noreferrer can still
    // suppress it; that falls back to GET-only.
    if (isNav) {
        out.set('Referrer-Policy', 'same-origin');
        out.set('Origin-Agent-Cluster', '?1');
    }
    return out;
}

// A response body that is pulled, not pushed. Chunks wait here until the
// reader asks for one, and each one handed over is reported back as consumed
// (proxy_consumed), which is the credit a v4 session returns to the device.
// So a reader that stops -- a paused download, a slow disk, a page that reads
// at its own pace -- stops the device instead of filling this worker. Before,
// every chunk was enqueued the moment it came, and the stream's queue held
// whatever the reader had not taken.
class PulledBody {
    constructor(port) {
        this.port = port;
        this.pending = [];       // arrived, not yet taken by the reader
        this.ended = false;      // proxy_end arrived
        this.waiting = null;     // resolves the reader's outstanding pull
        this.unreported = 0;     // consumed bytes not yet reported
        this.controller = null;  // once stream() has been asked for
    }

    // The ReadableStream to answer with, `preamble` (a string) first if
    // given. With a high-water mark of 0, pull is called only when the
    // reader wants a chunk.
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
            // The reader is gone: a download cancelled in the browser, a
            // media element done with a range. connection.js stops the device
            // sending the rest (in a v4 session; v3 cannot).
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

    // Lem: the response is replaced (the new-tab page) before any stream was
    // handed out; the rest of it is not wanted.
    cancelQuietly() {
        this.pending.length = 0;
        this.port.postMessage({ type: 'proxy_cancel' });
    }

    // The request failed. A stream already handed out errors; the reader's
    // outstanding pull is let go first.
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

    // Hand the reader one chunk if there is one, or close if that was all of
    // them. Reported at once when nothing is left behind it, so the last
    // credit before a lull is never held back.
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
