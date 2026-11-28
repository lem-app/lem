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
 * What ADR-0002 asks the browser to compute and verify, as a dependency-free
 * ES module. It is the counterpart of the Go package internal/protocol and is
 * tested against the same vector files (protocol/identity-v1-vectors.json,
 * protocol/permit-v1-vectors.json); internal/protocol's TestGoAndJSAgree runs
 * both over every vector and compares the results.
 *
 *  - parseSdpFingerprint: the §5 SDP grammar, for fp_B (throwaway offer and
 *    the real answer) and fp_H (the host's offer).
 *  - verifyOffer: §9 "Browser, on the offer", steps 2-3: fp_H by the grammar,
 *    then HP verified with WebCrypto Ed25519 over M_host rebuilt from the
 *    page's own values. There is no JavaScript Ed25519 fallback (Q4).
 *  - permitHash, encodeHostProof, x5tS256, humanFingerprint, strict
 *    base64url: the encodings those steps and the approval page need.
 *
 * Ed25519 verification is strict in the same way as Go's: before WebCrypto
 * sees them, the public key and R must be canonical and not of small order,
 * and S must be below the group order. Engines differ on these edge cases,
 * and the pre-checks make the answers agree on them. One difference they do
 * not remove: for a key or R of mixed order (a prime-order point plus a
 * torsion component), an engine that verifies cofactored could accept a
 * signature that Go (cofactorless) rejects. Only the key's holder can make
 * such a signature, so it gives a forger nothing.
 *
 * WebCrypto features used: crypto.subtle.digest('SHA-256'), and
 * importKey('raw', ..., {name: 'Ed25519'}) with verify. Ed25519 in WebCrypto
 * is recent in browsers and its availability was not confirmed here (see
 * docs/adr/0002-implementation-notes.md; browser test B-1).
 */

/** Thrown for every input this module refuses. */
export class ProtocolError extends Error {
    constructor(message) {
        super(message);
        this.name = 'ProtocolError';
    }
}

const fail = (what) => { throw new ProtocolError(what); };

export const DOMAIN_CONNECT_HOST = 'lem-connect-host-v1';

// ---------------------------------------------------------------------------
// §5 primitives

function isStr16(s) {
    if (typeof s !== 'string' || s.length < 1 || s.length > 255) return false;
    for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (c < 0x21 || c > 0x7e) return false;
    }
    return true;
}

function asciiBytes(s) {
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (c > 0x7f) fail('not ASCII');
        out[i] = c;
    }
    return out;
}

/** D(s) = ASCII(s) || 0x00 */
export function encodeDomain(tag) {
    const b = asciiBytes(tag);
    const out = new Uint8Array(b.length + 1);
    out.set(b);
    return out;
}

/** str16(s) = u16be(len) || ASCII(s), s matching ^[\x21-\x7e]{1,255}$ */
export function encodeStr16(s) {
    if (!isStr16(s)) fail('str16: must match ^[\\x21-\\x7e]{1,255}$');
    const out = new Uint8Array(2 + s.length);
    out[0] = s.length >> 8;
    out[1] = s.length & 0xff;
    out.set(asciiBytes(s), 2);
    return out;
}

// LDH labels of at most 63 characters; no IPv6 literals (as in Go).
const ORIGIN_RE = new RegExp(
    '^https://' +
    '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*' +
    '(?::([1-9][0-9]{0,4}))?$');

/**
 * The control-plane origin as signed messages carry it: the ASCII https
 * origin serialization, lower case, no trailing slash, no default port.
 * Throws ProtocolError otherwise.
 */
export function validateOrigin(s) {
    const m = isStr16(s) ? ORIGIN_RE.exec(s) : null;
    if (m === null) fail('cp_origin: not a serialized https origin');
    if (m[1] !== undefined) {
        const port = Number(m[1]);
        if (port > 65535 || port === 443) fail('cp_origin: port out of range or default');
    }
}

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64_INDEX = new Map([...B64_ALPHABET].map((c, i) => [c, i]));

/**
 * Strict base64url without padding: refuses '=', any character outside the
 * URL alphabet (CR and LF included), an impossible length and non-zero
 * trailing bits.
 */
export function decodeBase64Url(s) {
    if (typeof s !== 'string' || s.length % 4 === 1) fail('not strict unpadded base64url');
    const out = new Uint8Array(Math.floor(s.length * 6 / 8));
    let acc = 0, bits = 0, j = 0;
    for (const c of s) {
        const v = B64_INDEX.get(c);
        if (v === undefined) fail('not strict unpadded base64url');
        acc = (acc << 6) | v;
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            out[j++] = (acc >> bits) & 0xff;
        }
        acc &= (1 << bits) - 1;
    }
    if (acc !== 0) fail('not strict unpadded base64url');
    return out;
}

export function encodeBase64Url(bytes) {
    let s = '';
    let acc = 0, bits = 0;
    for (const b of bytes) {
        acc = (acc << 8) | b;
        bits += 8;
        while (bits >= 6) {
            bits -= 6;
            s += B64_ALPHABET[(acc >> bits) & 63];
        }
        acc &= (1 << bits) - 1;
    }
    if (bits > 0) s += B64_ALPHABET[(acc << (6 - bits)) & 63];
    return s;
}

function decodeBase64UrlN(s, n) {
    const b = decodeBase64Url(s);
    if (b.length !== n) fail(`base64url value is ${b.length} bytes, want ${n}`);
    return b;
}

// ---------------------------------------------------------------------------
// SDP fingerprint grammar (§5)

const FP_PREFIX = 'a=fingerprint:';
const FP_HASH = 'sha-256';
const FP_HEX_LEN = 32 * 3 - 1;

// ASCII-only lower-casing. String.prototype.toLowerCase folds Unicode
// (U+212A KELVIN SIGN becomes 'k'); the grammar folds A-Z only, as Go does.
function asciiLower(s) {
    return s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

function hexNibble(c) {
    if (c >= 0x30 && c <= 0x39) return [c - 0x30, 0];
    if (c >= 0x41 && c <= 0x46) return [c - 0x41 + 10, 1];
    if (c >= 0x61 && c <= 0x66) return [c - 0x61 + 10, 2];
    return null;
}

function parseFingerprintValue(s) {
    if (s.length !== FP_HASH.length + 1 + FP_HEX_LEN) return null;
    if (asciiLower(s.slice(0, FP_HASH.length)) !== FP_HASH || s[FP_HASH.length] !== ' ') return null;
    const hex = s.slice(FP_HASH.length + 1);
    const fp = new Uint8Array(32);
    let cases = 0;
    for (let i = 0; i < 32; i++) {
        if (i > 0 && hex[3 * i - 1] !== ':') return null;
        const hi = hexNibble(hex.charCodeAt(3 * i));
        const lo = hexNibble(hex.charCodeAt(3 * i + 1));
        if (hi === null || lo === null) return null;
        cases |= hi[1] | lo[1];
        fp[i] = (hi[0] << 4) | lo[0];
    }
    if (cases === 3) return null; // hex neither all upper nor all lower case
    return fp;
}

const FP_LIKE = 'a=fingerprint';

// Rule 2: with every code unit outside 0x21-0x7e dropped and A-Z folded,
// does the line start with "a=fingerprint"? Go drops bytes instead; in both
// only ASCII survives, so the two agree.
function fingerprintLike(line) {
    let n = 0;
    for (let i = 0; i < line.length && n < FP_LIKE.length; i++) {
        let c = line.charCodeAt(i);
        if (c < 0x21 || c > 0x7e) continue;
        if (c >= 0x41 && c <= 0x5a) c += 32;
        if (c !== FP_LIKE.charCodeAt(n)) return false;
        n++;
    }
    return n === FP_LIKE.length;
}

/**
 * Applies the §5 grammar to a whole SDP and returns the 32-byte sha-256
 * fingerprint. Throws ProtocolError if any line holds a CR other than its
 * last character, or any fingerprint-like line (" a=fingerprint:",
 * "a =fingerprint:", "A=FINGERPRINT :" and the like) is not exactly
 * "a=fingerprint:sha-256 HH(:HH){31}", or there is none, or they carry
 * different values.
 */
export function parseSdpFingerprint(sdp) {
    if (typeof sdp !== 'string') fail('SDP fingerprint rejected');
    let found = null;
    for (let line of sdp.split('\n')) {
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (line.includes('\r')) fail('SDP fingerprint rejected');
        if (!fingerprintLike(line)) continue;
        if (line.length < FP_PREFIX.length || asciiLower(line.slice(0, FP_PREFIX.length)) !== FP_PREFIX) {
            fail('SDP fingerprint rejected');
        }
        const v = parseFingerprintValue(line.slice(FP_PREFIX.length));
        if (v === null || (found !== null && !bytesEqual(found, v))) fail('SDP fingerprint rejected');
        found = v;
    }
    if (found === null) fail('SDP fingerprint rejected');
    return found;
}

export function bytesEqual(a, b) {
    if (a.length !== b.length) return false;
    let d = 0;
    for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
    return d === 0;
}

/** The permit's cnf.x5t#S256 for a certificate fingerprint. */
export function x5tS256(fp) {
    if (!(fp instanceof Uint8Array) || fp.length !== 32) fail('fingerprint must be 32 bytes');
    return encodeBase64Url(fp);
}

// ---------------------------------------------------------------------------
// M_host (§5, §9)

function u32be(n) {
    if (!Number.isInteger(n) || n < 1 || n > 0xffffffff) fail('key_version: an integer from 1 to 2^32-1');
    return Uint8Array.of(n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);
}

function f32(b, what) {
    if (!(b instanceof Uint8Array) || b.length !== 32) fail(`${what}: must be 32 bytes`);
    return b;
}

function concat(parts) {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let o = 0;
    for (const p of parts) {
        out.set(p, o);
        o += p.length;
    }
    return out;
}

/**
 * M_host = D("lem-connect-host-v1") ‖ str16(cp_origin) ‖ str16(cid) ‖
 *          str16(machine_id) ‖ u32be(key_version) ‖ F32(permit_hash) ‖ fp(fp_H)
 */
export function encodeHostProof({ cpOrigin, cid, machineId, keyVersion, permitHash, hostFingerprint }) {
    validateOrigin(cpOrigin);
    return concat([
        encodeDomain(DOMAIN_CONNECT_HOST),
        encodeStr16(cpOrigin),
        encodeStr16(cid),
        encodeStr16(machineId),
        u32be(keyVersion),
        f32(permitHash, 'permit_hash'),
        Uint8Array.of(0x01),
        f32(hostFingerprint, 'host_fingerprint'),
    ]);
}

/** permit_hash = SHA-256(ASCII compact JWS exactly as received). */
export async function permitHash(permit) {
    if (typeof permit !== 'string') fail('permit must be a string');
    return new Uint8Array(await crypto.subtle.digest('SHA-256', asciiBytes(permit)));
}

// Three non-empty segments of base64url characters: anything else is not a
// permit the host could have accepted.
const COMPACT_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

// ---------------------------------------------------------------------------
// Strict Ed25519

// The y-coordinates (sign bit cleared) of the eight points of small order.
// internal/protocol's vectors list them as ed25519.small_order_y_hex, derived
// from the curve, and the tests check this copy against that list.
export const SMALL_ORDER_Y_HEX = Object.freeze([
    '0000000000000000000000000000000000000000000000000000000000000000',
    '0100000000000000000000000000000000000000000000000000000000000000',
    '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05',
    'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a',
    'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
]);
const SMALL_ORDER_Y = SMALL_ORDER_Y_HEX.map(hexToBytes);

// p = 2^255 - 19 and the group order L, little-endian.
const FIELD_P = hexToBytes('edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f');
const GROUP_L = hexToBytes('edd3f55c1a631258d69cf7a2def9de1400000000000000000000000000000010');

function hexToBytes(h) {
    const out = new Uint8Array(h.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(h.substr(2 * i, 2), 16);
    return out;
}

// a < b for 32-byte little-endian integers.
function lessThanLE(a, b) {
    for (let i = 31; i >= 0; i--) {
        if (a[i] !== b[i]) return a[i] < b[i];
    }
    return false;
}

// Field arithmetic mod p, only to decide whether y is on the curve.
const P_BIG = (1n << 255n) - 19n;
const modP = (a) => ((a % P_BIG) + P_BIG) % P_BIG;
function powP(b, e) {
    let r = 1n;
    b = modP(b);
    while (e > 0n) {
        if (e & 1n) r = (r * b) % P_BIG;
        b = (b * b) % P_BIG;
        e >>= 1n;
    }
    return r;
}
// d = -121665 / 121666 mod p (RFC 8032 §5.1).
const CURVE_D = modP(-121665n * powP(121666n, P_BIG - 2n));

// The curve -x^2 + y^2 = 1 + d x^2 y^2 has a point with this y iff
// x^2 = (y^2 - 1) / (d y^2 + 1) is a square mod p (0 included).
function yOnCurve(y) {
    let n = 0n;
    for (let i = 31; i >= 0; i--) n = (n << 8n) | BigInt(y[i]);
    const yy = (n * n) % P_BIG;
    const x2 = modP((yy - 1n) * powP(CURVE_D * yy + 1n, P_BIG - 2n));
    return x2 === 0n || powP(x2, (P_BIG - 1n) / 2n) === 1n;
}

/**
 * True when b canonically encodes a curve point (y < p and on the curve)
 * that is not of small order: the same decision as Go's strictPoint. The
 * points with x = 0 are both of small order, so the sign bit never needs
 * checking separately. (Admitting a key additionally needs prime order;
 * that is done where keys are admitted, in Go.)
 */
export function isStrictPoint(b) {
    if (!(b instanceof Uint8Array) || b.length !== 32) return false;
    const y = Uint8Array.from(b);
    y[31] &= 0x7f;
    if (!lessThanLE(y, FIELD_P)) return false;
    if (SMALL_ORDER_Y.some((s) => bytesEqual(s, y))) return false;
    return yOnCurve(y);
}

/**
 * Strict Ed25519 verification: the pre-checks above on A and R, S < L,
 * then WebCrypto. Resolves to a boolean; never throws for bad input.
 */
export async function verifyEd25519(pub, msg, sig) {
    if (!(sig instanceof Uint8Array) || sig.length !== 64 || !(msg instanceof Uint8Array)) return false;
    if (!isStrictPoint(pub) || !isStrictPoint(sig.subarray(0, 32))) return false;
    if (!lessThanLE(sig.subarray(32), GROUP_L)) return false;
    try {
        const key = await crypto.subtle.importKey('raw', pub, { name: 'Ed25519' }, false, ['verify']);
        return await crypto.subtle.verify({ name: 'Ed25519' }, key, sig, msg);
    } catch (e) {
        // A key WebCrypto cannot decode (y off the curve) is a failed check.
        // Anything else, such as Ed25519 being unsupported, is not swallowed.
        if (e instanceof DOMException && e.name === 'DataError') return false;
        throw e;
    }
}

// ---------------------------------------------------------------------------
// §9 "Browser, on the offer"

/**
 * Steps 2-3 of the browser's offer check. All inputs are the page's own
 * values from its POST /v1/connections request and response, except
 * offerSdp and proof, which came through signaling. hostKey and proof are
 * base64url. Resolves to fp_H (32 bytes); only then may the frame call
 * setRemoteDescription. Rejects with ProtocolError('host identity check
 * failed') on any failure.
 */
export async function verifyOffer({ cpOrigin, cid, machineId, keyVersion, permit, hostKey, proof, offerSdp }) {
    const refuse = () => { throw new ProtocolError('host identity check failed'); };
    let fpH, msg, pub, sig;
    try {
        if (typeof permit !== 'string' || !COMPACT_RE.test(permit)) refuse();
        pub = decodeBase64UrlN(hostKey, 32);
        sig = decodeBase64UrlN(proof, 64);
        fpH = parseSdpFingerprint(offerSdp);
        msg = encodeHostProof({
            cpOrigin, cid, machineId, keyVersion,
            permitHash: await permitHash(permit),
            hostFingerprint: fpH,
        });
    } catch (e) {
        if (e instanceof ProtocolError) refuse();
        throw e;
    }
    if (!(await verifyEd25519(pub, msg, sig))) refuse();
    return fpH;
}

// ---------------------------------------------------------------------------
// Human key fingerprint (§5)

const B32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/**
 * The first 20 characters of the unpadded upper-case base32 of
 * SHA-256(raw public key), as XXXX-XXXX-XXXX-XXXX-XXXX.
 */
export async function humanFingerprint(pub) {
    if (!(pub instanceof Uint8Array) || pub.length !== 32) fail('public key must be 32 bytes');
    const h = new Uint8Array(await crypto.subtle.digest('SHA-256', pub));
    let s = '';
    let acc = 0, bits = 0;
    for (const b of h) {
        acc = (acc << 8) | b;
        bits += 8;
        while (bits >= 5 && s.length < 20) {
            bits -= 5;
            s += B32_ALPHABET[(acc >> bits) & 31];
        }
        acc &= (1 << bits) - 1;
    }
    return s.match(/.{4}/g).join('-');
}
