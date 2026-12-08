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

// node --test internal/control/web/test/lem-label.test.mjs  (ADR-0003 O-01)

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isOriginHost, originCore, originHost, prefixFor, resourceOrigin } from '../lem-label.js';
import { ProtocolError } from '../lem-protocol.js';

const ROOT = new URL('../../../../', import.meta.url);
const FILE = new URL('protocol/vectors/origin-v1.json', ROOT);
const vectors = JSON.parse(readFileSync(FILE, 'utf8'));
const ids = (v) => ({ cpOrigin: v.cp_origin, userId: v.user_id, machineId: v.machine_id, resourceId: v.resource_id });

test('the committed vector file is the generator output', () => {
    const gen = fileURLToPath(new URL('gen-origin-vectors.mjs', import.meta.url));
    const out = execFileSync(process.execPath, [gen], { encoding: 'utf8' });
    assert.equal(out, readFileSync(FILE, 'utf8'));
});

test('every label vector matches', async () => {
    assert.ok(vectors.labels.length >= 10);
    for (const v of vectors.labels) {
        assert.equal(await originCore(ids(v)), v.core, v.id);
        assert.equal(await originHost(ids(v), vectors.origin_suffix), v.host, v.id);
    }
});

// The engine computes the same strings for the Origin rule
// (internal/engine/resources TestAppOriginVectors).
test('every full-origin vector matches resourceOrigin', async () => {
    assert.ok(vectors.origins.length >= 4);
    for (const o of vectors.origins) {
        const v = vectors.labels.find((l) => l.id === o.label);
        assert.equal(await resourceOrigin(ids(v), vectors.origin_suffix, o.origin_port), o.origin, `${o.label}:${o.origin_port}`);
    }
});

test('pairs that differ in one input give distinct labels', () => {
    for (const group of vectors.distinct) {
        const hosts = group.map((id) => vectors.labels.find((l) => l.id === id).host);
        assert.equal(new Set(hosts).size, hosts.length);
    }
});

// O-01's mutation: drop any input and a pair collides. Proven here on the
// vectors rather than by editing the module.
test('dropping any input makes some vector pair collide', async () => {
    const { createHash } = await import('node:crypto');
    for (const drop of ['cp_origin', 'user_id', 'machine_id', 'resource_id']) {
        const seen = new Map();
        let collided = false;
        for (const v of vectors.labels) {
            const h = createHash('sha256').update(Buffer.from(v.message_hex, 'hex')).digest('hex');
            assert.equal(h, v.sha256_hex, v.id);
            const key = ['cp_origin', 'user_id', 'machine_id', 'resource_id'].filter((k) => k !== drop).map((k) => v[k]).join('\n');
            if (seen.has(key) && seen.get(key) !== v.id) collided = true;
            seen.set(key, v.id);
        }
        assert.ok(collided, `no pair differs only in ${drop}`);
    }
});

test('every reject is refused', async () => {
    for (const v of vectors.rejects) {
        await assert.rejects(originCore(ids(v)), ProtocolError, v.id);
    }
});

test('host regex', () => {
    for (const h of vectors.hosts) {
        assert.equal(isOriginHost(h.host, vectors.origin_suffix), h.ok, h.host);
    }
    assert.equal(isOriginHost('asm3vct53mexzblbhcgon.u.lem.test', ''), false);
});

test('t hosts are not frame origins (ADR-0014 §12)', () => {
    assert.ok(vectors.tab_hosts.length >= 5);
    for (const h of vectors.tab_hosts) {
        assert.equal(isOriginHost(h.host, vectors.origin_suffix), h.frame, h.host);
    }
});

test('prefix follows the resource kind', () => {
    assert.equal(prefixFor('trm_01JDX5Q0Z8K3M4N5P6R7S8T9VW'), 'r');
    assert.equal(prefixFor('app_01JDX5Q0Z8K3M4N5P6R7S8T9VW'), 'a');
    assert.throws(() => prefixFor('op_01JDX5Q0Z8K3M4N5P6R7S8T9VW'), ProtocolError);
});
