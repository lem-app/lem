// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Must agree with Go (internal/protocol/wire) on every vector in protocol/vectors/wire/.

import { decodeBase64Url, validateOrigin, ProtocolError } from './lem-protocol.js';
import { FRAME_CONTRACT } from './lem-wire-frame.js';

export { FRAME_CONTRACT };

export class WireError extends Error {
    constructor(path, reason) {
        super(`wire: ${path}: ${reason}`);
        this.name = 'WireError';
        this.path = path;
    }
}

const fail = (path, reason) => { throw new WireError(path, reason); };
const MAX_SAFE = 9007199254740991;

const asciiFold = (s) => s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));

export function parseStrictJSON(text, maxDepth = 4) {
    if (typeof text !== 'string') fail('json', 'not text');
    let i = 0;
    const ws = () => {
        while (i < text.length) {
            const c = text.charCodeAt(i);
            if (c !== 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) break;
            i++;
        }
    };
    const str = () => {
        i++;
        let out = '';
        for (;;) {
            if (i >= text.length) fail('json', 'unterminated string');
            const c = text.charCodeAt(i);
            if (c === 0x22) { i++; return out; }
            if (c < 0x20) fail('json', 'control character in string');
            if (c >= 0xd800 && c <= 0xdbff) {
                const d = text.charCodeAt(i + 1);
                if (!(d >= 0xdc00 && d <= 0xdfff)) fail('json', 'lone surrogate');
                out += text[i] + text[i + 1];
                i += 2;
                continue;
            }
            if (c >= 0xdc00 && c <= 0xdfff) fail('json', 'lone surrogate');
            if (c !== 0x5c) { out += text[i++]; continue; }
            const e = text[i + 1];
            i += 2;
            const simple = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' }[e];
            if (simple !== undefined) { out += simple; continue; }
            if (e !== 'u') fail('json', 'bad escape');
            const u = hex4(i);
            i += 4;
            if (u >= 0xd800 && u <= 0xdbff) {
                if (text[i] !== '\\' || text[i + 1] !== 'u') fail('json', 'lone surrogate escape');
                const lo = hex4(i + 2);
                if (lo < 0xdc00 || lo > 0xdfff) fail('json', 'lone surrogate escape');
                i += 6;
                out += String.fromCharCode(u, lo);
            } else if (u >= 0xdc00 && u <= 0xdfff) {
                fail('json', 'lone surrogate escape');
            } else {
                out += String.fromCharCode(u);
            }
        }
    };
    const hex4 = (at) => {
        const h = text.slice(at, at + 4);
        if (!/^[0-9A-Fa-f]{4}$/.test(h)) fail('json', 'bad escape');
        return parseInt(h, 16);
    };
    const num = () => {
        const m = /^(?:0|[1-9][0-9]*)(?![0-9.eE+-])/.exec(text.slice(i, i + 32));
        if (m === null) fail('json', 'not a canonical non-negative integer');
        i += m[0].length;
        const n = Number(m[0]);
        if (n > MAX_SAFE) fail('json', 'integer beyond 2^53 - 1');
        return n;
    };
    const value = (depth) => {
        ws();
        const c = text[i];
        if (c === '{' || c === '[') {
            if (depth >= maxDepth) fail('json', 'too deep');
            return c === '{' ? obj(depth + 1) : arr(depth + 1);
        }
        if (c === '"') return str();
        if (c >= '0' && c <= '9') return num();
        for (const [lit, v] of [['true', true], ['false', false], ['null', null]]) {
            if (text.startsWith(lit, i)) { i += lit.length; return v; }
        }
        return fail('json', 'unexpected character');
    };
    const obj = (depth) => {
        i++;
        const out = Object.create(null);
        const folded = new Set();
        ws();
        if (text[i] === '}') { i++; return out; }
        for (;;) {
            ws();
            if (text[i] !== '"') fail('json', 'member name expected');
            const k = str();
            const f = asciiFold(k);
            if (folded.has(f)) fail('json', `duplicate member ${JSON.stringify(k)}`);
            folded.add(f);
            ws();
            if (text[i++] !== ':') fail('json', '":" expected');
            out[k] = value(depth);
            ws();
            if (text[i] === ',') { i++; continue; }
            if (text[i] === '}') { i++; return out; }
            fail('json', '"," or "}" expected');
        }
    };
    const arr = (depth) => {
        i++;
        const out = [];
        ws();
        if (text[i] === ']') { i++; return out; }
        for (;;) {
            out.push(value(depth));
            ws();
            if (text[i] === ',') { i++; continue; }
            if (text[i] === ']') { i++; return out; }
            fail('json', '"," or "]" expected');
        }
    };
    ws();
    if (text[i] !== '{') fail('json', 'top level is not an object');
    const v = value(0);
    ws();
    if (i !== text.length) fail('json', 'trailing data');
    return v;
}

function utf8Length(s) {
    let n = 0;
    for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (c < 0x80) n += 1;
        else if (c < 0x800) n += 2;
        else if (c >= 0xd800 && c <= 0xdbff) {
            const d = s.charCodeAt(i + 1);
            if (!(d >= 0xdc00 && d <= 0xdfff)) return -1;
            n += 4;
            i++;
        } else if (c >= 0xdc00 && c <= 0xdfff) return -1;
        else n += 3;
    }
    return n;
}

// Exactly Go's forbiddenText.
function forbiddenText(cp) {
    return cp < 0x20 || cp === 0x7f || (cp >= 0x80 && cp <= 0x9f) ||
        cp === 0x061c || cp === 0x200e || cp === 0x200f || (cp >= 0x202a && cp <= 0x202e) ||
        (cp >= 0x2066 && cp <= 0x2069) || cp === 0x2028 || cp === 0x2029 ||
        cp === 0x00ad || cp === 0x180e || (cp >= 0x200b && cp <= 0x200d) || (cp >= 0x2060 && cp <= 0x2064) ||
        cp === 0xfeff || (cp >= 0xe0000 && cp <= 0xe007f) ||
        (cp >= 0xfdd0 && cp <= 0xfdef) || (cp & 0xfffe) === 0xfffe;
}

// As Go's SanitizeText.
export function sanitizeText(s, maxBytes) {
    let out = '';
    let n = 0;
    for (const ch of String(s)) {
        const cp = ch.codePointAt(0);
        if ((cp >= 0xd800 && cp <= 0xdfff) || forbiddenText(cp)) continue;
        const len = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
        if (n + len > maxBytes) break;
        out += ch;
        n += len;
    }
    return out;
}

const APP_PATH = FRAME_CONTRACT.types.app_path;

export function appPathError(s) {
    if (typeof s !== 'string') return 'app path: not a string';
    if (s.length > APP_PATH.max_len) return `app path: over ${APP_PATH.max_len} bytes`;
    if (!re(APP_PATH.pattern).test(s)) return 'app path: does not match the contract';
    return null;
}

const APP_HASH = FRAME_CONTRACT.types.app_hash;

export function appHashError(s) {
    if (typeof s !== 'string') return 'app hash: not a string';
    if (s.length > APP_HASH.max_len) return `app hash: over ${APP_HASH.max_len} bytes`;
    if (!re(APP_HASH.pattern).test(s)) return 'app hash: does not match the contract';
    return null;
}

// A machine's own address over http, in the forms a server prints: it is opened as an app of it.
export const LOOPBACK = /^(?:localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::1\]|0\.0\.0\.0)$/;
// Every other form of one: a name under localhost, a trailing dot, and any IPv4 inside IPv6.
const LOOPBACK_ALIAS = /(?:^|\.)localhost\.?$|^\[::(?:ffff:[0-9a-f:]+|7f[0-9a-f]{2}:[0-9a-f]{1,4})?\]$/;
const loopback = (host) => LOOPBACK.test(host) || LOOPBACK_ALIAS.test(host);

// A sign-in that ends on the machine's own address, which on the device in hand is nothing. Read
// as deep as one address may carry another; one still encoded below that is taken for such.
const RETURNS_DEEP = 4;
function returnsToLoopback(u) {
    let s = u.search + u.hash;
    for (let i = 0; i <= RETURNS_DEEP; i++) {
        for (const m of s.matchAll(/(?:https?:[/\\]*|[/\\]{2,})([^/\\?#&\s"'<>]+)/gi)) {
            try {
                if (loopback(new URL(`http://${m[1]}`).hostname)) return true;
            } catch (e) {
            }
        }
        const next = s.replace(/%([2-7][0-9a-f])/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
        if (next === s) return false;
        s = next;
    }
    return true;
}

const OPEN_URL = FRAME_CONTRACT.types.open_url;

// Where a sign-in sends the browser once it is done, as wire.OpenReturnOf reads it: null for one that
// names no port of the machine's own, or not in this one plain way.
const RETURN = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):([1-9]\d{0,4})(?:\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)*\/?$/;
function openReturn(u) {
    if (u.protocol !== 'https:') return null;
    const given = u.search.slice(1).split('&').filter((p) => p.startsWith('redirect_uri='));
    if (given.length !== 1) return null;
    let to;
    try { to = decodeURIComponent(given[0].slice('redirect_uri='.length)); } catch { return null; }
    const m = RETURN.exec(to);
    if (m === null || Number(m[1]) > 65535) return null;
    return new URL(to).href;
}

// The address a sign-in that returns to the machine ended on, from what the user pasted: null for one
// that is not back with nothing but a query added.
export function returnedAddress(back, text) {
    if (typeof text !== 'string' || text.length > OPEN_URL.max_len) return null;
    const query = text.startsWith(back) ? text.slice(back.length) : null;
    return query !== null && /^(?:\?[!-"$-~]*)?$/.test(query) ? text : null;
}

// An address a program on the machine asks to have opened, as it is shown and opened: null for one
// nobody is asked about. local: it is the machine's own, over http. back: where on the machine a
// sign-in there returns to.
export function openAddress(text) {
    if (typeof text !== 'string' || new TextEncoder().encode(text).byteLength > OPEN_URL.max_len) return null;
    const host = /^https?:\/\/([^/?#@]+?)(?::\d*)?(?:[/?#]|$)/i.exec(text)?.[1];
    if (host === undefined || /[\u0000-\u0020\\\u007f-\u009f]/.test(text)) return null;
    let u;
    try { u = new URL(text); } catch { return null; }
    // 2130706433, %6cocalhost and full-width letters are each another host once read: the program
    // names the one that is opened, or none.
    if (host.toLowerCase() !== u.hostname) return null;
    if (u.href.length > OPEN_URL.max_len || !re(OPEN_URL.pattern).test(u.href)) return null;
    const local = u.protocol === 'http:' && LOOPBACK.test(u.hostname);
    if (!local && loopback(u.hostname)) return null;
    const back = openReturn(u);
    if (back !== null) return { href: u.href, local, back };
    return returnsToLoopback(u) ? null : { href: u.href, local };
}

// A page of the app at origin, path and query then fragment, exactly as given: null for one the
// URL parser would rewrite, another origin's, or one under the frame's own reserved paths.
export function appTarget(path, hash, origin) {
    if (appPathError(path) !== null) return null;
    if (hash !== undefined && appHashError(hash) !== null) return null;
    const want = path + (hash ?? '');
    let u;
    try { u = new URL(want, origin); } catch { return null; }
    if (u.origin !== origin || u.pathname + u.search !== path || u.hash !== (hash ?? '')) return null;
    if (/^\/(__bb|__bitbang__|__lem)/i.test(u.pathname)) return null;
    return want;
}

// A path the URL parser would rewrite is not opened; anything refused opens '/'.
export function appFirstPath(path, origin, hash) {
    if (path === undefined) return '/';
    return appTarget(path, hash, origin) ?? '/';
}

function checkFormat(format, s, path) {
    const guard = (fn) => {
        try {
            fn();
        } catch (e) {
            if (e instanceof ProtocolError) fail(path, e.message);
            throw e;
        }
    };
    switch (format) {
        case 'origin': return guard(() => validateOrigin(s));
        case 'base64url': return guard(() => decodeBase64Url(s));
        case 'text': case 'label': case 'path':
            for (const ch of s) {
                const cp = ch.codePointAt(0);
                if (forbiddenText(cp)) fail(path, 'control or bidi character');
                if ((format === 'label' || format === 'path') && ch === '#') fail(path, "'#' not allowed");
                if (format === 'path' && ch === ';') fail(path, "';' not allowed");
            }
            if (format === 'path' && s[0] !== '/') fail(path, 'not an absolute path');
            return undefined;
        default:
            return fail(path, `unknown format ${format}`);
    }
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) &&
    (Object.getPrototypeOf(v) === null || Object.getPrototypeOf(v) === Object.prototype);

const patternCache = new Map();
const re = (p) => {
    let r = patternCache.get(p);
    if (r === undefined) { r = new RegExp(p); patternCache.set(p, r); }
    return r;
};

function resolve(contract, spec) {
    while (typeof spec === 'string') {
        const t = contract.types[spec];
        if (t === undefined) throw new Error(`lem-wire: unknown type ${spec}`);
        spec = t;
    }
    return spec;
}

function check(contract, spec, v, path) {
    spec = resolve(contract, spec);
    if (spec.one_of) {
        let n = 0;
        for (const alt of spec.one_of) {
            if (alt !== null && typeof alt === 'object' && alt.since !== undefined &&
                contract.version !== undefined && alt.since > contract.version) continue;
            try { check(contract, alt, v, path); n++; } catch (e) { if (!(e instanceof WireError)) throw e; }
        }
        if (n !== 1) fail(path, `matches ${n} of ${spec.one_of.length} alternatives, want exactly 1`);
        return;
    }
    if ('const' in spec) {
        if (v !== spec.const || Object.is(v, -0)) fail(path, `must be ${JSON.stringify(spec.const)}`);
        return;
    }
    if (spec.enum) {
        if (!spec.enum.some((e) => e === v && !Object.is(v, -0))) fail(path, 'not one of the allowed values');
        return;
    }
    const type = spec.type ?? (spec.fields ? 'object' : undefined);
    switch (type) {
        case 'string': {
            if (typeof v !== 'string') fail(path, 'not a string');
            const n = utf8Length(v);
            if (n < 0) fail(path, 'lone surrogate');
            if (n < (spec.min_len ?? 0) || (spec.max_len && n > spec.max_len)) fail(path, `length ${n} bytes out of range`);
            if (spec.pattern && !re(spec.pattern).test(v)) fail(path, `does not match ${spec.pattern}`);
            if (spec.format) checkFormat(spec.format, v, path);
            return;
        }
        case 'integer':
            if (typeof v !== 'number' || !Number.isInteger(v) || Object.is(v, -0) || v < 0 || v > MAX_SAFE) {
                fail(path, 'not a canonical non-negative integer');
            }
            if ((spec.min !== undefined && v < spec.min) || (spec.max !== undefined && v > spec.max)) fail(path, 'integer out of range');
            if (spec.except !== undefined && spec.except.includes(v)) fail(path, 'integer out of range');
            return;
        case 'boolean':
            if (typeof v !== 'boolean') fail(path, 'not a boolean');
            return;
        case 'object':
            if (!isPlainObject(v)) fail(path, 'not an object');
            checkMembers(contract, spec.fields ?? {}, spec.optional ?? [], v, path);
            return;
        case 'array': {
            if (!Array.isArray(v) || (Object.getPrototypeOf(v) !== Array.prototype)) fail(path, 'not an array');
            const max = spec.max_items ?? Infinity;
            if (v.length < (spec.min_items ?? 0) || v.length > max) fail(path, `${v.length} items out of range`);
            // By index, refusing holes: forEach skips them, and a structured clone can carry a
            // sparse array.
            for (let i = 0; i < v.length; i++) {
                if (!(i in v)) fail(`${path}[${i}]`, 'hole in a sparse array');
                check(contract, spec.items, v[i], `${path}[${i}]`);
            }
            if ('contains' in spec && !v.some((x) => x === spec.contains)) fail(path, `must contain ${JSON.stringify(spec.contains)}`);
            return;
        }
        default:
            throw new Error(`lem-wire: schema has no type at ${path}`);
    }
}

function checkMessage(contract, base, m, v, path) {
    const fields = Object.assign(Object.create(null), base, m.fields);
    if (!m.variants) return checkMembers(contract, fields, m.optional ?? [], v, path);
    let n = 0;
    for (const variant of m.variants) {
        try {
            checkMembers(contract, Object.assign(Object.create(null), fields, variant.fields),
                [...(m.optional ?? []), ...(variant.optional ?? [])], v, path);
            n++;
        } catch (e) {
            if (!(e instanceof WireError)) throw e;
        }
    }
    if (n !== 1) fail(path, n === 0 ? 'matches no variant' : `matches ${n} variants, want exactly 1`);
}

function checkMembers(contract, fields, optional, v, path) {
    const folded = new Set();
    for (const k of Object.keys(v)) {
        const f = asciiFold(k);
        if (folded.has(f)) fail(`${path}.${k}`, 'duplicate member under ASCII case folding');
        folded.add(f);
        if (!Object.prototype.hasOwnProperty.call(fields, k)) fail(`${path}.${k}`, 'unknown member');
    }
    for (const [k, spec] of Object.entries(fields)) {
        if (!Object.prototype.hasOwnProperty.call(v, k)) {
            if (optional.includes(k)) continue;
            fail(`${path}.${k}`, 'missing');
        }
        if (spec !== null && typeof spec === 'object' && spec.since !== undefined &&
            contract.version !== undefined && spec.since > contract.version) {
            fail(`${path}.${k}`, `a member of version ${spec.since}`);
        }
        check(contract, spec, v[k], `${path}.${k}`);
    }
}

function versioned(contract, value, version) {
    const v = Object.prototype.hasOwnProperty.call(value, 'v') ? value.v : version;
    // The contract is frozen: its version is shadowed, not assigned.
    return Object.create(contract, { version: { value: Number.isInteger(v) ? v : undefined } });
}

// A body without an envelope, and a type checked on its own, have no version of their own: they
// are checked at the newest, as the Go side does, never at the contract file's own version.
const newest = (contract) => Object.create(contract, { version: { value: undefined } });

export function validate(contract, channel, name, value, version) {
    const c = contract.channels[channel];
    if (c === undefined) fail(channel, 'unknown channel');
    if (!c.envelope) {
        const m = c.messages[name];
        if (m === undefined) fail(channel, `unknown body ${name}`);
        if (m.empty) fail(name, 'body must be empty');
        if (!isPlainObject(value)) fail(name, 'not an object');
        checkMessage(newest(contract), Object.create(null), m, value, name);
        return name;
    }
    if (!isPlainObject(value)) fail(channel, 'not an object');
    const d = c.envelope.discriminator;
    const t = Object.prototype.hasOwnProperty.call(value, d) ? value[d] : undefined;
    if (typeof t !== 'string' || t === '') fail(`${channel}.${d}`, 'missing or not a string');
    if (!Object.prototype.hasOwnProperty.call(c.messages, t)) fail(`${channel}.${d}`, `unknown message type ${JSON.stringify(t)}`);
    const m = c.messages[t];
    const ctx = versioned(contract, value, version);
    if (m.frozen && ctx.version !== undefined && ctx.version !== 1) fail(`${t}.v`, 'frozen at version 1');
    if (m.since !== undefined && ctx.version !== undefined && m.since > ctx.version) fail(t, `a message of version ${m.since}`);
    const base = Object.assign(Object.create(null), { [d]: { type: 'string', min_len: 1 } });
    for (const [k, s] of Object.entries(c.envelope.members)) if (k !== d) base[k] = s;
    checkMessage(ctx, base, m, value, t);
    return t;
}

export function validateType(contract, typeName, value) {
    if (typeof typeName !== 'string' || !Object.prototype.hasOwnProperty.call(contract.types, typeName)) {
        fail(String(typeName), 'unknown type');
    }
    check(newest(contract), typeName, value, typeName);
    return typeName;
}

// A session's own name on its machine: the engine's, and never made or read into here.
export function isSessionKey(value) {
    try {
        validateType(FRAME_CONTRACT, 'session_key', value);
        return true;
    } catch {
        return false;
    }
}

export function validateText(contract, channel, name, text, version) {
    const c = contract.channels[channel];
    if (c === undefined) fail(channel, 'unknown channel');
    const n = utf8Length(text);
    if (n < 0) fail(channel, 'lone surrogate');
    if (n > c.max_bytes) fail(channel, `message of ${n} bytes over the cap`);
    if (!c.envelope) {
        const m = c.messages[name];
        if (m === undefined) fail(channel, `unknown body ${name}`);
        if (m.empty) {
            if (text !== '') fail(name, 'body must be empty');
            return name;
        }
        if (m.max_bytes && n > m.max_bytes) fail(name, 'body over its cap');
        return validate(contract, channel, name, parseStrictJSON(text, contract.max_depth));
    }
    const v = parseStrictJSON(text, contract.max_depth);
    const got = validate(contract, channel, null, v, version);
    const m = c.messages[got];
    if (m.max_bytes && n > m.max_bytes) fail(got, 'message over its cap');
    return got;
}

// Follows only the schema's own shapes, so a hostile, deeply nested value is refused at its first
// unexpected member without being walked.
export function validateFrameMessage(value) {
    const t = validate(FRAME_CONTRACT, 'frame', null, value);
    if (utf8Length(JSON.stringify(value)) > FRAME_CONTRACT.channels.frame.max_bytes) fail('frame', 'message over the cap');
    return t;
}

// The whole check in one place so no listener can forget a part. The expectations come from
// configuration, never from the message.
export function acceptFrameEvent(event, { source, origin }) {
    if (source === undefined || source === null || typeof origin !== 'string') fail('frame', 'no expected source and origin');
    if (event.source !== source) fail('frame', 'unexpected source');
    if (event.origin !== origin) fail('frame', 'unexpected origin');
    if (event.ports !== undefined && event.ports !== null && event.ports.length !== 0) fail('frame', 'unexpected ports');
    return validateFrameMessage(event.data);
}

export function iceCandidateInit(candidate) {
    return { candidate, sdpMid: '0', sdpMLineIndex: 0 };
}
