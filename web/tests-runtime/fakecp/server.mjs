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
 * A fake control plane for the browser runtime harness (web/tests-runtime).
 * NOT the control plane: it has no OIDC (sign-in is one redirect), no
 * database and no signed permits. What it does do is serve, by Host, exactly
 * what ADR-0003 says the control plane serves, with the headers it says:
 *
 *   app.lem.test     the dashboard (D), its API and signaling (the wire
 *                    contract's http and signaling channels, validated with
 *                    lem-wire.js against schema.json)
 *   a<core>.u.lem.test   /__bb/start, /__bb/clear, the label worker and the
 *                    runtime files; the refusal page for anything else
 *   r<core>.u.lem.test   /__bb/term and its files; no worker
 *   t<core>.u.lem.test, and x<core> (any label-shaped host whose first
 *                    letter is neither a nor r)   a harness fixture that
 *                    plays a tab shell (tab/shell.html; NOT Lem's shell,
 *                    ADR-0014 step 4), with a harness-only connection route
 *                    and signaling socket for it under /__rt-tab/
 *
 * Label hosts and the dashboard's headers mirror the real control plane's
 * internal/cp/serve/serve.go (branch feat/control-live): the same dest, host
 * and path rules, headers and CSP per role, and the same refusal page.
 *   evil.test        hostile pages
 *
 * and it relays connection messages to the fake host over the control
 * channel, by cid, only for the session that opened them. Test hooks
 * (per session) and logs live under app.lem.test/__rt/.
 *
 * RT_MUTATE names entries of mutations.json to apply to what is served:
 * each removes one security control, so a spec can show it fails without it.
 *
 * The ICE restart (ADR-0017): signaling connection.restart takes an
 * established connection of the same session back on the asking socket,
 * as the CP does for the same user, session and tab (no probe of a live
 * holder here: the fake has one page per session), and only where the
 * machine's engine said it speaks control version 5; anything else gets
 * the uniform connection.error. Session hooks: restart-refuse refuses every
 * restart; swap-fp-h-restart swaps fp_H in a restart's offer only.
 *
 * Own tabs (ADR-0014) are the control plane's deployment switch, off by
 * default as there: the global hook "own-tab" turns it on, which splices
 * __LEM_OWN_TAB__ "on" into the runtime and names each label page's own tab
 * shell in its frame-ancestors, as serve.go does with Options.OwnTab.
 */

import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { createServer as createHttp } from 'node:http';
import { createServer as createHttps } from 'node:https';
import { extname, join } from 'node:path';
import { ownTabs } from './tabs.mjs';
import { selfCheck, workspaceRule } from './workspace.mjs';
import { accept } from './ws.mjs';

// me.response's session_id as the real CP derives it (auth.SessionDiscriminator).
const sessionDiscriminator = (sid) =>
    'sd_' + createHash('sha256').update('lem-session-discriminator-v1\0' + sid).digest('base64url').slice(0, 20);

const RUNTIME = process.env.RUNTIME_DIR ?? '/srv/runtime';
const DASH = process.env.DASHBOARD_DIR ?? '/srv/dashboard';
const SCHEMA = JSON.parse(readFileSync(process.env.SCHEMA ?? '/srv/schema.json', 'utf8'));
// The CP's workspace checks, as shared vectors: the fake's own must agree
// with every case before it serves anything (workspace.mjs).
selfCheck(JSON.parse(readFileSync(process.env.WORKSPACE_VECTORS ?? '/srv/workspace-v2.json', 'utf8')));
const { validate, validateText, parseStrictJSON, WireError } = await import(`${RUNTIME}/lem-wire.js`);
const { isOriginHost, originHost, originCore } = await import(`${RUNTIME}/lem-label.js`);
const { decodeBase64Url, encodeBase64Url } = await import(`${RUNTIME}/lem-protocol.js`);

const CP = 'https://app.lem.test';
const D_HOST = 'app.lem.test';
// The label hosts' suffix: same-site with the dashboard here by default;
// ADR-0015's measurements (scripts/panes-measure.sh) serve them on another
// site, as lemhosted.app is to app.lem.gg.
const SUFFIX = process.env.RT_LABEL_SUFFIX || 'u.lem.test';
const TURN = process.env.TURN_URL ?? 'turn:172.30.232.20:3478?transport=udp';
const HOST_API = process.env.HOST_API ?? 'http://fakehost:8091';

// ---- mutations ----------------------------------------------------------------

const MUTATIONS = JSON.parse(readFileSync(new URL('./mutations.json', import.meta.url), 'utf8'));
const ACTIVE = (process.env.RT_MUTATE ?? '').split(',').filter(Boolean).map((name) => {
    const m = MUTATIONS[name];
    if (!m) throw new Error(`unknown mutation ${name}`);
    return { name, ...m };
});

function mutate(where, text) {
    for (const m of ACTIVE) {
        if (m.target !== where && !(m.target === 'dashboard' && where.startsWith('dashboard:'))) continue;
        for (const e of m.edits) text = text.split(e.find).join(e.replace);
    }
    return text;
}

// ---- files ----------------------------------------------------------------------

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
const BUILD = createHash('sha256').update(runtimeFiles.map((f) => readFileSync(join(RUNTIME, f))).reduce(
    (a, b) => Buffer.concat([a, b]), Buffer.alloc(0))).digest('hex').slice(0, 12);

function splice(text) {
    return text.replaceAll('__BB_BUILD__', BUILD).replaceAll('__LEM_PUBLIC_ORIGIN__', CP)
        .replaceAll('__LEM_OWN_TAB__', ownTab() ? 'on' : '')
        .replaceAll('__LEM_ORIGIN_SUFFIX__', SUFFIX).replaceAll('__LEM_ORIGIN_PORT__', '')
        .replaceAll('__LEM_INSTALL__', 'curl -fsSL https://lem.gg/install.sh | sh -s -- --cp https://app.lem.test')
        .replaceAll('__LEM_SITE__', '')
        .replaceAll('__LEM_STAGING__', '')
        .replaceAll('__LEM_PROVIDERS__', '[{&quot;slug&quot;:&quot;fake&quot;,&quot;name&quot;:&quot;Fake CP&quot;}]');
}

function runtimeFile(name) {
    return splice(mutate(`runtime:${name}`, readFileSync(join(RUNTIME, name), 'utf8')));
}

// What each kind of label host serves under /__bitbang__/ (ADR-0003 §8.4);
// serve.go sharedFiles, roleFiles, rVendor.
const COMMON = ['lem-frame.js', 'lem-label.js', 'lem-config.js', 'lem-protocol.js', 'lem-wire.js', 'lem-wire-frame.js', 'connection.js'];
const A_FILES = new Set([...COMMON, 'label-sw.js', 'runtime-common.js', 'app-frame.js', 'device-shim.js', 'ws-shim.js', 'clear.js']);
const R_FILES = new Set([...COMMON, 'term.js', 'keybar.js', 'term.css']);
const R_VENDOR = ['vendor/xterm-6.0.0/', 'vendor/addon-fit-0.11.0/', 'vendor/addon-webgl-0.19.0/',
    'vendor/addon-search-0.16.0/', 'vendor/addon-web-links-0.12.0/', 'vendor/addon-unicode-graphemes-0.4.0/'];
const allowed = (kind, name) => (kind === 'app' ? A_FILES.has(name) : R_FILES.has(name) || R_VENDOR.some((v) => name.startsWith(v)));

// ---- headers (ADR-0003 §9.2) -------------------------------------------------------

// serve.go New (dashCSP) and Label. No report-uri: O-14 observes violations
// in every frame (tests/lib/rt.ts watchCsp), which works on every engine.
const D_CSP = `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' wss://${D_HOST}; `
    + `frame-src https://*.${SUFFIX}; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`;
const CSP_SERVED = {
    d: D_CSP,
    start: `script-src 'self'; frame-src 'self'; frame-ancestors ${CP}`,
    term: `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; `
        + `frame-src 'none'; worker-src 'none'; frame-ancestors ${CP}`,
    clear: `script-src 'self'; frame-ancestors ${CP}`,
    // With own tabs on, one more ancestor on each label page above: the
    // page's own tab shell, {core} being its host after the prefix.
    tab: 'https://t{core}',
};

// Startup: every edit of every entry (not only the active ones) must match
// what is served exactly as many times as it says ("count", default 1). An
// edit that matches nothing removes nothing; one that matched two sites and
// now matches one (code was put between its lines at the other) removes half
// the control and leaves a mutation run passing for the wrong reason. Checked
// on every run, so a change that moves a control's text fails the suite, not
// a later mutation run.
{
    const dash = walk(DASH).filter((f) => f.endsWith('.js')).map((f) => readFileSync(join(DASH, f), 'utf8'));
    const served = (target) => {
        if (target === 'dashboard') return dash;
        if (target.startsWith('runtime:')) return [readFileSync(join(RUNTIME, target.slice('runtime:'.length)), 'utf8')];
        if (target.startsWith('csp:') && Object.hasOwn(CSP_SERVED, target.slice('csp:'.length))) return [CSP_SERVED[target.slice('csp:'.length)]];
        return null;
    };
    const wrong = [];
    for (const [name, m] of Object.entries(MUTATIONS)) {
        const texts = served(m.target);
        if (texts === null) { wrong.push(`${name}: unknown target ${m.target}`); continue; }
        for (const e of m.edits) {
            const want = e.count ?? 1;
            const got = texts.reduce((n, t) => n + t.split(e.find).length - 1, 0);
            if (got !== want) wrong.push(`${name}: ${JSON.stringify(e.find)} matches ${got} time(s) in ${m.target}, not ${want}`);
        }
    }
    if (wrong.length > 0) throw new Error(`mutations.json does not fit what is served:\n  ${wrong.join('\n  ')}`);
    for (const m of ACTIVE) console.log(`MUTATION ACTIVE: ${m.name} (${m.control})`);
}

const CSP = Object.fromEntries(Object.entries(CSP_SERVED).map(([k, v]) => [k, mutate(`csp:${k}`, v)]));

function send(res, status, body, headers = {}) {
    res.writeHead(status, { 'X-Content-Type-Options': 'nosniff', ...headers });
    res.end(body);
}

// serve.go Refusal.
const REFUSAL = '<!doctype html><meta charset="utf-8"><title>Lem</title>'
    + '<p>This address only works inside the Lem dashboard.</p>\n';
function refuse(res) {
    return send(res, 403, REFUSAL, { 'Content-Type': TYPES['.html'], 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
        'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
}

// ---- state -------------------------------------------------------------------------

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
// Shares, for own tabs only (tabs.mjs): u1's terminal shell on alpha with
// u2, who can type, and u1's app one with u2. The dashboard's sharing
// routes are not faked here.
const SHARES = [
    { share_id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9S1', owner: 'u1', grantee: 'u2', machine: 'm_01JDX5Q0Z8K3M4N5P6R7S8T9MA', resource: 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9TA', role: 'terminal.typist' },
    { share_id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9S2', owner: 'u1', grantee: 'u2', machine: 'm_01JDX5Q0Z8K3M4N5P6R7S8T9MA', resource: 'app_01JDX5Q0Z8K3M4N5P6R7S8T9A1', role: 'app.user' },
];
// The names as they start: /__rt/names/reset puts them back after a spec
// that renames.
const START_NAMES = JSON.stringify(Object.fromEntries(Object.entries(MACHINES).map(([id, m]) =>
    [id, { alias: m.alias, labels: Object.fromEntries(m.resources.map((r) => [r.ref.id, r.label])) }])));
// Outer spaces and case aside, as the engine and the CP compare names.
const sameName = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();
const hostKeys = {};          // machine -> base64url device key, from the fake host
const hosts = {};             // machine -> control socket
const hostProto = {};         // machine -> the control versions its hello listed
const sessions = new Map();   // cookie -> session
const conns = new Map();      // cid -> connection
// Hooks for the whole fake, not one session: what label hosts do.
let globalHooks = new Set();
// The own-tab deployment switch (ADR-0014): off unless the hook says on.
const ownTab = () => globalHooks.has('own-tab');
// The panes deployment switch (ADR-0015 step 2, LEM_PANES): off unless the
// hook says on; it only sets me.response's panes.
const panes = () => globalHooks.has('panes');
// Harness only, what a first visit on a slow browser can meet (the field
// report of 2026-12-08). `sw-late-claim` serves the label worker with no
// clients.claim() on activation, and none on the start page's `claim` until
// it has `started` (its init accepted); the first `claim` after that (the one
// the frame sends as its session opens) is answered LATE_CLAIM_MS later. So
// the start page is controlled that long after the session opened: past the
// 3 s the frame used to wait (FL-01), and no longer. `sw-missing` serves no
// worker at all, so registering it fails. Each edit must match, or the fake
// stops: drift fails the suite.
const LATE_CLAIM_MS = 5000;
function workerAsHooked(body) {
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
const log = { restarts: [], connections: [], logouts: [], client_errors: [], signaling_in: [], operations: [], approvals: [], workspace_puts: [], connection_refusals: [], user_refusals: [], renames: [] };
// GET and PUT /v1/workspace: one document per user, with its revision. The
// specs' sign-in helper empties them all (/__rt/workspaces/reset) once per
// test: each test starts from empty workspaces, as from a fresh browser.
const EMPTY_WORKSPACE = { v: 1, tabs: [], layout: 'single', panes: ['', ''], focus: 0 };
const workspaces = new Map(); // user -> { revision, state }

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

// ---- HTTP helpers ----------------------------------------------------------------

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
        req.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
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

// ADR-0002 N-04 and ADR-0003 §8.1: cookie-authenticated non-GET requests
// and WSS carry Origin equal to the dashboard; same-site and cross-site
// fetches of the API are refused.
function originOk(req) {
    const site = req.headers['sec-fetch-site'];
    if (site === 'same-site' || site === 'cross-site') return false;
    if (req.method === 'GET' && req.headers.upgrade === undefined) return true;
    return req.headers.origin === CP;
}

const ownMachine = (s, id) => (MACHINES[id] && MACHINES[id].owner === s.user ? MACHINES[id] : null);

// ---- the dashboard origin ------------------------------------------------------------

function serveDashboard(req, res, url) {
    const headers = {
        'Content-Security-Policy': CSP.d,
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), usb=(), serial=(), hid=(), payment=()',
        'Referrer-Policy': 'same-origin',
    };
    // serve.go Dashboard: a file if there is one; else index.html for a path
    // with no extension, 404 for one with.
    let rel = url.pathname.replace(/^\/+/, '');
    let isFile = false;
    try { isFile = rel !== '' && !rel.includes('..') && statSync(join(DASH, rel)).isFile(); } catch { isFile = false; }
    if (!isFile) {
        if (extname(rel) !== '') return send(res, 404, 'not found', headers);
        rel = 'index.html';
    }
    // Text is spliced or mutated; anything else (fonts, images) is sent as
    // its bytes, as serve.go does: a UTF-8 round trip would corrupt it.
    const text = ['.html', '.js', '.css', '.json', '.svg', '.txt'].includes(extname(rel));
    let body;
    try {
        body = text ? readFileSync(join(DASH, rel), 'utf8') : readFileSync(join(DASH, rel));
    } catch {
        return send(res, 404, 'not found', headers);
    }
    if (rel === 'index.html') body = splice(body);
    else if (text) body = mutate(`dashboard:${rel}`, body);
    return send(res, 200, body, { ...headers, 'Content-Type': TYPES[extname(rel)] ?? 'application/octet-stream',
        'Cache-Control': rel === 'index.html' ? 'no-cache' : 'public, max-age=31536000, immutable' });
}

async function api(req, res, url) {
    const p = url.pathname;
    // Test hooks and logs (not part of any real CP).
    if (p.startsWith('/__rt/')) return testApi(req, res, url);
    if (p === '/auth/login' || p === '/auth/step-up') {
        const who = USERS[url.searchParams.get('as') ?? 'u1'] ? (url.searchParams.get('as') ?? 'u1') : 'u1';
        const cookie = encodeBase64Url(randomBytes(32));
        const stale = url.searchParams.get('stale') === '1';
        sessions.set(cookie, { cookie, user: who, sid: id16(), revoked: false, hooks: new Set(),
            auth_time: stale ? now() - 3600_000 : now(), sockets: new Set() });
        const rt = url.searchParams.get('return_to') ?? '/';
        const to = /^\/(?![/\\])[\x21-\x7e]*$/.test(rt) ? rt : '/';
        res.writeHead(302, { Location: to, 'Set-Cookie': `__Host-lem_session=${cookie}; Path=/; Secure; HttpOnly; SameSite=Lax` });
        return res.end();
    }
    if (!originOk(req)) return problem(res, 403, 'forbidden_origin', 'Forbidden origin');
    const s = session(req);
    if (p === '/auth/logout' && req.method === 'POST') {
        log.logouts.push({ at: now(), had_session: s !== null, keepalive_tab: req.headers['sec-fetch-mode'] ?? '' });
        // A control plane that fails the logout (B2): the session stays.
        if (s && s.hooks.has('logout-503')) return problem(res, 503, 'unavailable', 'Unavailable');
        // A control plane with a broken logout route: a final 4xx (review 2).
        if (s && s.hooks.has('logout-404')) return problem(res, 404, 'not_found', 'Not found');
        if (s) revoke(s);
        return send(res, 204, '');
    }
    if (s === null) return problem(res, 401, 'unauthenticated', 'Sign in');
    const user = USERS[s.user];
    // The page's user, as the real CP checks it (ADR-0003 notes §H): every
    // cookie route but GET /v1/me names it in Lem-User; none is 400,
    // another user's 403 user_mismatch, before the route runs.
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
            return json(res, 200, 'me.response', { user: u, tenant: { id: user.tenant_id, name: user.display_name },
                step_up_fresh: now() - s.auth_time <= 600_000, cp_origin: CP, session_id: sessionDiscriminator(s.sid),
                // config.OwnTabs: the deployment's switch (the global hook).
                ...(ownTab() ? { own_tab: true } : {}),
                // config.PanesEnabled: the deployment's switch (the global hook).
                ...(panes() ? { panes: true } : {}) });
        }
        if (p === '/v1/machines' && req.method === 'GET') {
            // A session's hook engine:<machine>:<version> gives that machine
            // an engine_version (none otherwise: the version cannot tell).
            const version = (id) => [...s.hooks].map((h) => /^engine:([^:]+):(.+)$/.exec(h)).find((m) => m?.[1] === id)?.[2];
            const machines = Object.entries(MACHINES).filter(([, m]) => m.owner === s.user).map(([id, m]) => {
                const online = hosts[id] !== undefined || id === 'm_01JDX5Q0Z8K3M4N5P6R7S8T9MG';
                const v = version(id);
                const base = { machine_id: id, alias: m.alias, status: 'active', online, key_version: 1, ...(v === undefined ? {} : { engine_version: v }) };
                return online ? base : { ...base, last_seen: now() - 120_000 };
            });
            return json(res, 200, 'machine.list.response', { machines });
        }
        const rm = /^\/v1\/machines\/([^/]+)\/resources$/.exec(p);
        if (rm && req.method === 'GET') {
            const m = ownMachine(s, decodeURIComponent(rm[1]));
            if (!m) return problem(res, 404, 'not_found', 'Not found');
            return json(res, 200, 'resource.list.response', { machine_id: decodeURIComponent(rm[1]), state_id: 'AAAAAAAAAAAAAAAAAAAAAA', seq: 1, resources: m.resources, unknown: [] });
        }
        if (p === '/v1/workspace' && (req.method === 'GET' || req.method === 'PUT')) return await workspace(req, res, s);
        // Own tabs' dashboard routes (tabs.mjs), where the switch is on.
        if (ownTab() && p.startsWith('/v1/tabs')) {
            const done = await tabs.dashboardRoute(req, res, url, s, req.method === 'POST' ? await readBody(req) : '');
            return done === null ? problem(res, 404, 'not_found', 'Not found') : done;
        }
        if (req.method !== 'POST') return problem(res, 404, 'not_found', 'Not found');
        const text = await readBody(req);
        if (p === '/v1/connections') return createConnection(res, s, text);
        if (p === '/v1/operations') {
            validateText(SCHEMA, 'http', 'operation.create.request', text);
            const body = parseStrictJSON(text);
            const docText = new TextDecoder().decode(decodeBase64Url(body.request));
            validateText(SCHEMA, 'operation', null, docText);
            const doc = parseStrictJSON(docText);
            const m = ownMachine(s, body.machine_id);
            if (!m) return problem(res, 404, 'not_found', 'Not found');
            log.operations.push({ at: now(), machine: body.machine_id, doc });
            json(res, 202, 'operation.create.response', { key: doc.key });
            setTimeout(() => runOperation(s, body.machine_id, m, doc), 50);
            return undefined;
        }
        const rn = /^\/v1\/machines\/([^/]+)\/rename$/.exec(p);
        if (rn) {
            // POST /v1/machines/{id}/rename (machine.rename.request): the
            // owner's own, active machines only; another of theirs with the
            // name is 409 alias_taken. Offline machines too.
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
        if (p === '/v1/enrollments/lookup') {
            validateText(SCHEMA, 'http', 'enrollment.lookup.request', text);
            const body = parseStrictJSON(text);
            if (body.user_code !== 'BCDFGHJK') return problem(res, 404, 'not_found', 'Not found');
            return json(res, 200, 'enrollment.lookup.response', { enrollment_id: 'enr_01JDX5Q0Z8K3M4N5P6R7S8T9EN',
                hints: { hostname: 'new-box', os: 'linux', engine_version: '0.1.0' }, key_fingerprint: 'ABCD-EFGH-IJKL-MNOP-QRST',
                start_network: '172.30.232.0/24', expires_at: now() + 600_000 });
        }
        if (p === '/v1/enrollments/approve') {
            validateText(SCHEMA, 'http', 'enrollment.approve.request', text);
            if (now() - s.auth_time > 600_000) return problem(res, 401, 'reauth_required', 'Recent sign-in required');
            log.approvals.push({ at: now(), body: parseStrictJSON(text), tenant: user.tenant_id });
            return send(res, 204, '');
        }
        return problem(res, 404, 'not_found', 'Not found');
    } catch (e) {
        if (e instanceof WireError) return problem(res, 400, 'bad_request', 'Bad request');
        throw e;
    }
}

// POST /v1/connections, and the tab fixture's harness route: a permit for one
// of the session's own resources.
function createConnection(res, s, text, via = 'dashboard') {
    const user = USERS[s.user];
    validateText(SCHEMA, 'http', 'connection.create.request', text);
    const body = parseStrictJSON(text);
    // A page built for another user than the session's (signed in
    // as someone else in another tab): refused before the machine
    // is looked up, nothing made.
    if (body.user_id !== user.user_id) {
        log.connection_refusals.push({ at: now(), user: s.user, named: body.user_id, machine: body.machine_id, resource: body.resource });
        return problem(res, 403, 'user_mismatch', 'Not this user');
    }
    const m = ownMachine(s, body.machine_id);
    const r = m?.resources.find((x) => x.ref.id === body.resource);
    if (!m || !r) return problem(res, 404, 'not_found', 'Not found');
    const cid = id16();
    const jti = id16();
    const t = Math.floor(now() / 1000);
    const claims = { iss: CP, aud: `lem:machine:${body.machine_id}`, sub: user.user_id, ten: user.tenant_id, sid: s.sid, jti, cid,
        iat: t, nbf: t, exp: t + 60, pev: 0, mkv: 1, trn: body.transport, res: body.resource,
        act: r.ref.kind === 'app' ? 'app.open' : 'terminal.attach', cnf: { 'x5t#S256': body.fp_b }, pv: 1 };
    const enc = (o) => encodeBase64Url(new TextEncoder().encode(JSON.stringify(o)));
    const permit = `${enc({ alg: 'EdDSA', typ: 'lem-conn+jwt', kid: 'rt' })}.${enc(claims)}.${encodeBase64Url(new Uint8Array(64))}`;
    const ice_servers = [{ urls: [TURN], username: 'rt', credential: 'rt-secret' }];
    conns.set(cid, { cid, session: s, machine: body.machine_id, resource: body.resource, jti, permit, transport: body.transport, ice_servers, socket: null });
    log.connections.push({ at: now(), cid, user: s.user, machine: body.machine_id, resource: body.resource, fp_b: body.fp_b, transport: body.transport, via, replaces: body.replaces ?? null });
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
    // Another user's document is never written (a page whose session
    // became someone else's): refused, nothing stored.
    if (body.user_id !== userId) return problem(res, 403, 'user_mismatch', 'Not this user');
    // The CP's rules beyond the schema (internal/cp/workspace Check).
    if (workspaceRule(body.state) !== 0) return problem(res, 400, 'bad_request', 'Bad request');
    // tabs: version 1's tabs, version 2's panes.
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

function runOperation(s, machineId, m, doc) {
    const result = (state, extra = {}) => toSession(s, { type: 'operation.result', machine_id: machineId, key: doc.key, state, ...extra });
    result('running');
    if (doc.kind === 'terminal.create') {
        const id = `trm_${ulid()}`;
        m.resources.push(term(id, doc.args.label));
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
    if (doc.kind === 'terminal.rename' || doc.kind === 'app.rename') {
        // As the engine (ADR-0004 implementation notes, R): only the label
        // changes; another of the kind on the machine with the name is
        // name_taken, its own (or recased) is fine.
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

function revoke(s) {
    s.revoked = true;
    // Its tab sessions end signed_out, in the same step (ADR-0014 §5.3).
    tabs.signedOut(s);
    const ids = [...conns.values()].filter((c) => c.session === s).map((c) => c.jti);
    for (const [machine, h] of Object.entries(hosts)) {
        h.send(JSON.stringify({ v: 1, type: 'policy.revoke', id: ulid(), epoch: 0, permit_ids: ids.filter((j) => [...conns.values()].some((c) => c.jti === j && c.machine === machine)) }));
    }
    for (const ws of s.sockets) ws.close();
}

// ---- signaling ------------------------------------------------------------------------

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
        if (type === 'connection.restart') return restartConnection(s, ws, msg.cid);
        const c = conns.get(msg.cid);
        // Routing (N-24): only this session's cids.
        if (!c || c.session !== s || s.revoked) return;
        if (type === 'connection.open') {
            c.socket = ws;
            toHost(c.machine, { type: 'connection.request', cid: c.cid, permit: c.permit, transport: c.transport, ice_servers: c.ice_servers });
        } else if (type === 'connection.answer') {
            toHost(c.machine, { type: 'connection.answer', cid: c.cid, sdp: msg.sdp });
        } else if (type === 'connection.ice') {
            toHost(c.machine, { type: 'connection.ice', cid: c.cid, candidate: msg.candidate });
        } else if (type === 'connection.client_error') {
            log.client_errors.push({ at: now(), cid: c.cid, code: msg.code });
        }
    };
}

// ADR-0017 R4, R9 (as far as a fake with one page per session goes): the
// same session, established, no restart in the last 5 s, on an engine that
// speaks version 5. Refusals are uniform, an unknown cid's included.
function restartConnection(s, ws, cid) {
    const c = conns.get(cid);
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
    c.socket = ws; // re-homed to the asking socket
    const ice_servers = [{ urls: [TURN], username: 'rt', credential: 'rt-secret' }];
    log.restarts.push({ at: now(), cid, user: s.user, outcome: 'restarting' });
    toBrowser(ws, { type: 'connection.restarting', cid, ice_servers });
    toHost(c.machine, { v: 5, type: 'connection.restart', cid, ice_servers });
    return undefined;
}

function hostSocket(machine, ws) {
    hosts[machine] = ws;
    ws.onclose = () => { if (hosts[machine] === ws) delete hosts[machine]; };
    ws.onmessage = (text) => {
        let type;
        try { type = validateText(SCHEMA, 'control', null, text); } catch (e) { console.warn('host message refused', e.message); return; }
        const msg = parseStrictJSON(text);
        if (type === 'hello') {
            hostProto[machine] = msg.proto;
            return;
        }
        const c = conns.get(msg.cid);
        // Only cids assigned to this machine, only to the opening socket (N-24).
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

// ---- label hosts ------------------------------------------------------------------------

// serve.go Label, page and runtimeFile.
function serveLabel(req, res, url, host) {
    const kind = host[0] === 'a' ? 'app' : 'terminal';
    const p = url.pathname;
    // Label hosts ignore cookies (ADR-0003 §8.1): nothing here reads them.
    if (process.env.RT_DEBUG) console.log('label', host.slice(0, 6), req.method, url.pathname + url.search, 'dest=' + req.headers['sec-fetch-dest'], 'mode=' + req.headers['sec-fetch-mode'], 'site=' + req.headers['sec-fetch-site'], 'sw=' + req.headers['service-worker']);
    if (req.method !== 'GET' && req.method !== 'HEAD') return refuse(res);
    // ADR-0003 §6.5: only Lem's worker, at exactly this path, no query.
    if (req.headers['service-worker'] === 'script' && (p !== '/__bitbang__/label-sw.js' || url.search !== '' || kind !== 'app')) return refuse(res);
    if (p.startsWith('/__bitbang__/')) {
        const name = p.slice('/__bitbang__/'.length);
        if (!allowed(kind, name) || (url.search !== '' && name === 'label-sw.js')) return refuse(res);
        if (name === 'label-sw.js' && globalHooks.has('sw-missing')) return refuse(res);
        let body;
        try { body = runtimeFile(name); } catch { return refuse(res); }
        if (name === 'label-sw.js') body = workerAsHooked(body);
        // The switch changes what is spliced, and the hooks the worker: their
        // own validators.
        const etag = `"${BUILD}${ownTab() ? '-t' : ''}${globalHooks.has('sw-late-claim') ? '-c' : ''}"`;
        const headers = { 'Content-Type': TYPES[extname(name)] ?? 'application/octet-stream', 'Cross-Origin-Resource-Policy': 'same-origin',
            'Cache-Control': 'no-cache', ETag: etag };
        if (name === 'label-sw.js') headers['Service-Worker-Allowed'] = '/';
        if (req.headers['if-none-match'] === etag) return send(res, 304, '', headers);
        return send(res, 200, body, headers);
    }
    const page = (file, base, start) => {
        // An entry page only as a frame: a top-level load, or a worker's
        // re-fetch (Sec-Fetch-Dest: empty), gets the refusal page.
        if (req.headers['sec-fetch-dest'] !== 'iframe') return refuse(res);
        // serve.go frameAncestors: with own tabs on, this host's own shell.
        let csp = ownTab() ? `${base} ${CSP.tab.replace('{core}', host.slice(1))}` : base;
        // Harness only: no frame-ancestors at all, as a browser that ignored
        // it, so a spec sees the frame's own parent check alone.
        if (globalHooks.has('no-ancestors')) csp = csp.replace(/; frame-ancestors [^;]*$/, '');
        return send(res, 200, runtimeFile(file), { 'Content-Type': TYPES['.html'], 'Content-Security-Policy': csp,
            'Origin-Agent-Cluster': '?1', 'Cache-Control': 'no-cache', ...(start ? { 'Referrer-Policy': 'same-origin' } : {}) });
    };
    if (kind === 'app' && p === '/__bb/clear' && globalHooks.has('clear-refuse')) return refuse(res);
    if (kind === 'app' && p === '/__bb/clear') return page('clear.html', CSP.clear, false);
    if (kind === 'terminal' && p === '/__bb/term') return page('term.html', CSP.term, false);
    if (kind === 'app' && (!p.startsWith('/__bb/') || p === '/__bb/start')) return page('label-start.html', CSP.start, true);
    return refuse(res);
}

// ---- the tab shell fixture (t<core>, x<core>) -------------------------------------------

// Any host of the label shape whose first letter is not a or r: the fixture
// that plays a tab shell. A real t host serves Lem's shell (ADR-0014 §3.2);
// this one plays the parent the specs need, the right one or a wrong one.
const SHELL_HOST = new RegExp(`^[b-qs-z][a-z2-7]{20}\\.${SUFFIX.replaceAll('.', '\\.')}$`);

// The fixture's connections and socket ride the newest live session of u1,
// standing for the tab session a real shell would hold. Harness only: the
// exact Origin of this host, Sec-Fetch-Site same-origin.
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

// ---- evil.test --------------------------------------------------------------------------

function serveEvil(req, res, url) {
    // The tab shell fixture on another site: a parent no label admits.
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

// ---- test API (app.lem.test/__rt/) -------------------------------------------------------

async function testApi(req, res, url) {
    if (url.pathname.startsWith('/__rt/tab/')) {
        const done = await tabs.testApi(req, res, url);
        return done === null ? send(res, 404, 'not found') : done;
    }
    if (url.pathname === '/__rt/state') {
        return send(res, 200, JSON.stringify({ ...log, build: BUILD, hosts: Object.keys(hosts), host_keys: Object.keys(hostKeys), mutations: ACTIVE.map((m) => m.name) }), { 'Content-Type': 'application/json' });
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
        // The host closing this session's open connections once (as a
        // restarting engine does): the dashboard reconnects each.
        const s = session(req);
        if (!s) return problem(res, 401, 'unauthenticated', 'Sign in');
        for (const c of conns.values()) {
            if (c.session === s && c.socket !== null) toBrowser(c.socket, { type: 'connection.closed', cid: c.cid, reason: 'peer' });
        }
        return send(res, 204, '');
    }
    if (url.pathname === '/__rt/drop-signaling' && req.method === 'POST') {
        // A restarting control plane: every signaling socket closes with 4000.
        for (const s of sessions.values()) for (const ws of [...s.sockets]) ws.close(4000, 'restart');
        return send(res, 204, '');
    }
    if (url.pathname === '/__rt/names/reset' && req.method === 'POST') {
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
        // More terminals on a machine (ADR-0015's measurements): labels
        // p01, p02, ... after the ones it has; their IDs back.
        const body = JSON.parse(await readBody(req));
        const m = MACHINES[body.machine];
        if (!m || !Number.isInteger(body.count) || body.count < 1 || body.count > 40) return send(res, 400, 'bad request');
        const made = [];
        for (let i = 0; i < body.count; i++) {
            const label = `p${String(m.resources.filter((r) => r.label.startsWith('p')).length + 1).padStart(2, '0')}`;
            const id = `trm_${ulid()}`;
            m.resources.push(term(id, label));
            made.push({ machine: body.machine, id, label });
        }
        return send(res, 200, JSON.stringify(made), { 'Content-Type': 'application/json' });
    }
    if (url.pathname === '/__rt/sessions') {
        return send(res, 200, JSON.stringify([...sessions.values()].map((s) => ({ user: s.user, sid: s.sid, revoked: s.revoked }))), { 'Content-Type': 'application/json' });
    }
    return send(res, 404, 'not found');
}

// ---- own tabs (tabs.mjs) -----------------------------------------------------------------

// Lem's real tab shell on t hosts, and the dashboard's /tab/<label> fixture,
// while the global hooks "own-tab" and "lem-shell" are both on.
const lemShell = () => ownTab() && globalHooks.has('lem-shell');
const tabs = ownTabs({ CP, SUFFIX, DASH, SCHEMA, USERS, MACHINES, SHARES, sessions, conns, hosts, hostKeys, TURN, log, TYPES,
    send, problem, json, readBody, refuse, splice, mutate, toBrowser, toHost, validate, validateText, parseStrictJSON, WireError,
    originCore, encodeBase64Url, decodeBase64Url, mutateCsp: (k, v) => v, on: lemShell });

// ---- servers -----------------------------------------------------------------------------

async function handle(req, res) {
    const host = (req.headers.host ?? '').toLowerCase().replace(/:443$/, '');
    const url = new URL(req.url, `https://${host}`);
    try {
        if (host === D_HOST) {
            if (url.pathname.startsWith('/v1/') || url.pathname.startsWith('/auth/') || url.pathname.startsWith('/__rt/')) return await api(req, res, url);
            return serveDashboard(req, res, url);
        }
        if (isOriginHost(host, SUFFIX)) return serveLabel(req, res, url, host);
        if (lemShell() && tabs.isTabHost(host)) return await tabs.serveTabHost(req, res, url, host);
        if (SHELL_HOST.test(host)) return await serveShellFixture(req, res, url, host);
        // evil.u.lem.test stands for ADR-0003 O-04's "frame navigated to a
        // foreign origin": under the suffix (so D's frame-src admits it), but
        // not a label host. A real CP answers such hosts with 404.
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
    // The page's user, in ?user= (a browser cannot set an upgrade's
    // headers): another user's is closed at once with 4003, none with 4002.
    const named = url.searchParams.getAll('user');
    if (named.length !== 1 || named[0] === '') { ws.close(4002, 'no user'); return; }
    if (named[0] !== USERS[s.user].user_id) {
        log.user_refusals.push({ at: now(), user: s.user, named: named[0], path: url.pathname });
        ws.close(4003, 'not this user');
        return;
    }
    signalingSocket(s, ws);
});
server.listen(443, () => console.log(`fakecp: https on 443, build ${BUILD}`));

// The fake host's control channel: plain WebSocket on the internal network.
const control = createHttp((req, res) => send(res, 404, ''));
control.on('upgrade', (req, socket) => {
    const url = new URL(req.url, 'http://fakecp');
    const machine = url.searchParams.get('machine');
    if (url.pathname !== '/v1/engine/control' || !MACHINES[machine]) { socket.destroy(); return; }
    const ws = accept(req, socket);
    if (ws) hostSocket(machine, ws);
});
control.listen(8090);
await loadHostKeys();
console.log('fakecp: host keys', Object.keys(hostKeys).join(', '));

// Unused here, kept for reference by the specs (the label of a resource).
export { originHost };
