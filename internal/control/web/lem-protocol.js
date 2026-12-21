// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Must agree with Go's internal/protocol on every shared vector (TestGoAndJSAgree). The Ed25519
// pre-checks
// make engines agree with Go on edge cases; a cofactored engine could still accept a mixed-order
// signature
// Go rejects, but only the key's holder can make one.

export class ProtocolError extends Error {
    constructor(message) {
        super(message);
        this.name = 'ProtocolError';
    }
}

const fail = (what) => { throw new ProtocolError(what); };

export const DOMAIN_CONNECT_HOST = 'lem-connect-host-v1';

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

export function encodeDomain(tag) {
    const b = asciiBytes(tag);
    const out = new Uint8Array(b.length + 1);
    out.set(b);
    return out;
}

export function encodeStr16(s) {
    if (!isStr16(s)) fail('str16: must match ^[\\x21-\\x7e]{1,255}$');
    const out = new Uint8Array(2 + s.length);
    out[0] = s.length >> 8;
    out[1] = s.length & 0xff;
    out.set(asciiBytes(s), 2);
    return out;
}

// No IPv6 literals, as in Go.
const ORIGIN_RE = new RegExp(
    '^https://' +
    '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*' +
    '(?::([1-9][0-9]{0,4}))?$');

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

const FP_PREFIX = 'a=fingerprint:';
const FP_HASH = 'sha-256';
const FP_HEX_LEN = 32 * 3 - 1;

// Not toLowerCase, which folds Unicode (U+212A KELVIN SIGN becomes 'k'); Go folds A-Z only.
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

// Go drops bytes where this drops code units; in both only ASCII survives, so the two agree.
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

export function x5tS256(fp) {
    if (!(fp instanceof Uint8Array) || fp.length !== 32) fail('fingerprint must be 32 bytes');
    return encodeBase64Url(fp);
}

function u32be(n) {
    if (!Number.isInteger(n) || n < 1 || n > 0xffffffff) fail('key_version: an integer from 1 to 2^32-1');
    return Uint8Array.of(n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);
}

// A roster sequence: 0 is one.
function seqU32(n) {
    if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) fail('roster_seq: an integer from 0 to 2^32-1');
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
 *          str16(machine_id) ‖ u32be(key_version) ‖ F32(permit_hash) ‖ fp(fp_H) ‖
 *          u32be(roster_seq) ‖ F32(roster_head)
 * The roster head is the one the machine held as it sent the offer: the chain the offer carries
 * must end there.
 */
export function encodeHostProof({ cpOrigin, cid, machineId, keyVersion, permitHash, hostFingerprint, rosterSeq, rosterHead }) {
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
        seqU32(rosterSeq),
        f32(rosterHead, 'roster_head'),
    ]);
}

// SHA-256 of the compact JWS exactly as received.
export async function permitHash(permit) {
    if (typeof permit !== 'string') fail('permit must be a string');
    return new Uint8Array(await crypto.subtle.digest('SHA-256', asciiBytes(permit)));
}

const COMPACT_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

// The tests check this copy against the vectors' ed25519.small_order_y_hex.
export const SMALL_ORDER_Y_HEX = Object.freeze([
    '0000000000000000000000000000000000000000000000000000000000000000',
    '0100000000000000000000000000000000000000000000000000000000000000',
    '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05',
    'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a',
    'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
]);
const SMALL_ORDER_Y = SMALL_ORDER_Y_HEX.map(hexToBytes);

const FIELD_P = hexToBytes('edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f');
const GROUP_L = hexToBytes('edd3f55c1a631258d69cf7a2def9de1400000000000000000000000000000010');

function hexToBytes(h) {
    const out = new Uint8Array(h.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(h.substr(2 * i, 2), 16);
    return out;
}

function lessThanLE(a, b) {
    for (let i = 31; i >= 0; i--) {
        if (a[i] !== b[i]) return a[i] < b[i];
    }
    return false;
}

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
const CURVE_D = modP(-121665n * powP(121666n, P_BIG - 2n));

function yOnCurve(y) {
    let n = 0n;
    for (let i = 31; i >= 0; i--) n = (n << 8n) | BigInt(y[i]);
    const yy = (n * n) % P_BIG;
    const x2 = modP((yy - 1n) * powP(CURVE_D * yy + 1n, P_BIG - 2n));
    return x2 === 0n || powP(x2, (P_BIG - 1n) / 2n) === 1n;
}

// The same decision as Go's strictPoint. Both points with x = 0 are of small order, so the sign bit
// needs no separate check.
export function isStrictPoint(b) {
    if (!(b instanceof Uint8Array) || b.length !== 32) return false;
    const y = Uint8Array.from(b);
    y[31] &= 0x7f;
    if (!lessThanLE(y, FIELD_P)) return false;
    if (SMALL_ORDER_Y.some((s) => bytesEqual(s, y))) return false;
    return yOnCurve(y);
}

export async function verifyEd25519(pub, msg, sig) {
    if (!(sig instanceof Uint8Array) || sig.length !== 64 || !(msg instanceof Uint8Array)) return false;
    if (!isStrictPoint(pub) || !isStrictPoint(sig.subarray(0, 32))) return false;
    if (!lessThanLE(sig.subarray(32), GROUP_L)) return false;
    try {
        const key = await crypto.subtle.importKey('raw', pub, { name: 'Ed25519' }, false, ['verify']);
        return await crypto.subtle.verify({ name: 'Ed25519' }, key, sig, msg);
    } catch (e) {
        // Only a key WebCrypto cannot decode is a failed check; anything else (Ed25519 unsupported)
        // is not swallowed.
        if (e instanceof DOMException && e.name === 'DataError') return false;
        throw e;
    }
}

// Only once this resolves may the frame call setRemoteDescription.
// rosterSeq and rosterHead are the offer's rs and rh; an offer without them is refused.
export async function verifyOffer({ cpOrigin, cid, machineId, keyVersion, permit, hostKey, proof, offerSdp, rosterSeq, rosterHead }) {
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
            rosterSeq,
            rosterHead: decodeBase64UrlN(rosterHead, 32),
        });
    } catch (e) {
        if (e instanceof ProtocolError) refuse();
        throw e;
    }
    if (!(await verifyEd25519(pub, msg, sig))) refuse();
    return fpH;
}

const B32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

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
