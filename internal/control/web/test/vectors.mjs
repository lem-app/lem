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

// Runs lem-protocol.js over the shared vector files and returns what it
// computed, keyed "section/id" exactly as internal/protocol's
// computeIdentity does. Used by lem-protocol.test.mjs (against the files'
// expectations) and by agree.mjs (against Go's own results).

import { readFileSync } from 'node:fs';
import * as lp from '../lem-protocol.js';

const ROOT = new URL('../../../../protocol/', import.meta.url);

export function loadVectors() {
    return {
        identity: JSON.parse(readFileSync(new URL('identity-v1-vectors.json', ROOT), 'utf8')),
        permits: JSON.parse(readFileSync(new URL('permit-v1-vectors.json', ROOT), 'utf8')),
    };
}

const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

function unhex(h) {
    if (typeof h !== 'string' || h.length % 2 !== 0 || !/^[0-9a-f]*$/.test(h)) throw new Error(`bad hex ${h}`);
    const out = new Uint8Array(h.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(h.substr(2 * i, 2), 16);
    return out;
}

// A field that the vector gives as hex but that is the wrong length is
// passed through as bytes: rejecting it is the module's job.
const bytesField = (h) => unhex(h);

async function attempt(fn) {
    try {
        return { ok: true, value: await fn() };
    } catch (e) {
        if (e instanceof lp.ProtocolError) return { ok: false, value: '' };
        throw e;
    }
}

async function check(pred) {
    return (await pred()) ? { ok: true, value: '' } : { ok: false, value: '' };
}

/**
 * The sections of identity-v1-vectors.json and what this module does with
 * each. Messages are filtered by role; everything else is browser-facing.
 */
export const IDENTITY_SECTIONS = [
    '$comment', 'version', 'roles', 'keys', 'normalization',
    'domain', 'str16', 'base64url', 'origin', 'messages', 'ed25519',
    'sdp_fingerprint', 'human_fingerprint', 'permit_hash', 'x5t_s256', 'offer',
    // Engine and CP only (key admission, operation request hash): Go.
    'enrollment_key', 'request_hash',
];

export async function computeOutputs({ identity: f, permits: p }) {
    const out = {};
    const put = (sec, id, r) => { out[`${sec}/${id}`] = r; };

    for (const c of f.domain) put('domain', c.id, await attempt(() => hex(lp.encodeDomain(c.tag))));
    for (const c of f.str16) put('str16', c.id, await attempt(() => hex(lp.encodeStr16(c.input))));
    for (const c of f.base64url) {
        // The decoder alone decides. The encoder is checked on accepted
        // inputs only, as a hard failure, so it cannot mask a lax decoder.
        put('base64url', c.id, await attempt(() => {
            const b = lp.decodeBase64Url(c.input);
            if (lp.encodeBase64Url(b) !== c.input) throw new Error(`encoder does not reproduce ${c.id}`);
            return hex(b);
        }));
    }
    for (const c of f.origin) put('origin', c.id, await attempt(() => { lp.validateOrigin(c.input); return ''; }));
    for (const c of f.messages) {
        if (!c.roles.includes('browser')) continue;
        if (c.layout !== 'M_host') throw new Error(`browser role on ${c.layout}`);
        const x = c.fields;
        put('messages', c.id, await attempt(() => hex(lp.encodeHostProof({
            cpOrigin: x.cp_origin,
            cid: x.cid,
            machineId: x.machine_id,
            keyVersion: x.key_version,
            permitHash: bytesField(x.permit_hash),
            hostFingerprint: bytesField(x.host_fingerprint),
        }))));
    }
    for (const c of f.ed25519.public_key) put('public_key', c.id, await check(() => lp.isStrictPoint(unhex(c.pub_hex))));
    for (const c of f.ed25519.verify) {
        put('verify', c.id, await check(() => lp.verifyEd25519(unhex(c.pub_hex), unhex(c.msg_hex), unhex(c.sig_hex))));
    }
    for (const c of f.sdp_fingerprint) put('sdp', c.id, await attempt(() => hex(lp.parseSdpFingerprint(c.sdp))));
    for (const c of f.human_fingerprint) put('human', c.id, await attempt(() => lp.humanFingerprint(unhex(c.pub_hex))));
    for (const c of f.permit_hash) put('permit_hash', c.id, await attempt(async () => hex(await lp.permitHash(c.permit))));
    for (const c of f.x5t_s256) put('x5t', c.id, await attempt(() => lp.x5tS256(unhex(c.fingerprint_hex))));
    for (const c of f.offer) {
        put('offer', c.id, await attempt(async () => hex(await lp.verifyOffer({
            cpOrigin: c.cp_origin,
            cid: c.cid,
            machineId: c.machine_id,
            keyVersion: c.key_version,
            permit: c.permit,
            hostKey: c.host_key,
            proof: c.proof,
            offerSdp: c.offer_sdp,
        }))));
    }

    // The browser hashes every permit it is handed.
    const permitCases = [...p.connection, ...p.operation, ...p.operation_request,
        ...p.replay.flatMap((r) => r.steps.map((s) => ({ ...s, id: `${r.id}/${s.id}` })))];
    for (const c of permitCases) put('permit', c.id, await attempt(async () => hex(await lp.permitHash(c.token))));
    return out;
}

/** The files' own expectations, in the same shape. */
export function expectedOutputs({ identity: f, permits: p }) {
    const out = {};
    const put = (sec, id, ok, value) => { out[`${sec}/${id}`] = { ok, value: ok ? (value ?? '') : '' }; };
    for (const c of f.domain) put('domain', c.id, true, c.hex);
    for (const c of f.str16) put('str16', c.id, c.ok, c.hex);
    for (const c of f.base64url) put('base64url', c.id, c.ok, c.hex);
    for (const c of f.origin) put('origin', c.id, c.ok, '');
    for (const c of f.messages) if (c.roles.includes('browser')) put('messages', c.id, c.ok, c.hex);
    for (const c of f.ed25519.public_key) put('public_key', c.id, c.ok, '');
    for (const c of f.ed25519.verify) put('verify', c.id, c.ok, '');
    for (const c of f.sdp_fingerprint) put('sdp', c.id, c.ok, c.fingerprint_hex);
    for (const c of f.human_fingerprint) put('human', c.id, true, c.fingerprint);
    for (const c of f.permit_hash) put('permit_hash', c.id, true, c.hash_hex);
    for (const c of f.x5t_s256) put('x5t', c.id, true, c['x5t#S256']);
    for (const c of f.offer) put('offer', c.id, c.ok, c.fingerprint_hex);
    for (const c of [...p.connection, ...p.operation, ...p.operation_request]) put('permit', c.id, true, c.permit_hash_hex);
    for (const r of p.replay) for (const s of r.steps) put('permit', `${r.id}/${s.id}`, true, s.permit_hash_hex);
    return out;
}
