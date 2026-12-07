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

// Generates protocol/vectors/origin-v1.json, the ADR-0003 §3 label vectors.
//
// Built independently of lem-label.js and of Go's protocol.OriginCore: the
// message bytes are concatenated by hand with node:crypto and Buffer, and
// base32 is done here. lem-label.test.mjs fails if the committed file
// differs from this output, and both implementations are checked against
// the file (lem-label.test.mjs, internal/protocol/origin_test.go).
//
//   node internal/control/web/test/gen-origin-vectors.mjs > protocol/vectors/origin-v1.json

import { createHash } from 'node:crypto';

const DOMAIN = 'lem-origin-v1';
const SUFFIX = 'u.lem.test';

const d = (s) => Buffer.concat([Buffer.from(s, 'ascii'), Buffer.from([0])]);
const str16 = (s) => {
    const b = Buffer.from(s, 'ascii');
    const len = Buffer.alloc(2);
    len.writeUInt16BE(b.length);
    return Buffer.concat([len, b]);
};
const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
function base32lower(buf) {
    let bits = 0, acc = 0, out = '';
    for (const byte of buf) {
        acc = (acc << 8) | byte;
        bits += 8;
        while (bits >= 5) {
            bits -= 5;
            out += B32[(acc >>> bits) & 31];
        }
        acc &= (1 << bits) - 1;
    }
    if (bits > 0) out += B32[(acc << (5 - bits)) & 31];
    return out;
}

const BASE = {
    cp_origin: 'https://app.lem.test',
    user_id: 'u_01JDX5Q0Z8K3M4N5P6R7S8T9AB',
    machine_id: 'm_01JDX5Q0Z8K3M4N5P6R7S8T9MC',
    resource_id: 'app_01JDX5Q0Z8K3M4N5P6R7S8T9A1',
};

function label(id, over, note) {
    const v = { ...BASE, ...over };
    const msg = Buffer.concat([d(DOMAIN), str16(v.cp_origin), str16(v.user_id), str16(v.machine_id), str16(v.resource_id)]);
    const sha = createHash('sha256').update(msg).digest();
    const core = base32lower(sha).slice(0, 20);
    const prefix = v.resource_id.startsWith('trm_') ? 'r' : 'a';
    const out = { id, ...v, message_hex: msg.toString('hex'), sha256_hex: sha.toString('hex'), core, host: `${prefix}${core}.${SUFFIX}` };
    if (note) out.note = note;
    return out;
}

const labels = [
    label('base-app', {}, 'the reference app'),
    label('other-cp', { cp_origin: 'https://app.lem.gg' }, 'differs from base-app in cp_origin only'),
    label('cp-with-port', { cp_origin: 'https://app.lem.test:8443' }, 'an explicit non-default port is part of the origin'),
    label('other-user', { user_id: 'u_01JDX5Q0Z8K3M4N5P6R7S8T9AC' }, 'differs from base-app in user_id only'),
    label('other-machine', { machine_id: 'm_01JDX5Q0Z8K3M4N5P6R7S8T9MD' }, 'differs from base-app in machine_id only: a copied resource ID on another machine'),
    label('other-app', { resource_id: 'app_01JDX5Q0Z8K3M4N5P6R7S8T9A2' }, 'differs from base-app in resource_id only: a second app on the same machine'),
    label('terminal', { resource_id: 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9VW' }, 'a terminal takes the r prefix'),
    label('terminal-same-ulid', { resource_id: 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9A1' }, 'same ULID as base-app, other kind: the prefix and the core both differ'),
    // Field boundaries: moving a byte from one input to the next must change
    // the label, which str16's length prefix guarantees.
    label('shift-a', { user_id: 'u_1', machine_id: '23' }, 'with shift-b: the same concatenated text split differently'),
    label('shift-b', { user_id: 'u_12', machine_id: '3' }, 'with shift-a'),
    label('max-str16', { user_id: 'u'.repeat(255) }, 'a 255-byte input is accepted'),
];

const distinct = [labels.map((l) => l.id)];

const rejects = [
    { id: 'user-empty', ...BASE, user_id: '', why: 'str16: empty' },
    { id: 'user-256', ...BASE, user_id: 'u'.repeat(256), why: 'str16: 256 bytes' },
    { id: 'user-space', ...BASE, user_id: 'u 1', why: 'str16: a space' },
    { id: 'user-non-ascii', ...BASE, user_id: 'u_é', why: 'str16: non-ASCII' },
    { id: 'machine-tab', ...BASE, machine_id: 'm\t1', why: 'str16: a control character' },
    { id: 'cp-http', ...BASE, cp_origin: 'http://app.lem.test', why: 'cp_origin: not https' },
    { id: 'cp-trailing-slash', ...BASE, cp_origin: 'https://app.lem.test/', why: 'cp_origin: a trailing slash' },
    { id: 'cp-upper', ...BASE, cp_origin: 'https://APP.lem.test', why: 'cp_origin: not lower case' },
    { id: 'cp-443', ...BASE, cp_origin: 'https://app.lem.test:443', why: 'cp_origin: the default port spelled out' },
    { id: 'resource-machine', ...BASE, resource_id: 'm_01JDX5Q0Z8K3M4N5P6R7S8T9MC', why: 'resource_id: not trm_ or app_' },
    { id: 'resource-lower-ulid', ...BASE, resource_id: 'app_01jdx5q0z8k3m4n5p6r7s8t9a1', why: 'resource_id: lower-case ULID' },
    { id: 'resource-ulid-8', ...BASE, resource_id: 'app_81JDX5Q0Z8K3M4N5P6R7S8T9A1', why: 'resource_id: first ULID character above 7' },
    { id: 'resource-ulid-I', ...BASE, resource_id: 'app_01JDX5Q0Z8K3M4N5P6R7S8T9AI', why: 'resource_id: I is not Crockford base32' },
    { id: 'resource-short', ...BASE, resource_id: 'app_01JDX5Q0Z8K3M4N5P6R7S8T9A', why: 'resource_id: 25 ULID characters' },
];

const core = labels[0].core;
const hosts = [
    { host: `a${core}.${SUFFIX}`, ok: true },
    { host: `r${core}.${SUFFIX}`, ok: true },
    { host: `A${core.toUpperCase()}.U.LEM.TEST`, ok: true, note: 'lowercased before matching' },
    { host: `a${core}.${SUFFIX}:8443`, ok: true, note: 'the port is stripped' },
    { host: `a${core}.${SUFFIX}:`, ok: false, note: 'an empty port is not a port' },
    { host: `x${core}.${SUFFIX}`, ok: false, note: 'unknown prefix' },
    { host: `a${core.slice(0, 19)}.${SUFFIX}`, ok: false, note: '19 characters' },
    { host: `a${core}a.${SUFFIX}`, ok: false, note: '21 characters' },
    { host: `a${core.slice(0, 19)}1.${SUFFIX}`, ok: false, note: '1 is not in the alphabet' },
    { host: `a${core.slice(0, 19)}8.${SUFFIX}`, ok: false, note: '8 is not in the alphabet' },
    { host: `r${core}.${SUFFIX}.evil.test`, ok: false, note: 'the suffix must end the host (O-20)' },
    { host: `x.r${core}.${SUFFIX}`, ok: false, note: 'labels are single-level' },
    { host: `r${core}.${SUFFIX}.`, ok: false, note: 'a trailing dot' },
    { host: `r${core}xu.lem.test`, ok: false, note: 'the suffix dot is literal' },
    { host: `r${core}.uxlem.test`, ok: false, note: 'dots inside the suffix are literal' },
    { host: 'app.lem.test', ok: false, note: 'the dashboard host' },
    { host: `r${core}.lem.test`, ok: false, note: 'the parent of the suffix' },
];

// ADR-0014 §12: t hosts (a resource's own tab) are the control plane's
// only. Its Host regex takes them (cp); lem-label.js's does not (frame), since
// no frame runs on a t host.
const tabHosts = [
    { host: `t${core}.${SUFFIX}`, cp: true, frame: false, note: "a resource's own tab" },
    { host: `T${core.toUpperCase()}.U.LEM.TEST:8443`, cp: true, frame: false, note: 'lowercased, port stripped' },
    { host: `t${core}.${SUFFIX}:`, cp: false, frame: false, note: 'an empty port is not a port' },
    { host: `t${core.slice(0, 19)}.${SUFFIX}`, cp: false, frame: false, note: '19 characters' },
    { host: `t${core}.${SUFFIX}.evil.test`, cp: false, frame: false, note: 'the suffix must end the host' },
    { host: `x.t${core}.${SUFFIX}`, cp: false, frame: false, note: 'labels are single-level' },
    { host: `s${core}.${SUFFIX}`, cp: false, frame: false, note: 'only a, r and t' },
];

// Full origins, as the browser's location.origin has them in a resource's
// frames and as the engine computes an app's own origin for the Origin rule
// (ADR-0003 §6.2): https, the host, and origin_port when one is configured.
// The control plane refuses 443 and then sends no port in hello_ack.
const origins = [];
for (const id of ['base-app', 'other-app', 'terminal']) {
    const l = labels.find((x) => x.id === id);
    for (const port of [0, 8443]) {
        origins.push({ label: id, origin_port: port, origin: `https://${l.host}${port ? `:${port}` : ''}` });
    }
}

const out = {
    $comment: 'ADR-0003 §3 origin labels. Generated by internal/control/web/test/gen-origin-vectors.mjs; checked by lem-label.test.mjs (JavaScript) and internal/protocol/origin_test.go (Go). A label is accepted only with every input valid; rejects must be refused. hosts are Host header values checked against origin_suffix with the Host regex.',
    derivation: 'core = base32lower(SHA-256(D("lem-origin-v1") ‖ str16(cp_origin) ‖ str16(user_id) ‖ str16(machine_id) ‖ str16(resource_id)))[0:20]; host = ("r" for trm_, "a" for app_) ‖ core ‖ "." ‖ origin_suffix',
    domain: DOMAIN,
    origin_suffix: SUFFIX,
    host_regex: '^[ar][a-z2-7]{20}\\.<origin_suffix escaped>$ (lowercased, port stripped)',
    cp_host_regex: "^[art][a-z2-7]{20}\\.<origin_suffix escaped>$ (lowercased, port stripped): the control plane's, with t hosts (ADR-0014 §12); tab_hosts are checked against both",
    labels,
    distinct,
    rejects,
    hosts,
    tab_hosts: tabHosts,
    origins,
};

process.stdout.write(JSON.stringify(out, null, 2) + '\n');
