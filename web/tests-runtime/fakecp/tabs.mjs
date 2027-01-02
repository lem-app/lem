// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

/**
 * Own tabs in the fake control plane: what the real tab shell needs, and no
 * more. Only with the global hook "lem-shell" do t hosts serve the real
 * shell; without it they keep the harness's fixture shell.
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
        refuse, splice, toBrowser, toHost, openConnection, restartConnection, validate, validateText, parseStrictJSON, WireError, originCore,
        encodeBase64Url, decodeBase64Url, TYPES, on } = x;
    const b64 = (n) => encodeBase64Url(randomBytes(n));
    const sha = (b) => createHash('sha256').update(b).digest();
    const now = () => Date.now();

    const codes = new Map();      // code -> { host, s, target, b, i, exp, spent }
    const nonces = new Map();     // nonce -> { host, exp }
    const rows = [];              // tab sessions
    const tokens = new Map();     // token -> { row, exp }
    const tlog = { exchanges: [], requests: [], auths: [], frames: [], pushes: [], secrets: [], revokes: [] };
    let attachedBy = [];
    let meLie = null;
    let meNames = null;
    let leakShares = [];
    let off = false;

    const hostOf = (req) => (req.headers.host ?? '').toLowerCase().replace(/:443$/, '');
    const isTabHost = (host) => new RegExp(`^t[a-z2-7]{20}\\.${SUFFIX.replaceAll('.', '\\.')}$`).test(host);
    const originOfHost = (host) => `https://${host}`;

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

    // A t host may frame its a or r host only once a live code or a row names it.
    function frameHostOf(host) {
        const core = host.slice(1, 21);
        const known = [...codes.values()].some((c) => c.host === host && !c.spent && c.exp > now()) || rows.some((r) => r.host === host);
        if (!known) return '';
        const t = rows.find((r) => r.host === host)?.target ?? [...codes.values()].find((c) => c.host === host)?.target;
        return `https://${t.kind === 'app' ? 'a' : 'r'}${core}.${SUFFIX}`;
    }

    // Cookie routes: the caller has checked the session.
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
            // A share's copy is always off.
            const target = { ...t, copy: t.share ? 'off' : (body.copy ?? 'ask') };
            codes.set(code, { host, s, target, b: body.binding, i: body.open_id, exp: now() + CODE_MS, spent: false });
            tlog.secrets.push(code);
            return json(res, 201, 'tab.create.response', { url: `${originOfHost(host)}/__lem/tab/land#i=${body.open_id}&c=${code}` });
        }
        return null;
    }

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

    // As the CP: a short session's tab opens only in the run of the browser it was opened in.
    const otherRun = (row, run) => row.s.ends_at !== undefined && (run === undefined || run !== row.run);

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
        // me-lie names another resource of the user's, so a spec sees the
        // shell hold its host's core to it.
        const t = meLie === null ? row.target : { ...row.target, ...meLie };
        const m = MACHINES[t.machine];
        const r = m.resources.find((y) => y.ref.id === t.resource);
        const user = USERS[t.user];
        // owner_id: the resource's owner, in a guest's tab too.
        const body = { user_id: user.user_id, owner_id: USERS[m.owner].user_id, machine_id: t.machine, resource: t.resource, kind: t.kind,
            account_name: user.display_name, copy: row.copy };
        if (t.kind === 'app') body.upstream = { port: r.upstream.port, family: r.upstream.family };
        if (r) body.resource_label = r.label;
        // A guest is not told what the owner calls the machine.
        if (t.share) {
            body.share_id = t.share.share_id;
            body.role = t.share.role;
            body.owner_name = USERS[m.owner].display_name;
        } else body.machine_alias = m.alias;
        if (meNames !== null) Object.assign(body, meNames);
        return body;
    }

    // As the CP: a connection whose key or tab session ended is forgotten, so nothing opens it.
    function dropConns(row, old) {
        const gone = [...conns.values()].filter((c) => c.tab === row && old(c));
        for (const c of gone) conns.delete(c.cid);
        if (gone.length > 0) toHost(row.target.machine, { type: 'policy.revoke', epoch: 0, permit_ids: gone.map((c) => c.jti) });
    }

    function endRow(row, state) {
        if (row.state !== 'live') return;
        row.state = state;
        for (const [k, t] of tokens) if (t.row === row) tokens.delete(k);
        dropConns(row, () => true);
        for (const ws of [...row.sockets]) ws.close(4001, 'tab session ended');
    }

    async function api(req, res, url, host) {
        const p = url.pathname.slice('/__lem/tab'.length);
        const origin = originOfHost(host);
        tlog.requests.push({ at: now(), host, route: p, method: req.method, auth: req.headers.authorization !== undefined, site: req.headers['sec-fetch-site'] ?? null, cookie: req.headers.cookie !== undefined });
        // Off, every route is the uniform not_found; the document is still
        // served, so a spec sees what the shell makes of that.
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
                if (c.s.ends_at !== undefined && body.run === undefined) return fail('no_run');
                c.spent = true;
                let row = rows.find((r) => r.host === host && r.s === c.s && r.state === 'live');
                if (!row) {
                    row = { host, s: c.s, target: c.target, copy: c.target.copy, keys: new Map(), current: '', state: 'live', sockets: new Set() };
                    rows.push(row);
                } else {
                    // Re-keyed: the earlier key's sockets close 4000 and its connections are revoked.
                    dropConns(row, (y) => y.jkt !== jkt);
                    for (const ws of [...row.sockets]) if (ws.jkt !== jkt) ws.close(4000, 're-keyed');
                }
                row.keys.set(jkt, pub);
                tlog.secrets.push(jkt, body.o, body.sig, ...(body.run === undefined ? [] : [body.run]));
                row.current = jkt;
                row.run = body.run;
                tlog.exchanges.push({ at: now(), host, proof, ok: true, why: '' });
                return json(res, 200, 'tab.token.response', issue(row));
            }
            if (p === '/token' && req.method === 'POST') {
                validateText(x.SCHEMA, 'http', 'tab.token.request', text);
                const body = parseStrictJSON(text);
                tlog.secrets.push(body.sig);
                if (!spendNonce(host, body.nonce)) return problem(res, 409, 'conflict', 'Conflict');
                const row = rowByKey(host, body.jkt);
                // As the CP: a key no row holds is unknown_key; a held key's bad
                // signature is not_found.
                if (!row) return problem(res, 404, 'unknown_key', 'Unknown key');
                if (!(await verify(row.keys.get(body.jkt), 'token', origin, [body.nonce], body.sig))) return problem(res, 404, 'not_found', 'Not found');
                if (row.state !== 'live') return json(res, 200, 'tab.token.response', { state: row.state });
                if (row.current !== body.jkt) return json(res, 200, 'tab.token.response', { state: 'rekeyed' });
                if (otherRun(row, body.run)) return json(res, 200, 'tab.token.response', { state: 'signed_out' });
                return json(res, 200, 'tab.token.response', issue(row));
            }
            if ((p === '/me' || p === '/presence') && req.method === 'GET') {
                const row = bearer(req, host);
                if (!row) return problem(res, 401, 'unauthenticated', 'Sign in');
                if (p === '/me') return json(res, 200, 'tab.me.response', meOf(row));
                const online = x.hosts[row.target.machine] !== undefined;
                const body = { online, attached_by: attachedBy.map((e) => ({ resource: row.target.resource, ...e })) };
                // Shares go to the owner's tab only; leak_shares plants some in a
                // guest's so a spec sees the shell refuse them.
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
                if (!row || row.state !== 'live' || row.current !== body.jkt || row.s.revoked || otherRun(row, body.run)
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
                if (!row || row.state !== 'live' || row.current !== body.jkt || otherRun(row, body.run) || row.target.share || !sh || sh.ended || sh.owner !== row.target.user || sh.resource !== row.target.resource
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

    // Files under /__lem/tab/, never a document.
    function file(req, res, host, name) {
        const clean = name.replace(/^\/+/, '');
        if (clean === '' || clean === 'tab.html' || clean.includes('..') || extname(clean) === ''
            || ['.html', '.htm', '.svg', '.xml'].includes(extname(clean).toLowerCase())) return refuse(res);
        const path = join(DASH, '__lem/tab', clean);
        try { if (!statSync(path).isFile()) return refuse(res); } catch { return refuse(res); }
        return send(res, 200, readFileSync(path), { 'Content-Type': TYPES[extname(clean)] ?? 'application/octet-stream',
            'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'", 'Cross-Origin-Resource-Policy': 'same-origin',
            'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-cache' });
    }

    // The headers must match the real CP's shell document.
    function shellDocument(req, res, host) {
        const frame = frameHostOf(host) || "'none'";
        tlog.frames.push({ at: now(), host, frame });
        const body = splice(readFileSync(join(DASH, '__lem/tab/tab.html'), 'utf8'));
        return send(res, 200, req.method === 'HEAD' ? '' : body, {
            'Content-Type': TYPES['.html'],
            'Content-Security-Policy': `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' wss://${host}; frame-src ${frame}; worker-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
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
                if (r.state !== 'live' || otherRun(r, msg.run)) { ws.close(4001, 'ended'); return; }
                clearTimeout(timer);
                row = r;
                ws.jkt = msg.jkt;
                row.sockets.add(ws);
                return;
            }
            if (type === 'heartbeat') return;
            const c = conns.get(msg.cid);
            if (row.state !== 'live') return;
            // Only this tab session's connections, made with this socket's key.
            const mine = c?.tab === row && c.jkt === ws.jkt;
            if (type === 'connection.restart') return restartConnection(row.s, ws, msg.cid, mine ? c : undefined);
            if (!mine && type !== 'connection.open') return;
            log.signaling_in.push({ at: now(), user: row.target.user, type, cid: msg.cid, code: msg.code ?? null });
            if (type === 'connection.open') openConnection(mine ? c : undefined, ws, msg.cid);
            else if (type === 'connection.answer') toHost(c.machine, { type: 'connection.answer', cid: c.cid, sdp: msg.sdp });
            else if (type === 'connection.ice') toHost(c.machine, { type: 'connection.ice', cid: c.cid, candidate: msg.candidate });
        };
    }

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
            for (const r of rows) if (body.host === undefined || r.host === body.host) endRow(r, body.state);
            return send(res, 204, '');
        }
        if (p === '/__rt/tab/forget') {
            // Rows deleted with their keys, as the CP does long after their end.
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
            // raise: a push the CP would never send.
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
        if (p === '/__rt/tab/drop-signaling') {
            for (const r of rows) for (const ws of [...r.sockets]) ws.close(4000, 'restart');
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
