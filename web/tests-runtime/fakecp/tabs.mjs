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
 * Own tabs in the fake control plane (ADR-0014 §4, §5; docs/protocol/
 * messages.md "Own tabs"; internal/cp/live/tabs.go): what Lem's real tab
 * shell (the dashboard build's dist/__lem/tab) needs, and no more.
 *
 * The global hook "lem-shell" (with "own-tab") makes every t<core> host
 * serve the real shell, its files and the tab API, as serve.go TabShell,
 * TabFile and the CP's tab routes do; without it, t hosts keep the
 * harness's fixture shell (fakecp/tab/shell.html), which the runtime's own
 * specs (own-tab.spec.ts) use. The dashboard's own /tab/<label> page
 * (TabOpenPage) resolves the label and mints with POST /v1/tabs here.
 *
 * Kept: codes (60 s, single use, bound to the binding), nonces (60 s, per
 * host, spent by any request), tab sessions (one per sign-in and host; the
 * keys each has held), read tokens (300 s), the tab sockets (challenge,
 * auth, then the connection messages of their own key's connections), the
 * copy push. Signatures are verified with WebCrypto, as the CP does with
 * crypto/ecdsa: P1363, the strings of messages.md.
 */

import { createHash, randomBytes, webcrypto } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';

const subtle = webcrypto.subtle;
const CODE_MS = 60_000;
const NONCE_MS = 60_000;
const TOKEN_S = 300;
const AUTH_MS = 5_000;

export function ownTabs(x) {
    const { CP, SUFFIX, DASH, USERS, MACHINES, SHARES, sessions, conns, hostKeys, TURN, log, send, problem, json, readBody,
        refuse, splice, mutate, toBrowser, toHost, validate, validateText, parseStrictJSON, WireError, originCore,
        encodeBase64Url, decodeBase64Url, TYPES, on } = x;
    const b64 = (n) => encodeBase64Url(randomBytes(n));
    const sha = (b) => createHash('sha256').update(b).digest();
    const now = () => Date.now();

    const codes = new Map();      // code -> { host, s, target, b, i, exp, spent }
    const nonces = new Map();     // nonce -> { host, exp }
    const rows = [];              // tab sessions
    const tokens = new Map();     // token -> { row, exp }
    // What the specs read back (/__rt/tab/state).
    const tlog = { exchanges: [], requests: [], auths: [], frames: [], pushes: [], secrets: [], revokes: [] };
    // Who the presence route lists (/__rt/tab/presence), besides nobody.
    let attachedBy = [];
    let meLie = null;
    // /__rt/tab/me-names: names (and a share's role) put over me's, so a
    // spec sees the bar hold long ones.
    let meNames = null;
    let leakShares = [];
    // Own tabs switched off (/__rt/tab/off).
    let off = false;

    const hostOf = (req) => (req.headers.host ?? '').toLowerCase().replace(/:443$/, '');
    const isTabHost = (host) => new RegExp(`^t[a-z2-7]{20}\\.${SUFFIX.replaceAll('.', '\\.')}$`).test(host);
    const originOfHost = (host) => `https://${host}`;

    // What a user can open in a tab: their own resources, and the shares
    // given to them; each with its t host as the dashboard computes it.
    async function targets(user) {
        const out = [];
        for (const [machine, m] of Object.entries(MACHINES)) {
            if (m.owner !== user) continue;
            for (const r of m.resources) out.push({ user, machine, resource: r.ref.id, kind: r.ref.kind, share: null });
        }
        for (const sh of SHARES) {
            if (sh.grantee !== user || sh.ended) continue;
            const r = MACHINES[sh.machine]?.resources.find((x) => x.ref.id === sh.resource);
            if (r) out.push({ user, machine: sh.machine, resource: sh.resource, kind: r.ref.kind, share: sh });
        }
        for (const t of out) t.core = await originCore({ cpOrigin: CP, userId: USERS[user].user_id, machineId: t.machine, resourceId: t.resource });
        return out;
    }

    // The a or r host a t host may frame: from a live code or any row (serve.go TabFrameHost).
    function frameHostOf(host) {
        const core = host.slice(1, 21);
        const known = [...codes.values()].some((c) => c.host === host && !c.spent && c.exp > now()) || rows.some((r) => r.host === host);
        if (!known) return '';
        const t = rows.find((r) => r.host === host)?.target ?? [...codes.values()].find((c) => c.host === host)?.target;
        return `https://${t.kind === 'app' ? 'a' : 'r'}${core}.${SUFFIX}`;
    }

    // ---- the dashboard's side (cookie routes, checked by the caller) ----------------

    async function dashboardRoute(req, res, url, s, text) {
        const p = url.pathname;
        const rl = /^\/v1\/tabs\/resolve\/([^/]+)$/.exec(p);
        if (rl && req.method === 'GET') {
            const t = (await targets(s.user)).find((x) => `t${x.core}` === rl[1]);
            if (!t) return problem(res, 404, 'not_found', 'Not found');
            return json(res, 200, 'tab.resolve.response', { machine_id: t.machine, resource: t.resource, ...(t.share ? { share_id: t.share.share_id } : {}) });
        }
        if (p === '/v1/tabs' && req.method === 'POST') {
            validateText(x.SCHEMA, 'http', 'tab.create.request', text);
            const body = parseStrictJSON(text);
            if (body.user_id !== USERS[s.user].user_id) return problem(res, 403, 'user_mismatch', 'Not this user');
            const t = (await targets(s.user)).find((y) => y.machine === body.machine_id && y.resource === body.resource
                && (y.share?.share_id ?? null) === (body.share_id ?? null));
            if (!t) return problem(res, 404, 'not_found', 'Not found');
            const host = `t${t.core}.${SUFFIX}`;
            const code = b64(32);
            // A share's copy is always off (ADR-0014 §9).
            const target = { ...t, copy: t.share ? 'off' : (body.copy ?? 'ask') };
            codes.set(code, { host, s, target, b: body.binding, i: body.open_id, exp: now() + CODE_MS, spent: false });
            tlog.secrets.push(code);
            return json(res, 201, 'tab.create.response', { url: `${originOfHost(host)}/__lem/tab/land#i=${body.open_id}&c=${code}` });
        }
        return null;
    }

    // ---- t hosts ----------------------------------------------------------------

    async function verify(pub, purpose, origin, fields, sig) {
        let raw;
        try { raw = decodeBase64Url(sig); } catch { return false; }
        if (raw.length !== 64) return false;
        const msg = new TextEncoder().encode([`lem-tab/1 ${purpose}`, origin, ...fields].join('\n'));
        return subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, raw, msg);
    }

    const thumb = (jwk) => encodeBase64Url(sha(`{"crv":"${jwk.crv}","kty":"${jwk.kty}","x":"${jwk.x}","y":"${jwk.y}"}`));

    function spendNonce(host, nonce) {
        const n = nonces.get(nonce);
        nonces.delete(nonce);
        return n !== undefined && n.host === host && n.exp > now();
    }

    // The row whose keys include jkt at host; its state for a token.
    const rowByKey = (host, jkt) => rows.find((r) => r.host === host && r.keys.has(jkt)) ?? null;

    function issue(row) {
        const token = b64(32);
        tokens.set(token, { row, exp: now() + TOKEN_S * 1000 });
        tlog.secrets.push(token);
        return { state: 'live', token, expires_in: TOKEN_S };
    }

    function bearer(req, host) {
        const m = /^LemTab ([A-Za-z0-9_-]+)$/.exec(req.headers.authorization ?? '');
        const t = m ? tokens.get(m[1]) : undefined;
        if (!t || t.exp <= now() || t.row.host !== host || t.row.state !== 'live') return null;
        return t.row;
    }

    function meOf(row) {
        // /__rt/tab/me-lie: a tab session's me naming another resource of the
        // user's, so a spec sees the shell hold its host's core to it.
        const t = meLie === null ? row.target : { ...row.target, ...meLie };
        const m = MACHINES[t.machine];
        const r = m.resources.find((y) => y.ref.id === t.resource);
        const user = USERS[t.user];
        // owner_id: the resource's owner, in a guest's tab too (PR #255).
        const body = { user_id: user.user_id, owner_id: USERS[m.owner].user_id, machine_id: t.machine, resource: t.resource, kind: t.kind,
            account_name: user.display_name, copy: row.copy };
        if (t.kind === 'app') body.upstream = { port: r.upstream.port, family: r.upstream.family };
        if (r) body.resource_label = r.label;
        if (t.share) {
            body.machine_alias = m.alias;
            body.share_id = t.share.share_id;
            body.role = t.share.role;
            body.owner_name = USERS[m.owner].display_name;
        } else body.machine_alias = m.alias;
        if (meNames !== null) Object.assign(body, meNames);
        return body;
    }

    function endRow(row, state) {
        if (row.state !== 'live') return;
        row.state = state;
        for (const [k, t] of tokens) if (t.row === row) tokens.delete(k);
        const ids = [...conns.values()].filter((c) => c.tab === row).map((c) => c.jti);
        if (ids.length > 0) toHost(row.target.machine, { type: 'policy.revoke', epoch: 0, permit_ids: ids });
        for (const ws of [...row.sockets]) ws.close(4001, 'tab session ended');
    }

    async function api(req, res, url, host) {
        const p = url.pathname.slice('/__lem/tab'.length);
        const origin = originOfHost(host);
        tlog.requests.push({ at: now(), host, route: p, method: req.method, auth: req.headers.authorization !== undefined, site: req.headers['sec-fetch-site'] ?? null, cookie: req.headers.cookie !== undefined });
        // Own tabs switched off (server.go serveTab): every route is the
        // uniform not_found. The document is left served, so a load while
        // off shows what the shell makes of it (/__rt/tab/off).
        if (off) return problem(res, 404, 'not_found', 'Not found');
        if (req.headers['sec-fetch-site'] !== 'same-origin') return problem(res, 403, 'forbidden_origin', 'Forbidden origin');
        if (req.method === 'POST' && req.headers.origin !== origin) return problem(res, 403, 'forbidden_origin', 'Forbidden origin');
        let text = '';
        if (req.method === 'POST') text = await readBody(req, 4096);
        try {
            if (p === '/nonce' && req.method === 'POST') {
                if (text !== '') return problem(res, 400, 'bad_request', 'Bad request');
                const nonce = b64(56);
                nonces.set(nonce, { host, exp: now() + NONCE_MS });
                tlog.secrets.push(nonce);
                return json(res, 200, 'tab.nonce.response', { nonce });
            }
            if (p === '/session' && req.method === 'POST') {
                validateText(x.SCHEMA, 'http', 'tab.session.request', text);
                const body = parseStrictJSON(text);
                const c = codes.get(body.code);
                const proof = body.o !== undefined;
                const fail = (why) => { tlog.exchanges.push({ at: now(), host, proof, ok: false, why }); if (c) c.spent = true; return problem(res, 404, 'not_found', 'Not found'); };
                if (!c || c.spent || c.exp <= now() || c.host !== host) return fail('code');
                if (!proof) return fail('no_record');
                const jkt = thumb(body.jwk);
                if (encodeBase64Url(sha(Buffer.concat([Buffer.from(decodeBase64Url(body.o)), Buffer.from(decodeBase64Url(jkt))]))) !== c.b) return fail('binding');
                let pub;
                try { pub = await subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: body.jwk.x, y: body.jwk.y }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']); } catch { return fail('jwk'); }
                if (!(await verify(pub, 'session', origin, [encodeBase64Url(sha(decodeBase64Url(body.code)))], body.sig))) return fail('sig');
                if (c.s.revoked) return fail('session');
                c.spent = true;
                let row = rows.find((r) => r.host === host && r.s === c.s && r.state === 'live');
                if (!row) {
                    row = { host, s: c.s, target: c.target, copy: c.target.copy, keys: new Map(), current: '', state: 'live', sockets: new Set() };
                    rows.push(row);
                } else {
                    // Re-keyed: the earlier key's sockets close 4000 and its connections are revoked (§4.1).
                    const ids = [...conns.values()].filter((y) => y.tab === row && y.jkt !== jkt).map((y) => y.jti);
                    if (ids.length > 0) toHost(row.target.machine, { type: 'policy.revoke', epoch: 0, permit_ids: ids });
                    for (const ws of [...row.sockets]) if (ws.jkt !== jkt) ws.close(4000, 're-keyed');
                }
                row.keys.set(jkt, pub);
                tlog.secrets.push(jkt, body.o, body.sig);
                row.current = jkt;
                tlog.exchanges.push({ at: now(), host, proof, ok: true, why: '' });
                return json(res, 200, 'tab.token.response', issue(row));
            }
            if (p === '/token' && req.method === 'POST') {
                validateText(x.SCHEMA, 'http', 'tab.token.request', text);
                const body = parseStrictJSON(text);
                tlog.secrets.push(body.sig);
                if (!spendNonce(host, body.nonce)) return problem(res, 409, 'conflict', 'Conflict');
                const row = rowByKey(host, body.jkt);
                // A key no row holds: the token route's own code (live/tabs.go
                // signedKey, ADR-0014 §8); a held key's bad signature: not_found.
                if (!row) return problem(res, 404, 'unknown_key', 'Unknown key');
                if (!(await verify(row.keys.get(body.jkt), 'token', origin, [body.nonce], body.sig))) return problem(res, 404, 'not_found', 'Not found');
                if (row.state !== 'live') return json(res, 200, 'tab.token.response', { state: row.state });
                if (row.current !== body.jkt) return json(res, 200, 'tab.token.response', { state: 'rekeyed' });
                return json(res, 200, 'tab.token.response', issue(row));
            }
            if ((p === '/me' || p === '/presence') && req.method === 'GET') {
                const row = bearer(req, host);
                if (!row) return problem(res, 401, 'unauthenticated', 'Sign in');
                if (p === '/me') return json(res, 200, 'tab.me.response', meOf(row));
                const online = x.hosts[row.target.machine] !== undefined;
                const body = { online, attached_by: attachedBy.map((e) => ({ resource: row.target.resource, ...e })) };
                // The owner's own tab: this resource's active shares (live/tabs.go
                // tabShares). A guest's never, unless a spec plants some
                // (/__rt/tab/presence leak_shares) to see the shell refuse them.
                if (!row.target.share) {
                    const shares = SHARES.filter((sh) => !sh.ended && sh.machine === row.target.machine && sh.resource === row.target.resource)
                        .map((sh) => ({ id: sh.share_id, grantee_id: USERS[sh.grantee].user_id, grantee_name: USERS[sh.grantee].display_name, role: sh.role, state: 'active' }));
                    if (shares.length > 0) body.shares = shares;
                } else if (leakShares.length > 0) body.shares = leakShares;
                return json(res, 200, 'presence.response', body);
            }
            if (p === '/connections' && req.method === 'POST') {
                validateText(x.SCHEMA, 'http', 'tab.connection.create.request', text);
                const body = parseStrictJSON(text);
                tlog.secrets.push(body.sig);
                if (!spendNonce(host, body.nonce)) return problem(res, 409, 'conflict', 'Conflict');
                const row = rowByKey(host, body.jkt);
                if (!row || row.state !== 'live' || row.current !== body.jkt || row.s.revoked
                    || !(await verify(row.keys.get(body.jkt), 'connect', origin, [body.nonce, body.fp_b, body.transport, ...(body.replaces === undefined ? [] : [body.replaces])], body.sig)))
                    return problem(res, 404, 'not_found', 'Not found');
                return permit(res, row, body);
            }
            const rv = /^\/shares\/([^/]+)\/revoke$/.exec(p);
            if (rv && req.method === 'POST') {
                validateText(x.SCHEMA, 'http', 'tab.revoke.request', text);
                const body = parseStrictJSON(text);
                if (!spendNonce(host, body.nonce)) return problem(res, 409, 'conflict', 'Conflict');
                const row = rowByKey(host, body.jkt);
                const sh = SHARES.find((y) => y.share_id === decodeURIComponent(rv[1]));
                if (!row || row.state !== 'live' || row.current !== body.jkt || row.target.share || !sh || sh.ended || sh.owner !== row.target.user || sh.resource !== row.target.resource
                    || !(await verify(row.keys.get(body.jkt), 'revoke', origin, [body.nonce, sh.share_id], body.sig)))
                    return problem(res, 404, 'not_found', 'Not found');
                tlog.revokes.push(sh.share_id);
                endShare(sh);
                return send(res, 204, '');
            }
        } catch (e) {
            if (e instanceof WireError) return problem(res, 400, 'bad_request', 'Bad request');
            throw e;
        }
        return problem(res, 404, 'not_found', 'Not found');
    }

    function permit(res, row, body) {
        const t = row.target;
        const user = USERS[t.user];
        const cid = b64(16);
        const jti = b64(16);
        const sec = Math.floor(now() / 1000);
        const kind = t.kind;
        const claims = { iss: CP, aud: `lem:machine:${t.machine}`, sub: user.user_id, ten: user.tenant_id, sid: row.s.sid, jti, cid,
            iat: sec, nbf: sec, exp: sec + 60, pev: 0, mkv: 1, trn: body.transport, res: t.resource,
            act: kind === 'app' ? 'app.open' : 'terminal.attach', cnf: { 'x5t#S256': body.fp_b }, pv: 1 };
        const enc = (o) => encodeBase64Url(new TextEncoder().encode(JSON.stringify(o)));
        const p = `${enc({ alg: 'EdDSA', typ: 'lem-conn+jwt', kid: 'rt' })}.${enc(claims)}.${encodeBase64Url(new Uint8Array(64))}`;
        const ice_servers = [{ urls: [TURN], username: 'rt', credential: 'rt-secret' }];
        conns.set(cid, { cid, session: row.s, tab: row, jkt: row.current, machine: t.machine, resource: t.resource, jti, permit: p, transport: body.transport, ice_servers, socket: null });
        log.connections.push({ at: now(), cid, user: t.user, machine: t.machine, resource: t.resource, fp_b: body.fp_b, transport: body.transport, via: 'tab' });
        const mode = t.share && kind === 'terminal' ? { mode: t.share.role === 'terminal.viewer' ? 'view' : 'control' } : {};
        return json(res, 201, 'connection.create.response', { cid, permit: p, host_key: { pub: hostKeys[t.machine], key_version: 1 }, ice_servers, ...mode });
    }

    function endShare(sh) {
        sh.ended = true;
        for (const r of rows) if (r.target.share === sh) endRow(r, 'share_ended');
    }

    // serve.go TabFile: files under /__lem/tab/, never a document.
    function file(req, res, host, name) {
        const clean = name.replace(/^\/+/, '');
        if (clean === '' || clean === 'tab.html' || clean.includes('..') || extname(clean) === ''
            || ['.html', '.htm', '.svg', '.xml'].includes(extname(clean).toLowerCase())) return refuse(res);
        const path = join(DASH, '__lem/tab', clean);
        try { if (!statSync(path).isFile()) return refuse(res); } catch { return refuse(res); }
        const text = ['.js', '.css'].includes(extname(clean));
        const body = text ? mutate(`dashboard:__lem/tab/${clean}`, readFileSync(path, 'utf8')) : readFileSync(path);
        return send(res, 200, body, { 'Content-Type': TYPES[extname(clean)] ?? 'application/octet-stream',
            'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'", 'Cross-Origin-Resource-Policy': 'same-origin',
            'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-cache' });
    }

    // serve.go TabShell, its headers as there.
    function shellDocument(req, res, host) {
        const frame = frameHostOf(host) || "'none'";
        tlog.frames.push({ at: now(), host, frame });
        const body = splice(readFileSync(join(DASH, '__lem/tab/tab.html'), 'utf8'));
        return send(res, 200, req.method === 'HEAD' ? '' : body, {
            'Content-Type': TYPES['.html'],
            'Content-Security-Policy': x.mutateCsp('shell', `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' wss://${host}; frame-src ${frame}; worker-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`),
            'Cross-Origin-Opener-Policy': 'same-origin',
            'Cross-Origin-Resource-Policy': 'same-origin',
            'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), usb=(), serial=(), hid=(), payment=(), clipboard-read=()',
            'Referrer-Policy': 'no-referrer',
            'Origin-Agent-Cluster': '?1',
            'Cache-Control': 'no-store',
        });
    }

    async function serveTabHost(req, res, url, host) {
        if (url.pathname.startsWith('/__lem/tab/')) {
            const name = url.pathname.slice('/__lem/tab/'.length);
            const routes = ['nonce', 'session', 'token', 'me', 'presence', 'connections'];
            if (routes.includes(name) || name.startsWith('shares/')) return api(req, res, url, host);
            if (req.method === 'GET' && req.headers['sec-fetch-dest'] !== 'document') return file(req, res, host, name);
        }
        if ((req.method === 'GET' || req.method === 'HEAD') && req.headers['sec-fetch-dest'] === 'document' && req.headers['sec-fetch-mode'] === 'navigate')
            return shellDocument(req, res, host);
        return refuse(res);
    }

    // ---- the tab's signaling socket ----------------------------------------------------

    function upgrade(req, socket, accept) {
        const host = hostOf(req);
        const origin = originOfHost(host);
        const site = req.headers['sec-fetch-site'];
        if (req.headers.origin !== origin || (site !== undefined && site !== 'same-origin')) {
            socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
            return;
        }
        const ws = accept(req, socket);
        if (!ws) return;
        const nonce = b64(56);
        nonces.set(nonce, { host, exp: now() + NONCE_MS, socket: true });
        tlog.secrets.push(nonce);
        toBrowser(ws, { type: 'tab.challenge', nonce });
        let row = null;
        const timer = setTimeout(() => { if (row === null) ws.close(4002, 'no auth'); }, AUTH_MS);
        ws.onclose = () => { clearTimeout(timer); row?.sockets.delete(ws); };
        // In order, one at a time, as the CP reads its socket: a message sent
        // right after tab.auth waits for the auth's check.
        let queue = Promise.resolve();
        ws.onmessage = (text) => { queue = queue.then(() => onText(text)).catch(() => ws.close(4002, 'contract')); };
        const onText = async (text) => {
            let type;
            try { type = validateText(x.SCHEMA, 'signaling', null, text); } catch { ws.close(4002, 'contract'); return; }
            const msg = parseStrictJSON(text);
            if (row === null) {
                if (type !== 'tab.auth' || !nonces.delete(nonce)) { ws.close(4002, 'auth'); return; }
                const r = rowByKey(host, msg.jkt);
                const ok = r !== null && r.current === msg.jkt && (await verify(r.keys.get(msg.jkt), 'socket', origin, [nonce], msg.sig));
                tlog.auths.push({ at: now(), host, ok });
                if (!ok) { ws.close(4002, 'auth'); return; }
                if (r.state !== 'live') { ws.close(4001, 'ended'); return; }
                clearTimeout(timer);
                row = r;
                ws.jkt = msg.jkt;
                row.sockets.add(ws);
                return;
            }
            if (type === 'heartbeat') return;
            const c = conns.get(msg.cid);
            // Only this tab session's connections, made with this socket's key.
            if (!c || c.tab !== row || c.jkt !== ws.jkt || row.state !== 'live') return;
            log.signaling_in.push({ at: now(), user: row.target.user, type, cid: c.cid, code: msg.code ?? null });
            if (type === 'connection.open') {
                c.socket = ws;
                toHost(c.machine, { type: 'connection.request', cid: c.cid, permit: c.permit, transport: c.transport, ice_servers: c.ice_servers });
            } else if (type === 'connection.answer') toHost(c.machine, { type: 'connection.answer', cid: c.cid, sdp: msg.sdp });
            else if (type === 'connection.ice') toHost(c.machine, { type: 'connection.ice', cid: c.cid, candidate: msg.candidate });
        };
    }

    // ---- sign-out, and the specs' hooks ------------------------------------------------

    function signedOut(s) {
        for (const r of rows) if (r.s === s) endRow(r, 'signed_out');
    }

    async function testApi(req, res, url) {
        const p = url.pathname;
        if (p === '/__rt/tab/state') {
            return send(res, 200, JSON.stringify({
                ...tlog,
                rows: rows.map((r) => ({ host: r.host, state: r.state, keys: r.keys.size, current: r.current, sockets: r.sockets.size, copy: r.copy, user: r.target.user })),
                codes: [...codes.values()].map((c) => ({ host: c.host, spent: c.spent, i: c.i })),
            }), { 'Content-Type': 'application/json' });
        }
        if (req.method !== 'POST') return null;
        const body = JSON.parse((await readBody(req)) || '{}');
        if (p === '/__rt/tab/end') {
            // Every live row (or the host's) ends with state, as §5.3's events do.
            for (const r of rows) if (body.host === undefined || r.host === body.host) endRow(r, body.state);
            return send(res, 204, '');
        }
        if (p === '/__rt/tab/forget') {
            // Rows deleted with their keys (30 days after their end): the key is unknown.
            for (const r of [...rows]) { endRow(r, 'gone'); rows.splice(rows.indexOf(r), 1); }
            return send(res, 204, '');
        }
        if (p === '/__rt/tab/mint') {
            // An attacker's code: minted for a binding of her own, at a host.
            const row = rows.find((r) => r.host === body.host);
            const code = b64(32);
            const target = row?.target ?? (await targets('u1')).find((t) => `t${t.core}.${SUFFIX}` === body.host);
            codes.set(code, { host: body.host, s: row?.s ?? [...sessions.values()].at(-1), target: { ...target, copy: 'ask' }, b: body.binding, i: body.open_id, exp: now() + CODE_MS, spent: false });
            return send(res, 200, JSON.stringify({ code }), { 'Content-Type': 'application/json' });
        }
        if (p === '/__rt/tab/copy') {
            // tab.copy.request's push, or a raise the CP would never send.
            for (const r of rows) {
                if (r.state !== 'live') continue;
                if (body.raise !== true) r.copy = body.copy;
                for (const ws of r.sockets) toBrowser(ws, { type: 'tab.copy', copy: body.copy });
                tlog.pushes.push({ at: now(), host: r.host, copy: body.copy });
            }
            return send(res, 204, '');
        }
        if (p === '/__rt/tab/presence') {
            attachedBy = body.attached_by ?? [];
            leakShares = Array.isArray(body.leak_shares) ? body.leak_shares : [];
            return send(res, 204, '');
        }
        if (p === '/__rt/tab/off') {
            off = body.off === true;
            return send(res, 204, '');
        }
        if (p === '/__rt/tab/me-names') {
            const pick = {};
            for (const k of ['owner_name', 'resource_label', 'account_name', 'role']) if (typeof body[k] === 'string') pick[k] = body[k];
            meNames = Object.keys(pick).length === 0 ? null : pick;
            return send(res, 204, '');
        }
        if (p === '/__rt/tab/me-lie') {
            meLie = body.resource === undefined ? null
                : { machine: body.machine, resource: body.resource, kind: body.resource.startsWith('app_') ? 'app' : 'terminal' };
            return send(res, 204, '');
        }
        if (p === '/__rt/tab/end-share') {
            const sh = SHARES.find((y) => y.share_id === body.share_id);
            if (sh) endShare(sh);
            return send(res, 204, '');
        }
        if (p === '/__rt/tab/reset') {
            codes.clear(); nonces.clear(); tokens.clear(); attachedBy = []; meLie = null; meNames = null; leakShares = []; off = false;
            for (const r of rows) for (const ws of [...r.sockets]) ws.close(4001, 'reset');
            rows.length = 0;
            for (const k of Object.keys(tlog)) tlog[k] = [];
            for (const sh of SHARES) sh.ended = false;
            return send(res, 204, '');
        }
        return null;
    }

    return { on, isTabHost, serveTabHost, upgrade, dashboardRoute, signedOut, testApi };
}
