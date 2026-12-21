// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as lp from '../lem-protocol.js';
import { IDENTITY_SECTIONS, computeOutputs, expectedOutputs, loadVectors } from './vectors.mjs';

const vectors = loadVectors();

test('every identity vector section is known to this suite', () => {
    assert.deepEqual(Object.keys(vectors.identity).sort(), [...IDENTITY_SECTIONS].sort());
});

test('lem-protocol.js matches every browser-role vector', async () => {
    const want = expectedOutputs(vectors);
    const got = await computeOutputs(vectors);
    assert.deepEqual(Object.keys(got).sort(), Object.keys(want).sort(), 'the same cases are computed and expected');
    for (const k of Object.keys(want)) {
        assert.deepEqual(got[k], want[k], k);
    }
    assert.ok(Object.keys(want).length > 300, `only ${Object.keys(want).length} cases`);
});

test('the small-order blocklist is the vectors\' list', () => {
    assert.deepEqual([...lp.SMALL_ORDER_Y_HEX].sort(), [...vectors.identity.ed25519.small_order_y_hex].sort());
});

test('M_host signatures from the vectors verify', async () => {
    const pub = Uint8Array.from(Buffer.from(vectors.identity.keys.device.pub_hex, 'hex'));
    let n = 0;
    for (const c of vectors.identity.messages) {
        if (c.layout !== 'M_host' || !c.ok) continue;
        const ok = await lp.verifyEd25519(pub, Uint8Array.from(Buffer.from(c.hex, 'hex')), Uint8Array.from(Buffer.from(c.signature_hex, 'hex')));
        assert.equal(ok, true, c.id);
        n++;
    }
    assert.ok(n >= 2);
});

test('base64url encode/decode round-trips every length', () => {
    for (let n = 0; n < 70; n++) {
        const b = Uint8Array.from({ length: n }, (_, i) => (i * 37 + n) & 0xff);
        const s = lp.encodeBase64Url(b);
        assert.equal(s, Buffer.from(b).toString('base64url'));
        assert.deepEqual(lp.decodeBase64Url(s), b);
    }
});

test('the fingerprint parser folds ASCII case only', () => {
    const fp = Array.from({ length: 32 }, () => 'AB').join(':');
    assert.throws(() => lp.parseSdpFingerprint(`a=fingerprint:\u017fha-256 ${fp}`), lp.ProtocolError);
    // U+212A KELVIN SIGN lower-cases to "k" under Unicode folding: not a fingerprint line, as in Go.
    assert.equal(lp.parseSdpFingerprint(`a=fingerprint:sha-256 ${fp}\na=fingerprin\u212a:x`).length, 32);
    // "A=FINGERPRINT:" in ASCII upper case is a fingerprint line.
    assert.throws(() => lp.parseSdpFingerprint(`a=fingerprint:sha-256 ${fp}\nA=FINGERPRINT:x`), lp.ProtocolError);
    assert.equal(lp.parseSdpFingerprint(`a=fingerprint:sha-256 ${fp}`).length, 32);
});

test('verifyEd25519 never throws on malformed input', async () => {
    assert.equal(await lp.verifyEd25519(new Uint8Array(32), new Uint8Array(0), new Uint8Array(64)), false);
    assert.equal(await lp.verifyEd25519('x', new Uint8Array(0), new Uint8Array(64)), false);
    assert.equal(await lp.verifyEd25519(new Uint8Array(32), 'm', new Uint8Array(64)), false);
});

test('verifyOffer rejects with the uniform message', async () => {
    await assert.rejects(lp.verifyOffer({}), { name: 'ProtocolError', message: 'host identity check failed' });
});

test('an offer whose rs or rh is missing or malformed is refused with the uniform message', async () => {
    const ok = vectors.identity.offer.find((c) => c.id === 'offer-ok');
    const check = {
        cpOrigin: ok.cp_origin, cid: ok.cid, machineId: ok.machine_id, keyVersion: ok.key_version,
        permit: ok.permit, hostKey: ok.host_key, proof: ok.proof, offerSdp: ok.offer_sdp,
        rosterSeq: ok.roster_seq, rosterHead: ok.roster_head,
    };
    await lp.verifyOffer(check);
    for (const [what, change] of [
        ['no rh', { rosterHead: undefined }],
        ['rh null', { rosterHead: null }],
        ['rh a number', { rosterHead: 7 }],
        ['rh an object', { rosterHead: { length: 43 } }],
        ['rh not base64url', { rosterHead: '!'.repeat(43) }],
        ['rh 31 bytes', { rosterHead: ok.roster_head.slice(0, 42) }],
        ['no rs', { rosterSeq: undefined }],
        ['rs a string', { rosterSeq: '3' }],
        ['rs negative', { rosterSeq: -1 }],
        ['rs 2^32', { rosterSeq: 2 ** 32 }],
    ]) {
        await assert.rejects(lp.verifyOffer({ ...check, ...change }), { name: 'ProtocolError', message: 'host identity check failed' }, what);
    }
});
