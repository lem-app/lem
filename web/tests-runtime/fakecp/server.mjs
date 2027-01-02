// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

/**
 * A fake control plane: no OIDC, database or signed permits, but by Host it
 * serves what internal/cp/serve/serve.go serves, with the same headers, CSP
 * and refusal page. Keep the two in step.
 *
 *   app.lem.test         the dashboard, its API and signaling, schema-checked
 *   a<core>.u.lem.test   app label: start, clear, the worker, runtime files
 *   r<core>.u.lem.test   terminal label: /__bb/term and its files; no worker
 *   other label shapes   a harness fixture playing a tab shell (NOT Lem's)
 *   evil.test            hostile pages
 *
 * Test hooks and logs live under app.lem.test/__rt/.
 */

import { createCipheriv, createDecipheriv, createECDH, createHash, createPrivateKey, hkdfSync, randomBytes, sign } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { createServer as createHttp } from 'node:http';
import { createServer as createHttps } from 'node:https';
import { extname, join } from 'node:path';
import { betweenMachines } from './between.mjs';
import { ownTabs } from './tabs.mjs';
import { selfCheck, workspaceRule } from './workspace.mjs';
import { accept } from './ws.mjs';

// Must match the real CP's auth.SessionDiscriminator.
const sessionDiscriminator = (sid) =>
    'sd_' + createHash('sha256').update('lem-session-discriminator-v1\0' + sid).digest('base64url').slice(0, 20);

const screenHalf = (sid) => createHash('sha256').update('screen-half\0' + sid).digest('base64url');

const RUNTIME = process.env.RUNTIME_DIR ?? '/srv/runtime';
const DASH = process.env.DASHBOARD_DIR ?? '/srv/dashboard';
const SCHEMA = JSON.parse(readFileSync(process.env.SCHEMA ?? '/srv/schema.json', 'utf8'));
// Refuses to start unless the fake's workspace rule agrees with the CP's vectors.
selfCheck(JSON.parse(readFileSync(process.env.WORKSPACE_VECTORS ?? '/srv/workspace-v2.json', 'utf8')));
// The CP's own rule: internal/cp/auth/returnto_test.go holds the file to it.
const RETURN_TO = JSON.parse(readFileSync('/srv/return-to-v1.json', 'utf8'));
const { validate, validateText, validateType, parseStrictJSON, WireError } = await import(`${RUNTIME}/lem-wire.js`);
const { isOriginHost, originHost, originCore } = await import(`${RUNTIME}/lem-label.js`);
const { decodeBase64Url, encodeBase64Url } = await import(`${RUNTIME}/lem-protocol.js`);

const CP = 'https://app.lem.test';
const D_HOST = 'app.lem.test';
// Same-site with the dashboard by default; the panes measurements serve
// labels on another site, as production does.
const SUFFIX = process.env.RT_LABEL_SUFFIX || 'u.lem.test';
const TURN = process.env.TURN_URL ?? 'turn:172.30.232.20:3478?transport=udp';
const HOST_API = process.env.HOST_API ?? 'http://fakehost:8091';

const TYPES = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.html': 'text/html; charset=utf-8',
    '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.txt': 'text/plain; charset=utf-8',
    '.woff2': 'font/woff2' };

function walk(dir, base = dir) {
    let out = [];
    for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) out = out.concat(walk(p, base));
        else out.push(p.slice(base.length + 1));
    }
    return out;
}

const runtimeFiles = walk(RUNTIME).filter((f) => !f.startsWith('test/')).sort();
// The terminal frame's scripts as the dashboard's build joins them, at the files' path alone (serve.go joined).
const JOINED = join(DASH, '__lem/term');
const joined = readdirSync(JOINED).sort();
const BUILD = createHash('sha256').update([...runtimeFiles.map((f) => join(RUNTIME, f)), ...joined.map((f) => join(JOINED, f))].map((f) => readFileSync(f)).reduce(
    (a, b) => Buffer.concat([a, b]), Buffer.alloc(0))).digest('hex').slice(0, 12);

// The path the terminal frame's files are served under, immutable (serve.go files): it changes
// with whatever changes them, here the build and the own-tab switch.
const filesStamp = () => `${BUILD.slice(0, 11)}${ownTab() ? 't' : 'n'}`;

function splice(text) {
    return text.replaceAll('__BB_BUILD__', BUILD).replaceAll('__BB_FILES__', filesStamp()).replaceAll('__LEM_PUBLIC_ORIGIN__', CP)
        .replaceAll('__LEM_OWN_TAB__', ownTab() ? 'on' : '')
        .replaceAll('__LEM_ORIGIN_SUFFIX__', SUFFIX).replaceAll('__LEM_ORIGIN_PORT__', '')
        .replaceAll('__LEM_INSTALL__', 'curl -fsSL https://lem.gg/install.sh | sh -s -- --cp https://app.lem.test')
        .replaceAll('__LEM_SITE__', '')
        .replaceAll('__LEM_STAGING__', '')
        .replaceAll('__LEM_PROVIDERS__', '[{&quot;slug&quot;:&quot;fake&quot;,&quot;name&quot;:&quot;Fake CP&quot;}]');
}

// As serve.go's openPage: the page's one script by its hash.
function openPage(res) {
    const body = runtimeFile('label-open.html');
    const hash = createHash('sha256').update(body.match(/<script>([\s\S]*?)<\/script>/)[1]).digest('base64');
    return send(res, 200, body, { 'Content-Type': TYPES['.html'],
        'Content-Security-Policy': `default-src 'none'; script-src 'sha256-${hash}'; frame-ancestors 'none'`,
        'Origin-Agent-Cluster': '?1', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex' });
}

function runtimeFile(name, versioned = false) {
    if (versioned && joined.includes(name)) return splice(readFileSync(join(JOINED, name), 'utf8'));
    // A font as its bytes: only text is spliced.
    if (extname(name) === '.woff2') return readFileSync(join(RUNTIME, name));
    return splice(readFileSync(join(RUNTIME, name), 'utf8'));
}

// Mirrors serve.go sharedFiles, roleFiles and rVendor.
const COMMON = ['lem-frame.js', 'lem-label.js', 'lem-config.js', 'lem-protocol.js', 'lem-wire.js', 'lem-wire-frame.js', 'connection.js'];
const A_FILES = new Set([...COMMON, 'label-sw.js', 'runtime-common.js', 'app-frame.js', 'device-shim.js', 'ws-shim.js', 'clear.js']);
// The row stream's reader and renderer, as internal/cp/serve's list has them.
const R_FILES = new Set([...COMMON, 'term.js', 'dictation.js', 'keybar.js', 'term.css', 'rows.js', 'draw.js', 'draw-cells.js', 'draw-glyphs.js', 'draw-gl.js',
    'draw-2d.js', 'draw-dom.js', 'draw-text.js', 'draw-input.js', 'term-rows.js', 'edges.js', 'agent-view.js', 'agent-diff.js', 'agent-panel.js', 'agent-file.js', 'agent-files.js', 'folder.js', 'saved-screen.js', 'paths.js', 'agent-stream.js', 'agent-box.js', 'agent-decide.js', 'agent-names.js', 'viewer.js', 'markdown.js', 'svg.js', 'agent.css', 'agent-ask.js', 'agent-ask.css', 'agent-start.js', 'agent-sessions.js', 'open-stream.js', 'machine.js',
    'fonts/InstrumentSans-Regular.woff2', 'fonts/InstrumentSans-SemiBold.woff2']);
const R_VENDOR = ['vendor/xterm-6.0.0/', 'vendor/addon-fit-0.11.0/', 'vendor/addon-webgl-0.19.0/',
    'vendor/addon-search-0.16.0/', 'vendor/addon-web-links-0.12.0/', 'vendor/addon-unicode-graphemes-0.4.0/'];
const allowed = (kind, name) => (kind === 'app' ? A_FILES.has(name) : R_FILES.has(name) || R_VENDOR.some((v) => name.startsWith(v)));

// Mirrors serve.go. No report-uri: the specs watch violations in every frame
// instead, which works on every engine.
const D_CSP = `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' wss://${D_HOST}; `
    + `frame-src https://*.${SUFFIX}; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`;
const CSP = {
    d: D_CSP,
    start: `script-src 'self'; frame-src 'self'; frame-ancestors ${CP}`,
    term: `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; `
        + `img-src blob:; frame-src 'none'; worker-src 'none'; frame-ancestors ${CP}`,
    clear: `script-src 'self'; frame-ancestors ${CP}`,
    machine: `default-src 'none'; script-src 'self'; frame-src 'none'; worker-src 'none'; frame-ancestors ${CP}`,
    // With own tabs on, added to each label page's frame-ancestors.
    tab: 'https://t{core}',
};

function send(res, status, body, headers = {}) {
    res.writeHead(status, { 'X-Content-Type-Options': 'nosniff', ...headers });
    res.end(body);
}

const REFUSAL = '<!doctype html><meta charset="utf-8"><title>Lem</title>'
    + '<p>This address only works inside the Lem dashboard.</p>\n';
function refuse(res) {
    return send(res, 403, REFUSAL, { 'Content-Type': TYPES['.html'], 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
        'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
}

const USERS = {
    u1: { user_id: 'u_01JDX5Q0Z8K3M4N5P6R7S8T9U1', tenant_id: 't_01JDX5Q0Z8K3M4N5P6R7S8T9T1', display_name: 'Ada', email: 'ada@lem.test' },
    u2: { user_id: 'u_01JDX5Q0Z8K3M4N5P6R7S8T9U2', tenant_id: 't_01JDX5Q0Z8K3M4N5P6R7S8T9T2', display_name: 'Bob' },
};
const now = () => Date.now();
const item = (kind, id, label, extra = {}) => ({ ref: { kind, id }, label, created_at: now(), updated_at: now(), ...extra });
const term = (id, label) => item('terminal', id, label, { state: 'running', attached: 0 });
const app = (id, label, port = 8080) => item('app', id, label, { upstream: { kind: 'loopback', port, family: 'v4' }, published: true, reachability: 'reachable' });
const MACHINES = {
    m_01JDX5Q0Z8K3M4N5P6R7S8T9MA: { owner: 'u1', alias: 'alpha', resources: [term('trm_01JDX5Q0Z8K3M4N5P6R7S8T9TA', 'shell'),
        app('app_01JDX5Q0Z8K3M4N5P6R7S8T9A1', 'app one'), app('app_01JDX5Q0Z8K3M4N5P6R7S8T9A2', 'app two')] },
    m_01JDX5Q0Z8K3M4N5P6R7S8T9MB: { owner: 'u1', alias: 'beta', resources: [term('trm_01JDX5Q0Z8K3M4N5P6R7S8T9TB', 'shell'),
        app('app_01JDX5Q0Z8K3M4N5P6R7S8T9A3', 'app three')] },
    m_01JDX5Q0Z8K3M4N5P6R7S8T9MG: { owner: 'u2', alias: 'gamma', resources: [app('app_01JDX5Q0Z8K3M4N5P6R7S8T9A4', 'bob app')] },
};
// For own tabs only: the dashboard's sharing routes are not faked.
const SHARES = [
    { share_id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9S1', owner: 'u1', grantee: 'u2', machine: 'm_01JDX5Q0Z8K3M4N5P6R7S8T9MA', resource: 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9TA', role: 'terminal.typist' },
    { share_id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9S2', owner: 'u1', grantee: 'u2', machine: 'm_01JDX5Q0Z8K3M4N5P6R7S8T9MA', resource: 'app_01JDX5Q0Z8K3M4N5P6R7S8T9A1', role: 'app.user' },
];
const START_NAMES = JSON.stringify(Object.fromEntries(Object.entries(MACHINES).map(([id, m]) =>
    [id, { alias: m.alias, labels: Object.fromEntries(m.resources.map((r) => [r.ref.id, r.label])) }])));
// As the engine and the CP compare names.
const sameName = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();
const hostKeys = {};          // machine -> base64url device key, from the fake host
const hosts = {};             // machine -> control socket
const hostProto = {};         // machine -> the control versions its hello listed
const sessions = new Map();   // cookie -> session
const conns = new Map();      // cid -> connection
const addedTerminals = new Set(); // made by /__rt/terminals
// Hooks for the whole fake, not one session: what label hosts do.
let globalHooks = new Set();
// Harness only, for measuring an opening: a network in front of the label hosts and the API.
// rtt-<ms>: each label-host request and each permit request waits one round trip; bw-<bytes a
// ms>: a label-host body also waits its gzipped size over this; signal-<ms>: the CP's hop to the
// engine and back. None of them set: no wait.
function hookNum(prefix) {
    for (const h of globalHooks) if (h.startsWith(prefix)) return Number(h.slice(prefix.length)) || 0;
    return 0;
}
const gzSizes = new Map();
function netWait(name, body) {
    const rtt = hookNum('rtt-'), bw = hookNum('bw-');
    if (rtt === 0 && bw === 0) return 0;
    let n = gzSizes.get(name);
    if (n === undefined) {
        n = typeof body === 'string' || body instanceof Uint8Array ? gzipSync(body).length : 0;
        gzSizes.set(name, n);
    }
    return rtt + (bw > 0 ? n / bw : 0);
}
function later(ms, f) {
    if (ms <= 0) return f();
    setTimeout(f, ms);
}
const ownTab = () => globalHooks.has('own-tab');
// `sw-late-claim` plays a slow first visit: the worker claims nothing until
// the start page has `started`, then answers the next `claim` LATE_CLAIM_MS
// late. Each edit must match label-sw.js exactly once, or the fake stops.
const LATE_CLAIM_MS = 5000;
// `sw-next-installing` and `sw-next-waiting` serve a new version of the worker that stays in that
// state, where the real one passes through both at once; `sw-next-starting` one that says on a
// channel that it has begun to read the cookies, and does nothing else for 8 s, still starting.
const SW_NEXT = {
    'sw-next-installing': "self.addEventListener('install', (event) => event.waitUntil(new Promise(() => {})));",
    'sw-next-waiting': '',
    'sw-next-starting': "self.addEventListener('install', () => self.skipWaiting());",
};
const SW_STARTING = "\nnew BroadcastChannel('rt-next').postMessage('starting');\nfor (const until = Date.now() + 8000; Date.now() < until;);\n";
// `sw-sweep-fails` serves a worker whose sweep of session cookies fails while the origin's cache
// `bitbang-cookies` holds this.
const SWEEP_FAILS = '/__rt/sweep-fails';
const swNext = () => Object.keys(SW_NEXT).find((h) => globalHooks.has(h));
function workerAsHooked(body) {
    if (globalHooks.has('sw-sweep-fails')) {
        const sweep = 'async function sweepDue(clientId) {\n';
        if (body.split(sweep).length !== 2) throw new Error('sw-sweep-fails: the sweep is not in label-sw.js once');
        body = body.replace(sweep, () => `${sweep}    if (await caches.match('${SWEEP_FAILS}')) throw new Error('as asked');\n`);
    }
    const next = swNext();
    if (next !== undefined) {
        const install = "self.addEventListener('install', () => self.skipWaiting());";
        if (body.split(install).length !== 2) throw new Error(`${next}: the install handler is not in label-sw.js once`);
        body = body.replace(install, () => SW_NEXT[next]);
        if (next === 'sw-next-starting') {
            const read = 'const MAX_JAR_COOKIES = 500;\n';
            if (body.split(read).length !== 2) throw new Error(`${next}: the line after the read of the jar is not in label-sw.js once`);
            body = body.replace(read, () => read + SW_STARTING);
        }
    }
    if (!globalHooks.has('sw-late-claim')) return body;
    const edits = [
        ['    await self.clients.claim();\n', ''],
        ['        event.waitUntil(self.clients.claim());\n',
            `        if (self.rtStarted === true && self.rtClaim === undefined) self.rtClaim = setTimeout(() => self.clients.claim(), ${LATE_CLAIM_MS});\n`],
        ["    if (type === 'started') {\n", "    if (type === 'started') {\n        self.rtStarted = true;\n"],
    ];
    for (const [find, replace] of edits) {
        if (body.split(find).length !== 2) throw new Error(`sw-late-claim: ${JSON.stringify(find)} is not in label-sw.js once`);
        body = body.replace(find, replace);
    }
    return body;
}
const log = { shims: [], held: [], restarts: [], connections: [], logouts: [], client_errors: [], signaling_in: [], operations: [], secrets: [], claims: [], requests: [], workspace_puts: [], connection_refusals: [], user_refusals: [], renames: [], updates: [] };
// Everything this control plane was told: each request's line and Referer, each body read and each
// WebSocket text, a machine's as kind 'host', so a spec can show that something never reached it.
// The last WIRE_MAX.
const WIRE_MAX = 20000;
const wire = [];
globalThis.rtWire = (kind, text) => {
    wire.push({ at: now(), kind, text });
    if (wire.length > WIRE_MAX) wire.splice(0, wire.length - WIRE_MAX);
};
// The requests whose answer went out in full, apart from what this control plane was told.
const finished = [];
const EMPTY_WORKSPACE = { v: 1, tabs: [], layout: 'single', panes: ['', ''], focus: 0 };
const workspaces = new Map(); // user -> { revision, state }
// The link ceremony's meeting points, by rid: in memory, as the CP keeps them.
// { owner: user key or null for a machine's own link, enrol, shown, hello, reply, claimedBy, machine, expires }
const links = new Map();
const LINK_MS = 600_000;
// As the CP: a short session's own sign-in does not count, only a step-up that nothing has answered since.
const fresh = (s) => now() - s.auth_time <= 600_000 && (s.ends_at === undefined || s.stepped_up === true);

const id16 = () => encodeBase64Url(randomBytes(16));
function ulid() {
    const C = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
    let t = now(), s = '';
    for (let i = 0; i < 10; i++) { s = C[t % 32] + s; t = Math.floor(t / 32); }
    for (const b of randomBytes(16)) s += C[b % 32];
    return s;
}

async function loadHostKeys() {
    for (;;) {
        try {
            const r = await fetch(`${HOST_API}/machines`);
            Object.assign(hostKeys, await r.json());
            hostKeys.m_01JDX5Q0Z8K3M4N5P6R7S8T9MG ??= hostKeys.m_01JDX5Q0Z8K3M4N5P6R7S8T9MA;
            return;
        } catch { await new Promise((r) => setTimeout(r, 500)); }
    }
}

// As the engine answers an operation and a request for its secret: this fake stands in for the
// machine here, so it holds what the machine holds, its secret (epoch 1) and the fake host's
// signing key, made from the same seed. No spec is handed the secret: a page asks for it.
const b64u = (b) => Buffer.from(b).toString('base64url');
const machineSecret = (id) => createHash('sha256').update(`lem-rt-secret-${id}`).digest();
function machineSigner(id) {
    for (const seedId of [id, 'm_01JDX5Q0Z8K3M4N5P6R7S8T9MA']) {
        const seed = createHash('sha256').update(`lem-rt-device-${seedId}`).digest();
        const key = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' });
        const pub = key.export({ format: 'jwk' }).x;
        if (pub === hostKeys[id]) return key;
    }
    throw new Error(`fakecp: no signing key for ${id}`);
}
const str16 = (t) => { const b = Buffer.from(t, 'ascii'); const n = Buffer.alloc(2); n.writeUInt16BE(b.length); return Buffer.concat([n, b]); };
const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32BE(v); return b; };
const domain = (t) => Buffer.concat([Buffer.from(t, 'ascii'), Buffer.of(0)]);
const EPOCH = 1;
const secretBinding = (id) => Buffer.concat([str16(CP), str16(id), u32(1)]);
const opBinding = (id) => Buffer.concat([secretBinding(id), u32(EPOCH)]);
const opKey = (id, label) => Buffer.from(hkdfSync('sha256', machineSecret(id), Buffer.alloc(0), Buffer.concat([domain(label), opBinding(id)]), 32));
const requestHash = (request) => createHash('sha256').update(Buffer.concat([domain('lem-op-request-v1'), request])).digest();
function openOperation(id, request) {
    if (request.length !== 12 + 8192 + 16) throw new Error('fakecp: a request of another size');
    const d = createDecipheriv('aes-256-gcm', opKey(id, 'lem-op-args-v1'), request.subarray(0, 12));
    d.setAuthTag(request.subarray(request.length - 16));
    const pt = Buffer.concat([d.update(request.subarray(12, request.length - 16)), d.final()]);
    return pt.subarray(4, 4 + pt.readUInt32BE(0)).toString('utf8');
}
function sealReply(id, request, reply) {
    const pt = Buffer.alloc(32768);
    const doc = Buffer.from(JSON.stringify(reply));
    pt.writeUInt32BE(doc.length);
    doc.copy(pt, 4);
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', opKey(id, 'lem-op-reply-v1'), iv);
    c.setAAD(requestHash(request));
    const sealed = Buffer.concat([iv, c.update(pt), c.final(), c.getAuthTag()]);
    const msg = Buffer.concat([domain('lem-sealed-reply-v2'), opBinding(id), requestHash(request),
        createHash('sha256').update(sealed).digest()]);
    return { sealed: b64u(sealed), sig: b64u(sign(null, msg, machineSigner(id))) };
}
// The machine's secret sealed to the page's one-time key, and signed, as the engine answers.
function sealSecret(id, body) {
    const epk = Buffer.from(decodeBase64Url(body.epk));
    const mine = createECDH('prime256v1');
    const mepk = mine.generateKeys();
    const shared = mine.computeSecret(epk);
    const info = Buffer.concat([domain('lem-secret-v1'), secretBinding(id), epk, mepk]);
    const key = Buffer.from(hkdfSync('sha256', shared, Buffer.alloc(0), info, 32));
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', key, iv);
    c.setAAD(u32(EPOCH));
    const sealed = Buffer.concat([mepk, iv, c.update(machineSecret(id)), c.final(), c.getAuthTag()]);
    const msg = Buffer.concat([domain('lem-secret-reply-v2'), secretBinding(id), u32(EPOCH), epk,
        createHash('sha256').update(sealed).digest()]);
    return { sealed: b64u(sealed), epoch: EPOCH, sig: b64u(sign(null, msg, machineSigner(id))) };
}
const between = betweenMachines({ CP, hostKeys, machineSecret, now, ulid, str16, u32, domain, b64u });
// As the engine's log of answers: a request sent again under its key gets that answer again, and
// does not run twice.
const answered = new Map();

const problem = (res, status, code, title) => send(res, status,
    JSON.stringify({ type: 'about:blank', title, status, code }), { 'Content-Type': 'application/problem+json' });
const json = (res, status, name, body) => {
    validate(SCHEMA, 'http', name, body);
    send(res, status, JSON.stringify(body), { 'Content-Type': 'application/json' });
};

function readBody(req, cap = 32768) {
    return new Promise((resolve, reject) => {
        const parts = [];
        let n = 0;
        req.on('data', (c) => { n += c.length; if (n > cap) { reject(new Error('too large')); req.destroy(); } else parts.push(c); });
        req.on('end', () => {
            const text = Buffer.concat(parts).toString('utf8');
            if (req.rtLog) req.rtLog.body = text;
            globalThis.rtWire('body', text);
            resolve(text);
        });
        req.on('error', reject);
    });
}

function cookies(req) {
    const out = {};
    for (const part of (req.headers.cookie ?? '').split(';')) {
        const i = part.indexOf('=');
        if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
    }
    return out;
}

function session(req) {
    const s = sessions.get(cookies(req)['__Host-lem_session']);
    return s && !s.revoked ? s : null;
}

// As the CP: same-site fetches are refused too, so a label host cannot ride
// the Lax session cookie.
function originOk(req) {
    const site = req.headers['sec-fetch-site'];
    if (site === 'same-site' || site === 'cross-site') return false;
    if (req.method === 'GET' && req.headers.upgrade === undefined) return true;
    return req.headers.origin === CP;
}

const ownMachine = (s, id) => (MACHINES[id] && MACHINES[id].owner === s.user ? MACHINES[id] : null);

function serveDashboard(req, res, url) {
    const headers = {
        'Content-Security-Policy': CSP.d,
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), usb=(), serial=(), hid=(), payment=()',
        'Referrer-Policy': 'same-origin',
    };
    // As serve.go: a missing path with an extension is 404, without one (or under /workspaces/) index.html.
    let rel = url.pathname.replace(/^\/+/, '');
    let isFile = false;
    try { isFile = rel !== '' && !rel.includes('..') && statSync(join(DASH, rel)).isFile(); } catch { isFile = false; }
    if (!isFile) {
        if (extname(rel) !== '' && !rel.startsWith('workspaces/')) return send(res, 404, 'not found', headers);
        rel = 'index.html';
    }
    // Only index.html is read as text: a UTF-8 round trip would corrupt fonts and images.
    let body;
    try {
        body = rel === 'index.html' ? splice(readFileSync(join(DASH, rel), 'utf8')) : readFileSync(join(DASH, rel));
    } catch {
        return send(res, 404, 'not found', headers);
    }
    return send(res, 200, body, { ...headers, 'Content-Type': TYPES[extname(rel)] ?? 'application/octet-stream',
        'Cache-Control': rel === 'index.html' ? 'no-cache' : 'public, max-age=31536000, immutable' });
}

async function api(req, res, url) {
    const p = url.pathname;
    if (p.startsWith('/__rt/')) return testApi(req, res, url);
    if (p === '/auth/login' || p === '/auth/step-up') {
        const who = USERS[url.searchParams.get('as') ?? 'u1'] ? (url.searchParams.get('as') ?? 'u1') : 'u1';
        const cookie = encodeBase64Url(randomBytes(32));
        const was = session(req);
        const short = Number(cookies(req)['rt-short'] ?? 0);
        const stale = url.searchParams.get('stale') === '1';
        sessions.set(cookie, { cookie, user: who, sid: id16(), revoked: false, hooks: new Set(),
            auth_time: stale ? now() - 3600_000 : now(), sockets: new Set() });
        // As the CP: a step-up keeps the session and how long it lasts, under a new cookie.
        if (p === '/auth/step-up' && was !== null) {
            sessions.delete(was.cookie);
            sessions.set(cookie, Object.assign(was, { cookie, auth_time: now(), stepped_up: true }));
        } else if (short > 0) shorten(sessions.get(cookie), short);
        const rt = url.searchParams.get('return_to') ?? '/';
        const to = rt.length <= RETURN_TO.max_bytes && new RegExp(RETURN_TO.pattern).test(rt) ? rt : '/';
        res.writeHead(302, { Location: to, 'Set-Cookie': `__Host-lem_session=${cookie}; Path=/; Secure; HttpOnly; SameSite=Lax${sessions.get(cookie).ends_at === undefined ? '; Max-Age=2592000' : ''}` });
        return res.end();
    }
    if (!originOk(req)) return problem(res, 403, 'forbidden_origin', 'Forbidden origin');
    const s = session(req);
    if (p === '/auth/logout' && req.method === 'POST') {
        log.logouts.push({ at: now(), had_session: s !== null, keepalive_tab: req.headers['sec-fetch-mode'] ?? '' });
        if (s && s.hooks.has('logout-503')) return problem(res, 503, 'unavailable', 'Unavailable');
        if (s && s.hooks.has('logout-404')) return problem(res, 404, 'not_found', 'Not found');
        if (s) revoke(s);
        return send(res, 204, '');
    }
    if (s === null) return problem(res, 401, 'unauthenticated', 'Sign in');
    if (p === '/v1/session/trust' && req.method === 'POST') {
        // As the CP: a long session has nothing to answer, and a short one needs a step-up for it.
        if (s.ends_at === undefined || !fresh(s)) return problem(res, 401, 'reauth_required', 'Recent sign-in required');
        const cookie = encodeBase64Url(randomBytes(32));
        sessions.delete(s.cookie);
        s.cookie = cookie;
        delete s.ends_at;
        sessions.set(cookie, s);
        res.writeHead(204, { 'Set-Cookie': `__Host-lem_session=${cookie}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=2592000` });
        return res.end();
    }
    if (p === '/v1/session/untrust' && req.method === 'POST') {
        s.stepped_up = false;
        shorten(s, s.ends_at === undefined ? 12 * 3600_000 : s.ends_at - now());
        return send(res, 204, '');
    }
    const user = USERS[s.user];
    // As the real CP: every cookie route but /v1/me must name the page's user
    // in Lem-User, checked before the route runs.
    if (p !== '/v1/me') {
        const named = req.headers['lem-user'];
        if (typeof named !== 'string' || named === '') return problem(res, 400, 'bad_request', 'Bad request');
        if (named !== user.user_id) {
            log.user_refusals.push({ at: now(), user: s.user, named, path: p });
            return problem(res, 403, 'user_mismatch', 'Not this user');
        }
    }
    try {
        if (p === '/v1/me' && req.method === 'GET') {
            const u = { id: user.user_id, issuer: 'https://id.lem.test', name: user.display_name };
            if (user.email) u.email = user.email;
            // Session hook latest:<vX.Y.Z>: the release this control plane runs.
            const latest = [...s.hooks].map((h) => /^latest:(v.+)$/.exec(h)?.[1]).find((v) => v !== undefined);
            return json(res, 200, 'me.response', { user: u, tenant: { id: user.tenant_id, name: user.display_name },
                ...(s.ends_at === undefined ? { screen_half: screenHalf(s.sid) } : { short_session: { ends_at: s.ends_at } }),
                step_up_fresh: fresh(s), cp_origin: CP, session_id: sessionDiscriminator(s.sid),
                ...(ownTab() ? { own_tab: true } : {}),
                ...(latest === undefined ? {} : { latest_engine_version: latest }),
                // Session hook agent-view: the account's switch for the Agent view is on.
                ...(s.hooks.has('agent-view') ? { agent_view: true } : {}),
                panes: true });
        }
        if (p === '/v1/machines' && req.method === 'GET') {
            // Session hook engine:<machine>:<version>; without it no engine_version is sent.
            const version = (id) => [...s.hooks].map((h) => /^engine:([^:]+):(.+)$/.exec(h)).find((m) => m?.[1] === id)?.[2];
            const machines = Object.entries(MACHINES).filter(([, m]) => m.owner === s.user).map(([id, m]) => {
                const online = hosts[id] !== undefined || id === 'm_01JDX5Q0Z8K3M4N5P6R7S8T9MG';
                const v = version(id);
                const base = { machine_id: id, alias: m.alias, status: 'active', online, key_version: 1, ...between.listed(s.user, id, url.searchParams.get('held') === '1'), ...(v === undefined ? {} : { engine_version: v }) };
                return online ? base : { ...base, last_seen: now() - 120_000 };
            });
            // One a page added confirms at once, unless the spec says it never does (/__rt/links/mute), and comes online when the spec says (/__rt/links/online). Listed in
            // the session that added it alone, so no other spec finds it.
            for (const l of links.values())
                if (l.claimedIn === s.sid && l.reply !== null && l.mute !== true)
                    machines.push({ ...l.machine, status: 'active', online: l.online === true, ...(l.online === true ? {} : { last_seen: now() }) });
            return json(res, 200, 'machine.list.response', { machines });
        }
        const rm = /^\/v1\/machines\/([^/]+)\/resources$/.exec(p);
        if (rm && req.method === 'GET') {
            const m = ownMachine(s, decodeURIComponent(rm[1]));
            if (!m) return problem(res, 404, 'not_found', 'Not found');
            // Session hook old-terminals:<machine>: its terminals' program is from an older release.
            const lack = s.hooks.has(`old-terminals:${rm[1]}`) && url.searchParams.get('terminals') === '1' ? { terminals_lack: ['agents', 'folders'] } : {};
            return json(res, 200, 'resource.list.response', { machine_id: decodeURIComponent(rm[1]), state_id: 'AAAAAAAAAAAAAAAAAAAAAA', seq: 1, unknown: [], ...lack,
                ...between.resources(s.user, USERS[s.user].user_id, decodeURIComponent(rm[1]), m.resources) });
        }
        if (p === '/v1/workspace' && (req.method === 'GET' || req.method === 'PUT')) return await workspace(req, res, s);
        if (ownTab() && p.startsWith('/v1/tabs')) {
            const done = await tabs.dashboardRoute(req, res, url, s, req.method === 'POST' ? await readBody(req) : '');
            return done === null ? problem(res, 404, 'not_found', 'Not found') : done;
        }
        const lh = /^\/v1\/links\/([A-Za-z0-9_-]{22})$/.exec(p);
        if (lh && req.method === 'GET') {
            const l = visibleLink(s, lh[1]);
            if (!l) return problem(res, 404, 'not_found', 'Not found');
            if (l.hello === null) return send(res, 204, '');
            return json(res, 200, 'link.hello.response', l.hello);
        }
        if (req.method !== 'POST') return problem(res, 404, 'not_found', 'Not found');
        const text = await readBody(req);
        if (p === '/v1/links') {
            validateText(SCHEMA, 'http', 'link.open.request', text);
            const body = parseStrictJSON(text);
            // As the CP: an install line files a machine under this account, so it needs a recent sign-in.
            if (!fresh(s)) return problem(res, 401, 'reauth_required', 'Recent sign-in required');
            links.set(body.rid, { owner: s.user, enrol: true, shown: false, hello: null, reply: null,
                claimedBy: null, machine: null, expires: now() + LINK_MS });
            return send(res, 204, '');
        }
        const lc = /^\/v1\/links\/([A-Za-z0-9_-]{22})\/claim$/.exec(p);
        if (lc) {
            validateText(SCHEMA, 'http', 'link.claim.request', text);
            const body = parseStrictJSON(text);
            const l = visibleLink(s, lc[1]);
            if (!l || !(l.enrol || l.shown) || l.hello === null || body.tenant_id !== user.tenant_id) return problem(res, 404, 'not_found', 'Not found');
            if (l.shown && !fresh(s)) return problem(res, 401, 'reauth_required', 'Recent sign-in required');
            if (l.claimedBy !== null && l.claimedBy !== s.user) return problem(res, 409, 'conflict', 'Conflict');
            l.claimedBy = s.user;
            l.claimedIn = s.sid;
            l.machine ??= { machine_id: `m_${ulid()}`, key_version: 1, alias: body.alias };
            log.claims.push({ at: now(), rid: lc[1], user: s.user, tenant: body.tenant_id, ...l.machine });
            return json(res, 200, 'link.claim.response', l.machine);
        }
        const lr = /^\/v1\/links\/([A-Za-z0-9_-]{22})\/reply$/.exec(p);
        if (lr) {
            validateText(SCHEMA, 'http', 'link.reply.request', text);
            const l = visibleLink(s, lr[1]);
            if (!l) return problem(res, 404, 'not_found', 'Not found');
            if (l.reply !== null || ((l.enrol || l.shown) && l.claimedBy !== s.user)) return problem(res, 409, 'conflict', 'Conflict');
            l.reply = parseStrictJSON(text);
            return send(res, 204, '');
        }
        if (p === '/v1/connections') {
            const rtt = hookNum('rtt-');
            if (rtt > 0) await new Promise((r) => setTimeout(r, rtt));
            return createConnection(res, s, text);
        }
        if (p === '/v1/operations') {
            validateText(SCHEMA, 'http', 'operation.create.request', text);
            const body = parseStrictJSON(text);
            const m = ownMachine(s, body.machine_id);
            if (!m) return problem(res, 404, 'not_found', 'Not found');
            if (body.recent && !fresh(s)) return problem(res, 401, 'reauth_required', 'Recent sign-in required');
            // As the engine: the CP relays the sealed bytes, and only the machine opens them.
            const request = decodeBase64Url(body.request);
            const docText = openOperation(body.machine_id, request);
            validateText(SCHEMA, 'operation', null, docText);
            const doc = parseStrictJSON(docText);
            if (doc.key !== body.key) throw new Error('fakecp: the routing key is not the sealed one');
            json(res, 202, 'operation.create.response', { key: body.key });
            const once = `${body.machine_id}\n${body.key}`;
            if (answered.has(once)) {
                const was = answered.get(once);
                if (was !== null && was.request === body.request) setTimeout(() => toSession(s, was.msg), 50);
                return undefined;
            }
            answered.set(once, null);
            log.operations.push({ at: now(), machine: body.machine_id, doc, request_len: body.request.length });
            setTimeout(() => runOperation(s, body.machine_id, m, doc, request, (msg) => answered.set(once, { request: body.request, msg })), 50);
            return undefined;
        }
        if (p === '/v1/secrets') {
            validateText(SCHEMA, 'http', 'secret.create.request', text);
            const body = parseStrictJSON(text);
            const m = ownMachine(s, body.machine_id);
            if (!m) return problem(res, 404, 'not_found', 'Not found');
            log.secrets.push({ at: now(), machine: body.machine_id });
            json(res, 202, 'secret.create.response', { key: body.key, host_key: { pub: hostKeys[body.machine_id], key_version: 1 } });
            setTimeout(() => toSession(s, { type: 'secret.result', machine_id: body.machine_id, key: body.key, ...sealSecret(body.machine_id, body) }), 20);
            return undefined;
        }
        const gr = /^\/v1\/machines\/([^/]+)\/(?:grants\/([^/]+)\/revoke|copy-seen)$/.exec(p);
        if (gr) {
            if (!ownMachine(s, gr[1])) return problem(res, 404, 'not_found', 'Not found');
            if (gr[2] === undefined) {
                if (!fresh(s)) return problem(res, 401, 'reauth_required', 'Recent sign-in required');
                between.seen(s.user, gr[1]);
            } else between.revoke(s.user, gr[1], gr[2]);
            return send(res, 204, '');
        }
        const rn = /^\/v1\/machines\/([^/]+)\/rename$/.exec(p);
        if (rn) {
            // Offline machines can be renamed too.
            validateText(SCHEMA, 'http', 'machine.rename.request', text);
            const { alias } = parseStrictJSON(text);
            const id = decodeURIComponent(rn[1]);
            const m = ownMachine(s, id);
            if (!m) return problem(res, 404, 'not_found', 'Not found');
            if (alias.trim() === '') return problem(res, 400, 'bad_request', 'Bad request');
            const taken = Object.entries(MACHINES).some(([other, x]) => other !== id && x.owner === s.user && sameName(x.alias, alias));
            if (taken && !sameName(m.alias, alias)) return problem(res, 409, 'alias_taken', 'Name taken');
            log.renames.push({ at: now(), machine: id, from: m.alias, to: alias });
            m.alias = alias;
            return send(res, 204, '');
        }
        return problem(res, 404, 'not_found', 'Not found');
    } catch (e) {
        if (e instanceof WireError) return problem(res, 400, 'bad_request', 'Bad request');
        throw e;
    }
}

// As the CP: a browser's line is its user's only; a machine's own link is anyone's until claimed.
function visibleLink(s, rid) {
    const l = links.get(rid);
    if (!l || l.expires < now()) return null;
    if (l.shown) return l.claimedBy === null || l.claimedBy === s.user ? l : null;
    return l.owner === s.user ? l : null;
}

function createConnection(res, s, text, via = 'dashboard') {
    const user = USERS[s.user];
    validateText(SCHEMA, 'http', 'connection.create.request', text);
    const body = parseStrictJSON(text);
    // Refused before the machine is looked up, so nothing leaks about it.
    if (body.user_id !== user.user_id) {
        log.connection_refusals.push({ at: now(), user: s.user, named: body.user_id, machine: body.machine_id, resource: body.resource });
        return problem(res, 403, 'user_mismatch', 'Not this user');
    }
    const m = ownMachine(s, body.machine_id);
    // The machine's list of agent sessions, as the CP gives it: on the machine itself, and with no
    // relay until it is asked for.
    const list = body.sessions === true;
    const r = m?.resources.find((x) => x.ref.id === body.resource);
    if (!m || (!r && !list)) return problem(res, 404, 'not_found', 'Not found');
    const cid = id16();
    const jti = id16();
    const t = Math.floor(now() / 1000);
    const claims = { iss: CP, aud: `lem:machine:${body.machine_id}`, sub: user.user_id, ten: user.tenant_id, sid: s.sid, jti, cid,
        iat: t, nbf: t, exp: t + 60, pev: 0, mkv: 1, trn: body.transport, res: list ? body.machine_id : body.resource,
        act: list ? 'sessions.list' : r.ref.kind === 'app' ? 'app.open' : 'terminal.attach', cnf: { 'x5t#S256': body.fp_b }, pv: 1 };
    const enc = (o) => encodeBase64Url(new TextEncoder().encode(JSON.stringify(o)));
    const permit = `${enc({ alg: 'EdDSA', typ: 'lem-conn+jwt', kid: 'rt' })}.${enc(claims)}.${encodeBase64Url(new Uint8Array(64))}`;
    const ice_servers = list && body.transport === 'auto' ? [{ urls: [TURN.replace(/^turn:([^?]+).*$/, 'stun:$1')] }]
        : [{ urls: [TURN], username: 'rt', credential: 'rt-secret' }];
    conns.set(cid, { cid, session: s, machine: body.machine_id, resource: claims.res, jti, permit, transport: body.transport, ice_servers, socket: null });
    log.connections.push({ at: now(), cid, user: s.user, machine: body.machine_id, resource: claims.res, fp_b: body.fp_b, transport: body.transport, via, replaces: body.replaces ?? null });
    return json(res, 201, 'connection.create.response', { cid, permit, host_key: { pub: hostKeys[body.machine_id], key_version: 1 }, ice_servers });
}

async function workspace(req, res, s) {
    if (s.hooks.has('workspace-503')) return problem(res, 503, 'unavailable', 'Unavailable');
    const cur = workspaces.get(s.user) ?? { revision: 0, state: EMPTY_WORKSPACE };
    const userId = USERS[s.user].user_id;
    if (req.method === 'GET') return json(res, 200, 'workspace.response', { user_id: userId, ...cur });
    let text;
    try {
        text = await readBody(req, 32768);
    } catch {
        return problem(res, 413, 'too_large', 'Too large');
    }
    validateText(SCHEMA, 'http', 'workspace.put.request', text);
    const body = parseStrictJSON(text);
    if (body.user_id !== userId) return problem(res, 403, 'user_mismatch', 'Not this user');
    // The CP's rules beyond the schema.
    if (workspaceRule(body.state) !== 0) return problem(res, 400, 'bad_request', 'Bad request');
    log.workspace_puts.push({ at: now(), user: s.user, revision: body.revision, stored: body.revision === cur.revision, v: body.state.v,
        tabs: (body.state.v === 2 ? body.state.panes : body.state.tabs).length });
    if (body.revision !== cur.revision) {
        const conflict = { type: 'about:blank', title: 'Conflict', status: 409, code: 'conflict', user_id: userId, revision: cur.revision, state: cur.state };
        validate(SCHEMA, 'http', 'workspace.conflict', conflict);
        return send(res, 409, JSON.stringify(conflict), { 'Content-Type': 'application/problem+json' });
    }
    const next = { revision: cur.revision + 1, state: body.state };
    workspaces.set(s.user, next);
    return json(res, 200, 'workspace.put.response', { revision: next.revision });
}

function runOperation(s, machineId, m, doc, request, keep) {
    // The engine's one answer, sealed and signed: the CP relays it as it is.
    const result = (state, extra = {}) => {
        const reply = { key: doc.key, state, ...extra };
        validateType(SCHEMA, 'op_reply', reply);
        const msg = { type: 'operation.result', machine_id: machineId, key: doc.key, ...sealReply(machineId, request, reply) };
        keep(msg);
        toSession(s, msg);
    };
    // As the engine, on its own clock with its allowance: a request past its end, or with an end
    // too far ahead, does not run.
    if (now() > doc.not_after + 30_000 || doc.not_after > now() + 630_000) {
        return result('failed', { error: { code: 'expired', message: 'the request arrived after its end, or this machine\'s clock is off', retryable: false } });
    }
    const access = between.operate(s.user, machineId, doc);
    if (access !== null) return result(access.state, access.extra);
    if (doc.kind === 'terminal.create') {
        const id = `trm_${ulid()}`;
        m.resources.push(term(id, doc.args.label));
        addedTerminals.add(id);
        return result('succeeded', { target: { kind: 'terminal', id } });
    }
    if (doc.kind === 'terminal.stop') {
        const r = m.resources.find((x) => x.ref.id === doc.target.id);
        if (r) r.state = 'stopped';
        return result('succeeded', { target: doc.target });
    }
    if (doc.kind === 'app.create') {
        if (doc.args.port === 9999 && doc.args.listener_uid !== 999) {
            return result('failed', { error: { code: 'foreign_listener', message: 'Port 9999 is served by another user.', retryable: false, listener: { uid: 999, user: 'ollama' } } });
        }
        const id = `app_${ulid()}`;
        m.resources.push(app(id, doc.args.label, doc.args.port));
        return result('succeeded', { target: { kind: 'app', id } });
    }
    if (doc.kind === 'app.delete') {
        m.resources = m.resources.filter((x) => x.ref.id !== doc.target.id);
        return result('succeeded', { target: doc.target });
    }
    if (doc.kind === 'machine.update') {
        // As the engine: started, then back a second later on the new version. Session hook
        // update-busy: refused as one already running.
        log.updates.push({ at: now(), machine: machineId, version: doc.args.version });
        if (s.hooks.has('update-busy')) {
            return result('failed', { error: { code: 'busy', message: 'An update is already running on this machine.', retryable: true } });
        }
        setTimeout(() => {
            for (const h of [...s.hooks]) if (h.startsWith(`engine:${machineId}:`)) s.hooks.delete(h);
            s.hooks.add(`engine:${machineId}:lem-${doc.args.version}`);
        }, 1000);
        return result('succeeded');
    }
    if (doc.kind === 'terminals.restart') {
        s.hooks.delete(`old-terminals:${machineId}`);
        return result('succeeded');
    }
    if (doc.kind === 'terminal.rename' || doc.kind === 'app.rename') {
        // As the engine: renaming to its own name, recased, is not name_taken.
        const kind = doc.target.kind;
        const r = m.resources.find((x) => x.ref.id === doc.target.id && x.ref.kind === kind);
        if (!r) return result('failed', { error: { code: 'not_found', message: 'not found', retryable: false } });
        const label = doc.args.label;
        if (!sameName(r.label, label) && m.resources.some((x) => x !== r && x.ref.kind === kind && sameName(x.label, label))) {
            const noun = kind === 'terminal' ? 'a terminal' : 'an app';
            return result('failed', { error: { code: 'name_taken', message: `This machine already has ${noun} named ${label.trim()}.`, retryable: false } });
        }
        log.renames.push({ at: now(), machine: machineId, resource: r.ref.id, from: r.label, to: label });
        r.label = label;
        r.updated_at = now();
        return result('succeeded', { target: doc.target });
    }
    return undefined;
}

// Cookie rt-short=<ms>, set by a spec: a sign-in in that browser is short, and lasts that long.
function shorten(s, ms) {
    s.ends_at = now() + ms;
    const at = s.ends_at;
    setTimeout(() => {
        if (s.revoked || s.ends_at !== at) return;
        for (const ws of s.sockets) ws.close(4001, 'signed out');
        revoke(s);
    }, ms).unref();
}

function revoke(s) {
    s.revoked = true;
    tabs.signedOut(s);
    const ids = [...conns.values()].filter((c) => c.session === s).map((c) => c.jti);
    for (const [machine, h] of Object.entries(hosts)) {
        h.send(JSON.stringify({ v: 1, type: 'policy.revoke', id: ulid(), epoch: 0, permit_ids: ids.filter((j) => [...conns.values()].some((c) => c.jti === j && c.machine === machine)) }));
    }
    for (const ws of s.sockets) ws.close(4001, 'signed out');
}

function toBrowser(ws, msg) {
    const full = { v: 1, id: ulid(), ...msg };
    validate(SCHEMA, 'signaling', null, full);
    ws.send(JSON.stringify(full));
}
function toSession(s, msg) { for (const ws of s.sockets) toBrowser(ws, msg); }
function toHost(machine, msg) {
    const h = hosts[machine];
    if (!h) return;
    const full = { v: 1, id: ulid(), ...msg };
    validate(SCHEMA, 'control', null, full);
    h.send(JSON.stringify(full));
}

function signalingSocket(s, ws) {
    s.sockets.add(ws);
    ws.onclose = () => s.sockets.delete(ws);
    ws.onmessage = (text) => {
        let type;
        try { type = validateText(SCHEMA, 'signaling', null, text); } catch { return; }
        const msg = parseStrictJSON(text);
        log.signaling_in.push({ at: now(), user: s.user, type, cid: msg.cid ?? null, code: msg.code ?? null });
        if (type === 'heartbeat') return;
        if (type === 'connection.restart') return restartConnection(s, ws, msg.cid, conns.get(msg.cid));
        if (s.revoked) return;
        const c = conns.get(msg.cid);
        if (type === 'connection.open') return openConnection(c?.session === s ? c : undefined, ws, msg.cid);
        if (!c || c.session !== s) return;
        if (type === 'connection.answer') {
            toHost(c.machine, { type: 'connection.answer', cid: c.cid, sdp: msg.sdp });
        } else if (type === 'connection.ice') {
            toHost(c.machine, { type: 'connection.ice', cid: c.cid, candidate: msg.candidate });
        } else if (type === 'connection.client_error') {
            log.client_errors.push({ at: now(), cid: c.cid, code: msg.code });
        }
    };
}

// As the CP: whatever cannot be opened is answered, and the answer never says why.
function openConnection(c, ws, cid) {
    if (!c || c.socket !== null || !hosts[c.machine]) {
        if (c && c.socket === null) conns.delete(cid);
        toBrowser(ws, { type: 'connection.error', cid, code: 'rejected' });
        return;
    }
    c.socket = ws;
    later(hookNum('signal-'), () => toHost(c.machine, { type: 'connection.request', cid: c.cid, permit: c.permit, transport: c.transport, ice_servers: c.ice_servers }));
}

// The CP also checks the tab; the fake has one page per session. Refusals are
// uniform, an unknown cid's included, so a probe learns nothing.
function restartConnection(s, ws, cid, c) {
    const refuse = (why) => {
        log.restarts.push({ at: now(), cid, user: s.user, outcome: 'refused', why });
        toBrowser(ws, { type: 'connection.error', cid, code: 'rejected' });
    };
    if (!c || c.session !== s || s.revoked) return refuse('not this session\'s');
    if (!c.established) return refuse('not established');
    if (c.restartAt !== undefined && now() - c.restartAt < 5000) return refuse('within 5 s');
    if (s.hooks.has('restart-refuse')) return refuse('hook');
    if (!hosts[c.machine] || !(hostProto[c.machine] ?? [1]).includes(5)) return refuse('engine below version 5');
    c.restartAt = now();
    c.socket = ws;
    const ice_servers = [{ urls: [TURN], username: 'rt', credential: 'rt-secret' }];
    log.restarts.push({ at: now(), cid, user: s.user, outcome: 'restarting' });
    toBrowser(ws, { type: 'connection.restarting', cid, ice_servers });
    toHost(c.machine, { v: 5, type: 'connection.restart', cid, ice_servers });
    return undefined;
}

function hostSocket(machine, ws) {
    hosts[machine] = ws;
    ws.onclose = () => {
        if (hosts[machine] !== ws) return;
        delete hosts[machine];
        for (const c of [...conns.values()]) {
            if (c.machine !== machine || c.socket === null || c.established) continue;
            conns.delete(c.cid);
            toBrowser(c.socket, { type: 'connection.error', cid: c.cid, code: 'rejected' });
        }
    };
    ws.onmessage = (text) => {
        let type;
        try { type = validateText(SCHEMA, 'control', null, text); } catch (e) { console.warn('host message refused', e.message); return; }
        const msg = parseStrictJSON(text);
        if (type === 'hello') {
            hostProto[machine] = msg.proto;
            return;
        }
        const c = conns.get(msg.cid);
        if (!c || c.machine !== machine || c.socket === null) return;
        const hooks = c.session.hooks;
        if (type === 'connection.offer') {
            let sdp = msg.sdp;
            c.offers = (c.offers ?? 0) + 1;
            if (hooks.has('swap-fp-h') || (hooks.has('swap-fp-h-restart') && c.offers > 1)) {
                const fake = [...randomBytes(32)].map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join(':');
                sdp = sdp.replace(/a=fingerprint:sha-256 [0-9A-F:]+/gi, `a=fingerprint:sha-256 ${fake}`);
            }
            toBrowser(c.socket, { type: 'connection.offer', cid: c.cid, sdp, hp: msg.hp });
        } else if (type === 'connection.ice') {
            toBrowser(c.socket, { type: 'connection.ice', cid: c.cid, candidate: msg.candidate });
        } else if (type === 'connection.error') {
            toBrowser(c.socket, { type: 'connection.error', cid: c.cid, code: 'rejected' });
        } else if (type === 'connection.established') {
            c.established = true;
            toBrowser(c.socket, { type: 'connection.established', cid: c.cid });
            if (hooks.has('closed-storm')) {
                setTimeout(() => toBrowser(c.socket, { type: 'connection.closed', cid: c.cid, reason: 'peer' }), 300);
            }
        } else if (type === 'connection.closed') {
            c.established = false;
            toBrowser(c.socket, { type: 'connection.closed', cid: c.cid, reason: msg.reason });
        } else if (type === 'connection.disconnected') {
            toBrowser(c.socket, { type: 'connection.disconnected', cid: c.cid });
        }
    };
}

// Mirrors serve.go Label. Label hosts never read cookies.
function serveLabel(req, res, url, host) {
    const kind = host[0] === 'a' ? 'app' : 'terminal';
    const p = url.pathname;
    if (process.env.RT_DEBUG) console.log('label', host.slice(0, 6), req.method, url.pathname + url.search, 'dest=' + req.headers['sec-fetch-dest'], 'mode=' + req.headers['sec-fetch-mode'], 'site=' + req.headers['sec-fetch-site'], 'sw=' + req.headers['service-worker']);
    if (req.method !== 'GET' && req.method !== 'HEAD') return refuse(res);
    if (req.headers['service-worker'] === 'script' && (p !== '/__bitbang__/label-sw.js' || url.search !== '' || kind !== 'app')) return refuse(res);
    // Another build's files are refused, never served (serve.go Label).
    const versioned = kind === 'terminal' && p.startsWith('/__bitbang__/b/');
    if (versioned && p.split('/')[3] !== filesStamp()) return refuse(res);
    if (p.startsWith('/__bitbang__/')) {
        const name = versioned ? p.split('/').slice(4).join('/') : p.slice('/__bitbang__/'.length);
        if (!allowed(kind, name) || (url.search !== '' && name === 'label-sw.js')) return refuse(res);
        // refuse-xterm: the terminal's xterm.js does not load.
        if (name === 'vendor/xterm-6.0.0/lib/xterm.js' && globalHooks.has('refuse-xterm')) return refuse(res);
        if (name === 'label-sw.js' && globalHooks.has('sw-missing')) return refuse(res);
        // sw-hang: the next worker's importScripts gets no answer, so its register() hangs. Once.
        if (name === 'runtime-common.js' && globalHooks.has('sw-hang') && /\/label-sw\.js$/.test(req.headers.referer ?? '')) {
            globalHooks.delete('sw-hang');
            return;
        }
        // What the control plane learns of an app page from its shims' requests.
        if (name === 'device-shim.js' || name === 'ws-shim.js') log.shims.push({ at: now(), host, name, referer: req.headers.referer ?? '' });
        let body;
        try { body = runtimeFile(name, versioned); } catch { return refuse(res); }
        if (name === 'label-sw.js') body = workerAsHooked(body);
        // The switch and the hook change the body, so they change the ETag.
        const etag = `"${BUILD}${ownTab() ? '-t' : ''}${globalHooks.has('sw-late-claim') ? '-c' : ''}${swNext() === undefined ? '' : `-${swNext()}`}"`;
        const headers = { 'Content-Type': TYPES[extname(name)] ?? 'application/octet-stream', 'Cross-Origin-Resource-Policy': 'same-origin',
            'Cache-Control': versioned ? 'public, max-age=31536000, immutable' : 'no-cache', ETag: etag };
        if (name === 'label-sw.js') headers['Service-Worker-Allowed'] = '/';
        if (req.headers['if-none-match'] === etag) return later(hookNum('rtt-'), () => send(res, 304, '', headers));
        // hold-xterm-<ms>: xterm.js goes out that much later, and when it went is logged.
        const hold = name === 'vendor/xterm-6.0.0/lib/xterm.js' ? hookNum('hold-xterm-') : 0;
        return later(netWait(name, body) + hold, () => {
            if (hold > 0) log.held.push({ at: now(), name });
            send(res, 200, body, headers);
        });
    }
    const page = (file, base, start, tabToo = true) => {
        // A worker's re-fetch (dest empty) is refused too, not only a top-level load.
        if (req.headers['sec-fetch-dest'] !== 'iframe') return refuse(res);
        let csp = tabToo && ownTab() ? `${base} ${CSP.tab.replace('{core}', host.slice(1))}` : base;
        // Harness only: plays a browser that ignores frame-ancestors, so a spec
        // sees the frame's own parent check alone.
        if (globalHooks.has('no-ancestors')) csp = csp.replace(/; frame-ancestors [^;]*$/, '');
        const body = runtimeFile(file);
        return later(netWait(file, body), () => send(res, 200, body, { 'Content-Type': TYPES['.html'], 'Content-Security-Policy': csp,
            'Origin-Agent-Cluster': '?1', 'Cache-Control': 'no-cache', ...(start ? { 'Referrer-Policy': 'same-origin' } : {}) }));
    };
    if (kind === 'app' && p === '/__bb/clear' && globalHooks.has('clear-refuse')) return refuse(res);
    if (kind === 'app' && p === '/__bb/clear') return page('clear.html', CSP.clear, false);
    if (kind === 'terminal' && p === '/__bb/term') return page('term.html', CSP.term, false);
    if (kind === 'terminal' && p === '/__bb/machine') return page('machine.html', CSP.machine, false, false);
    const topLevel = req.headers['sec-fetch-dest'] === 'document' && req.headers['sec-fetch-mode'] === 'navigate';
    if (kind === 'app' && ownTab() && (p === '/__bb/open' || (!p.startsWith('/__bb/') && topLevel)))
        return openPage(res);
    if (kind === 'app' && (!p.startsWith('/__bb/') || p === '/__bb/start')) return page('label-start.html', CSP.start, true);
    return refuse(res);
}

// Plays whatever parent a spec needs, right or wrong; a real t host serves Lem's shell.
const SHELL_HOST = new RegExp(`^[b-qs-z][a-z2-7]{20}\\.${SUFFIX.replaceAll('.', '\\.')}$`);

// u1's newest live session stands in for the tab session a real shell would hold.
function fixtureSession(req, host) {
    if (req.headers.origin !== `https://${host}`) return null;
    const live = [...sessions.values()].filter((x) => !x.revoked && x.user === 'u1');
    return live.at(-1) ?? null;
}

async function serveShellFixture(req, res, url, host) {
    if (url.pathname === '/__rt-tab/connections' && req.method === 'POST') {
        const s = fixtureSession(req, host);
        if (s === null || req.headers['sec-fetch-site'] !== 'same-origin') return problem(res, 403, 'forbidden_origin', 'Forbidden origin');
        try {
            return createConnection(res, s, await readBody(req), 'tab-fixture');
        } catch (e) {
            if (e instanceof WireError) return problem(res, 400, 'bad_request', 'Bad request');
            throw e;
        }
    }
    if (req.method !== 'GET' || url.pathname.startsWith('/__rt-tab/')) return send(res, 404, 'not found');
    return send(res, 200, readFileSync(new URL('./tab/shell.html', import.meta.url), 'utf8'),
        { 'Content-Type': TYPES['.html'], 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
}

function serveEvil(req, res, url) {
    // On another site: a parent no label admits.
    if (url.pathname === '/tab-shell.html') {
        return send(res, 200, readFileSync(new URL('./tab/shell.html', import.meta.url), 'utf8'), { 'Content-Type': TYPES['.html'], 'Referrer-Policy': 'no-referrer' });
    }
    const dir = new URL('./evil/', import.meta.url);
    const name = url.pathname.replace(/^\/+/, '') || 'index.html';
    if (!/^[a-z0-9-]+\.html$/.test(name)) return send(res, 200, '<!doctype html><title>evil</title><p>evil landing</p>', { 'Content-Type': TYPES['.html'] });
    try {
        return send(res, 200, readFileSync(new URL(name, dir), 'utf8'), { 'Content-Type': TYPES['.html'] });
    } catch {
        return send(res, 404, 'not found');
    }
}

async function testApi(req, res, url) {
    if (url.pathname.startsWith('/__rt/tab/')) {
        const done = await tabs.testApi(req, res, url);
        return done === null ? send(res, 404, 'not found') : done;
    }
    if (url.pathname === '/__rt/answered') {
        const since = Number(url.searchParams.get('since'));
        return send(res, 200, JSON.stringify(finished.filter((a) => a.at >= since).map((a) => a.url)), { 'Content-Type': 'application/json' });
    }
    if (url.pathname === '/__rt/wire') {
        const since = Number(url.searchParams.get('since') ?? 0);
        return send(res, 200, JSON.stringify(wire.filter((w) => w.at >= since)), { 'Content-Type': 'application/json' });
    }
    if (url.pathname === '/__rt/state') {
        return send(res, 200, JSON.stringify({ ...log, build: BUILD, hosts: Object.keys(hosts), host_keys: Object.keys(hostKeys) }), { 'Content-Type': 'application/json' });
    }
    if (url.pathname === '/__rt/links/hello' && req.method === 'POST') {
        // The engine's first message, as POST /v1/enrollments files it: on a line a browser opened
        // (shown false), or on the link the machine shows (shown true), which this opens.
        const body = JSON.parse(await readBody(req));
        const hello = { kind: 'machine', keys: body.keys, mac: body.mac, sealed: body.sealed };
        validate(SCHEMA, 'http', 'link.hello.response', hello);
        if (body.shown) {
            links.set(body.rid, { owner: null, enrol: false, shown: true, hello, reply: null, claimedBy: null, machine: null, expires: now() + LINK_MS });
            return send(res, 204, '');
        }
        const l = links.get(body.rid);
        if (!l || l.hello !== null) return send(res, 409, 'no open line, or answered');
        l.hello = hello;
        return send(res, 204, '');
    }
    if (url.pathname === '/__rt/links/reply') {
        // What the engine would be given: the reply, once one came.
        const l = links.get(url.searchParams.get('rid') ?? '');
        if (!l || l.reply === null) return send(res, 204, '');
        return send(res, 200, JSON.stringify({ ...l.reply, machine: l.machine }), { 'Content-Type': 'application/json' });
    }
    if (url.pathname === '/__rt/links/mute' && req.method === 'POST') {
        const l = links.get(url.searchParams.get('rid') ?? '');
        if (!l) return send(res, 404, 'no such link');
        l.mute = true;
        return send(res, 204, '');
    }
    if (url.pathname === '/__rt/links/online' && req.method === 'POST') {
        const l = links.get(url.searchParams.get('rid') ?? '');
        if (!l || l.reply === null) return send(res, 409, 'not added');
        l.online = true;
        return send(res, 204, '');
    }
    if (url.pathname === '/__rt/requests/reset' && req.method === 'POST') {
        log.requests.length = 0;
        return send(res, 204, '');
    }
    if (url.pathname === '/__rt/hooks' && req.method === 'POST') {
        const s = session(req);
        if (!s) return problem(res, 401, 'unauthenticated', 'Sign in');
        const body = JSON.parse(await readBody(req));
        s.hooks = new Set(body.hooks);
        return send(res, 204, '');
    }
    if (url.pathname === '/__rt/global-hooks' && req.method === 'POST') {
        globalHooks = new Set(JSON.parse(await readBody(req)).hooks);
        return send(res, 204, '');
    }
    if (url.pathname === '/__rt/close-connections' && req.method === 'POST') {
        // As a restarting engine does.
        const s = session(req);
        if (!s) return problem(res, 401, 'unauthenticated', 'Sign in');
        for (const c of conns.values()) {
            if (c.session === s && c.socket !== null) toBrowser(c.socket, { type: 'connection.closed', cid: c.cid, reason: 'peer' });
        }
        return send(res, 204, '');
    }
    if (url.pathname === '/__rt/drop-signaling' && req.method === 'POST') {
        // As a restarting control plane does.
        for (const s of sessions.values()) for (const ws of [...s.sockets]) ws.close(4000, 'restart');
        return send(res, 204, '');
    }
    if (url.pathname === '/__rt/between' && req.method === 'POST') {
        const s = session(req);
        if (!s) return problem(res, 401, 'unauthenticated', 'Sign in');
        const said = JSON.parse(await readBody(req));
        if (said !== null) between.say(s.user, said);
        return send(res, 200, JSON.stringify(between.now(s.user)), { 'Content-Type': 'application/json' });
    }
    if (url.pathname === '/__rt/names/reset' && req.method === 'POST') {
        between.reset();
        for (const [id, n] of Object.entries(JSON.parse(START_NAMES))) {
            MACHINES[id].alias = n.alias;
            for (const r of MACHINES[id].resources) if (n.labels[r.ref.id] !== undefined) r.label = n.labels[r.ref.id];
        }
        return send(res, 204, '');
    }
    if (url.pathname === '/__rt/workspaces/reset' && req.method === 'POST') {
        workspaces.clear();
        return send(res, 204, '');
    }
    if (url.pathname === '/__rt/workspaces') {
        return send(res, 200, JSON.stringify(Object.fromEntries(workspaces)), { 'Content-Type': 'application/json' });
    }
    if (url.pathname === '/__rt/terminals' && req.method === 'POST') {
        const body = JSON.parse(await readBody(req));
        const m = MACHINES[body.machine];
        if (!m || !Number.isInteger(body.count) || body.count < 1 || body.count > 40) return send(res, 400, 'bad request');
        const made = [];
        for (let i = 0; i < body.count; i++) {
            const label = `p${String(m.resources.filter((r) => r.label.startsWith('p')).length + 1).padStart(2, '0')}`;
            const id = `trm_${ulid()}`;
            m.resources.push(term(id, label));
            addedTerminals.add(id);
            made.push({ machine: body.machine, id, label });
        }
        return send(res, 200, JSON.stringify(made), { 'Content-Type': 'application/json' });
    }
    if (url.pathname === '/__rt/terminals/reset' && req.method === 'POST') {
        // The specs share one fake: what a spec added must not show in the next one's lists.
        for (const m of Object.values(MACHINES)) m.resources = m.resources.filter((r) => !addedTerminals.has(r.ref.id));
        addedTerminals.clear();
        return send(res, 204, '');
    }
    if (url.pathname === '/__rt/sessions') {
        return send(res, 200, JSON.stringify([...sessions.values()].map((s) => ({ user: s.user, sid: s.sid, revoked: s.revoked }))), { 'Content-Type': 'application/json' });
    }
    return send(res, 404, 'not found');
}

// Lem's real tab shell on t hosts, instead of the fixture.
const lemShell = () => ownTab() && globalHooks.has('lem-shell');
const tabs = ownTabs({ CP, SUFFIX, DASH, SCHEMA, USERS, MACHINES, SHARES, sessions, conns, hosts, hostKeys, TURN, log, TYPES,
    send, problem, json, readBody, refuse, splice, toBrowser, toHost, openConnection, restartConnection, validate, validateText, parseStrictJSON, WireError,
    originCore, encodeBase64Url, decodeBase64Url, on: lemShell });

async function handle(req, res) {
    const host = (req.headers.host ?? '').toLowerCase().replace(/:443$/, '');
    const url = new URL(req.url, `https://${host}`);
    if (!url.pathname.startsWith('/__rt/')) {
        globalThis.rtWire('request', `${req.method} https://${host}${req.url} referer=${req.headers.referer ?? ''}`);
        res.on('finish', () => {
            finished.push({ at: now(), url: `https://${host}${req.url}` });
            if (finished.length > WIRE_MAX) finished.shift();
        });
    }
    try {
        if (host === D_HOST) {
            // What reaches the control plane, for the specs that check what a page sends it.
            if (!url.pathname.startsWith('/__rt/')) {
                req.rtLog = { at: now(), method: req.method, url: req.url, referer: req.headers.referer ?? '', body: '' };
                log.requests.push(req.rtLog);
                if (log.requests.length > 5000) log.requests.shift();
            }
            if (url.pathname.startsWith('/v1/') || url.pathname.startsWith('/auth/') || url.pathname.startsWith('/__rt/')) return await api(req, res, url);
            return serveDashboard(req, res, url);
        }
        if (isOriginHost(host, SUFFIX)) return serveLabel(req, res, url, host);
        if (lemShell() && tabs.isTabHost(host)) return await tabs.serveTabHost(req, res, url, host);
        if (SHELL_HOST.test(host)) return await serveShellFixture(req, res, url, host);
        // evil.<suffix> plays a frame navigated to a foreign origin that D's
        // frame-src still admits; a real CP answers such hosts with 404.
        if (host === 'evil.test' || host === `evil.${SUFFIX}`) return serveEvil(req, res, url);
        return send(res, 404, 'not a Lem host');
    } catch (e) {
        console.error(e);
        if (!res.headersSent) send(res, 500, 'error');
        return undefined;
    }
}

const tls = { key: readFileSync('/certs/server.key'), cert: readFileSync('/certs/server.fullchain.crt') };
const server = createHttps(tls, handle);
server.on('upgrade', (req, socket) => {
    const host = (req.headers.host ?? '').toLowerCase();
    const url = new URL(req.url, `https://${host}`);
    globalThis.rtWire('upgrade', `GET https://${host}${req.url} referer=${req.headers.referer ?? ''}`);
    if (lemShell() && tabs.isTabHost(host) && url.pathname === '/__lem/tab/signaling') {
        tabs.upgrade(req, socket, accept);
        return;
    }
    if (SHELL_HOST.test(host) && url.pathname === '/__rt-tab/signaling') {
        const fs = fixtureSession(req, host);
        const ws = fs === null ? null : accept(req, socket);
        if (fs === null) socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
        else if (ws) signalingSocket(fs, ws);
        return;
    }
    const s = session(req);
    if (host !== D_HOST || url.pathname !== '/v1/signaling' || s === null || !originOk(req)) {
        socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
        return;
    }
    const ws = accept(req, socket);
    if (!ws) return;
    // In the query: a browser cannot set an upgrade's headers.
    const named = url.searchParams.getAll('user');
    if (named.length !== 1 || named[0] === '') { ws.close(4002, 'no user'); return; }
    if (named[0] !== USERS[s.user].user_id) {
        log.user_refusals.push({ at: now(), user: s.user, named: named[0], path: url.pathname });
        ws.close(4003, 'not this user');
        return;
    }
    signalingSocket(s, ws);
});
// Node closes a connection idle for 6 s, and a test's next request may be on its way just then.
server.keepAliveTimeout = 0;
server.listen(443, () => console.log(`fakecp: https on 443, build ${BUILD}`));

// Plain WebSocket: it runs on the harness's internal network only.
const control = createHttp((req, res) => send(res, 404, ''));
control.on('upgrade', (req, socket) => {
    const url = new URL(req.url, 'http://fakecp');
    const machine = url.searchParams.get('machine');
    if (url.pathname !== '/v1/engine/control' || !MACHINES[machine]) { socket.destroy(); return; }
    const ws = accept(req, socket, 'host');
    if (ws) hostSocket(machine, ws);
});
control.listen(8090);
await loadHostKeys();
console.log('fakecp: host keys', Object.keys(hostKeys).join(', '));

export { originHost };
