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
 * The browser side of the wire contract (internal/protocol/wire/schema.json,
 * docs/protocol/messages.md), dependency-free.
 *
 *  - parseStrictJSON: JSON text to plain values, refusing what the Go
 *    decoder refuses: duplicate members (also under ASCII case folding),
 *    anything but canonical non-negative integers, lone surrogates, more
 *    than four levels of nesting, trailing data, a top level that is not an
 *    object.
 *  - validate / validateText: a value or a text against a channel of a
 *    contract. The dashboard passes the full schema.json (bundled at build
 *    time); frames use FRAME_CONTRACT, generated from it.
 *  - validateFrameMessage: the ADR-0003 §5 schema allowlist for one
 *    postMessage value. Listeners still check event.source, event.origin
 *    and event.ports themselves.
 *
 * Every refusal throws WireError. Go (internal/protocol/wire) and this
 * module agree on every vector in protocol/vectors/wire/ (TestGoAndJSAgreeWire).
 */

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

// ---------------------------------------------------------------------------
// Strict JSON

const asciiFold = (s) => s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));

/** Parses JSON text strictly; the result's objects have a null prototype. */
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
        i++; // opening quote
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

// ---------------------------------------------------------------------------
// Validation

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

// C0, DEL, C1, bidi controls, line and paragraph separators, invisible
// characters (soft hyphen, zero-width space and joiners, word joiner and
// invisible operators, Mongolian vowel separator, BOM, tag characters) and
// noncharacters: exactly Go's forbiddenText.
function forbiddenText(cp) {
    return cp < 0x20 || cp === 0x7f || (cp >= 0x80 && cp <= 0x9f) ||
        cp === 0x061c || cp === 0x200e || cp === 0x200f || (cp >= 0x202a && cp <= 0x202e) ||
        (cp >= 0x2066 && cp <= 0x2069) || cp === 0x2028 || cp === 0x2029 ||
        cp === 0x00ad || cp === 0x180e || (cp >= 0x200b && cp <= 0x200d) || (cp >= 0x2060 && cp <= 0x2064) ||
        cp === 0xfeff || (cp >= 0xe0000 && cp <= 0xe007f) ||
        (cp >= 0xfdd0 && cp <= 0xfdef) || (cp & 0xfffe) === 0xfffe;
}

/**
 * Text from elsewhere made to fit the text format, as Go's SanitizeText:
 * every character forbiddenText refuses is dropped (a lone surrogate too),
 * and the rest is cut at a character boundary to at most maxBytes of UTF-8.
 * A terminal's title (term.js titleText) and the dashboard's copy of it
 * (runtime/terminal-signals.ts) both go through it. It may return ''.
 */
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

// init.path's rule (ADR-0014 §3.2, §6) is the frame contract's own: the app
// variant's pattern and length, which Go's validator holds to as well.
const APP_PATH = FRAME_CONTRACT.channels.frame.messages.init.variants
    .find((x) => x.fields.kind.const === 'app').fields.path;

/**
 * Why s is not an app path (init.path, the frame contract's pattern), or
 * null.
 */
export function appPathError(s) {
    if (typeof s !== 'string') return 'app path: not a string';
    if (s.length > APP_PATH.max_len) return `app path: over ${APP_PATH.max_len} bytes`;
    if (!re(APP_PATH.pattern).test(s)) return 'app path: does not match the contract';
    return null;
}

/**
 * The content frame's first document (ADR-0014 §3.2, §6): init's path, which
 * only the tab shell sends (lem-frame.js) and the contract's pattern already
 * held (appPathError), checked once more as a browser will resolve it against origin
 * (the frame's own): that origin, no fragment, exactly the path and query
 * given (a path the URL parser rewrites, as an empty query or a character it
 * encodes, is not opened), none of Lem's. Anything else, and no path at all,
 * is the front page, '/'.
 */
export function appFirstPath(path, origin) {
    if (path === undefined || appPathError(path) !== null) return '/';
    let u;
    try { u = new URL(path, origin); } catch { return '/'; }
    if (u.origin !== origin || u.hash !== '' || u.pathname + u.search !== path) return '/';
    if (/^\/(__bb|__bitbang__|__lem)/i.test(u.pathname)) return '/';
    return path;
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
            // An alternative of a later version than the message's is never
            // matched (schema since on a one_of alternative).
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
            // By index, refusing holes: forEach skips them, and a structured
            // clone can carry a sparse array.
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

// The message's members, with exactly one variant when it has variants.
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
        // A member of a later version than the message's (schema since).
        if (spec !== null && typeof spec === 'object' && spec.since !== undefined &&
            contract.version !== undefined && spec.since > contract.version) {
            fail(`${path}.${k}`, `a member of version ${spec.since}`);
        }
        check(contract, spec, v[k], `${path}.${k}`);
    }
}

// The version a message's members are checked against: its envelope v
// when that is an integer (the envelope's own spec refuses one the channel
// does not define), else the version the caller names (an operation
// document's, that of the session carrying it), else no gating. The
// contract is wrapped, not changed.
function versioned(contract, value, version) {
    const v = Object.prototype.hasOwnProperty.call(value, 'v') ? value.v : version;
    // The contract is frozen: its version is shadowed, not assigned.
    return Object.create(contract, { version: { value: Number.isInteger(v) ? v : undefined } });
}

/**
 * Validates a parsed value against a channel. For the http channel, name
 * is the body expected; for enveloped channels the discriminator names the
 * message and name is null. version, optional, is the control version an
 * operation document is checked at (the session's that carries it; it has
 * no v of its own): without it, no version gating. Returns the message name.
 */
export function validate(contract, channel, name, value, version) {
    const c = contract.channels[channel];
    if (c === undefined) fail(channel, 'unknown channel');
    if (!c.envelope) {
        const m = c.messages[name];
        if (m === undefined) fail(channel, `unknown body ${name}`);
        if (m.empty) fail(name, 'body must be empty');
        if (!isPlainObject(value)) fail(name, 'not an object');
        checkMessage(contract, Object.create(null), m, value, name);
        return name;
    }
    if (!isPlainObject(value)) fail(channel, 'not an object');
    const d = c.envelope.discriminator;
    const t = Object.prototype.hasOwnProperty.call(value, d) ? value[d] : undefined;
    if (typeof t !== 'string' || t === '') fail(`${channel}.${d}`, 'missing or not a string');
    if (!Object.prototype.hasOwnProperty.call(c.messages, t)) fail(`${channel}.${d}`, `unknown message type ${JSON.stringify(t)}`);
    const m = c.messages[t];
    const ctx = versioned(contract, value, version);
    // auth.*, hello and hello_ack are always version 1 (schema frozen).
    if (m.frozen && ctx.version !== undefined && ctx.version !== 1) fail(`${t}.v`, 'frozen at version 1');
    // A message of a later version than this one (schema since).
    if (m.since !== undefined && ctx.version !== undefined && m.since > ctx.version) fail(t, `a message of version ${m.since}`);
    const base = Object.assign(Object.create(null), { [d]: { type: 'string', min_len: 1 } });
    for (const [k, s] of Object.entries(c.envelope.members)) if (k !== d) base[k] = s;
    checkMessage(ctx, base, m, value, t);
    return t;
}

/**
 * Validates a parsed value against one named type of the contract (for a
 * value that is not a channel message, such as app.discover's opened
 * answer, app_discovery). Returns the type name.
 */
export function validateType(contract, typeName, value) {
    if (typeof typeName !== 'string' || !Object.prototype.hasOwnProperty.call(contract.types, typeName)) {
        fail(String(typeName), 'unknown type');
    }
    check(contract, typeName, value, typeName);
    return typeName;
}

/**
 * Validates message text: size caps, strict parse, then validate (version
 * as there).
 */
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

/**
 * The ADR-0003 §5 allowlist for one postMessage value: the frame contract,
 * then the message cap measured on its JSON form. Validation follows only
 * the schema's own shapes, so a hostile, deeply nested value is refused at
 * its first unexpected member without being walked. Returns the message
 * type (t). Throws WireError otherwise.
 */
export function validateFrameMessage(value) {
    const t = validate(FRAME_CONTRACT, 'frame', null, value);
    if (utf8Length(JSON.stringify(value)) > FRAME_CONTRACT.channels.frame.max_bytes) fail('frame', 'message over the cap');
    return t;
}

/**
 * The whole ADR-0003 §5 check for a message event, so no listener can
 * forget a part: the sender is exactly the expected window, from exactly
 * the expected origin, with no transferred ports (no frame message carries
 * any), and the value passes validateFrameMessage. Both expectations come
 * from configuration, never from the message. Returns the message type.
 */
export function acceptFrameEvent(event, { source, origin }) {
    if (source === undefined || source === null || typeof origin !== 'string') fail('frame', 'no expected source and origin');
    if (event.source !== source) fail('frame', 'unexpected source');
    if (event.origin !== origin) fail('frame', 'unexpected origin');
    if (event.ports !== undefined && event.ports !== null && event.ports.length !== 0) fail('frame', 'unexpected ports');
    return validateFrameMessage(event.data);
}

/**
 * The contract's ICE rule: every candidate belongs to the single data
 * m-line. Returns the RTCIceCandidateInit to pass to addIceCandidate.
 */
export function iceCandidateInit(candidate) {
    return { candidate, sdpMid: '0', sdpMLineIndex: 0 };
}
