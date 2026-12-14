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

// Must stay in step with Go's protocol.OriginCore: shared vectors in
// protocol/vectors/origin-v1.json.

import { encodeDomain, encodeStr16, validateOrigin, ProtocolError } from './lem-protocol.js';

export const DOMAIN_ORIGIN = 'lem-origin-v1';
export const CORE_LENGTH = 20;

const RESOURCE_RE = /^(trm|app)_[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const B32 = 'abcdefghijklmnopqrstuvwxyz234567';

export function prefixFor(resourceId) {
    const m = typeof resourceId === 'string' ? RESOURCE_RE.exec(resourceId) : null;
    if (m === null) throw new ProtocolError('resource_id: not a trm_ or app_ ID');
    return m[1] === 'trm' ? 'r' : 'a';
}

function base32lower(bytes, n) {
    let out = '', acc = 0, bits = 0;
    for (const b of bytes) {
        acc = (acc << 8) | b;
        bits += 8;
        while (bits >= 5 && out.length < n) {
            bits -= 5;
            out += B32[(acc >>> bits) & 31];
        }
        acc &= (1 << bits) - 1;
    }
    return out;
}

export async function originCore({ cpOrigin, userId, machineId, resourceId }) {
    validateOrigin(cpOrigin);
    prefixFor(resourceId);
    const parts = [encodeDomain(DOMAIN_ORIGIN), encodeStr16(cpOrigin), encodeStr16(userId),
        encodeStr16(machineId), encodeStr16(resourceId)];
    const msg = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let o = 0;
    for (const p of parts) { msg.set(p, o); o += p.length; }
    const h = new Uint8Array(await crypto.subtle.digest('SHA-256', msg));
    return base32lower(h, CORE_LENGTH);
}

export async function originHost(ids, suffix) {
    return `${prefixFor(ids.resourceId)}${await originCore(ids)}.${suffix}`;
}

const LABEL_KINDS = new Set(['a', 'r', 't']);
const CORE_RE = new RegExp(`^[a-z2-7]{${CORE_LENGTH}}$`);

export function labelOrigin(kind, core, suffix, port) {
    if (!LABEL_KINDS.has(kind)) throw new ProtocolError('label kind: not a, r or t');
    if (typeof core !== 'string' || !CORE_RE.test(core)) throw new ProtocolError('label core: not 20 base32 characters');
    return `https://${kind}${core}.${suffix}${port ? `:${port}` : ''}`;
}

export async function resourceOrigin(ids, suffix, port) {
    return labelOrigin(prefixFor(ids.resourceId), await originCore(ids), suffix, port);
}

const escapeRE = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function isOriginHost(host, suffix) {
    if (typeof host !== 'string' || typeof suffix !== 'string' || suffix === '') return false;
    const name = host.toLowerCase().replace(/:[0-9]+$/, '');
    return new RegExp(`^[ar][a-z2-7]{${CORE_LENGTH}}\\.${escapeRE(suffix.toLowerCase())}$`).test(name);
}

// Computed from this frame's own host, never from a message. A t host serves only the tab shell,
// so it is never a frame origin and the label grammar stays [ar].
export function tabOrigin(loc, suffix, port) {
    const host = typeof loc?.hostname === 'string' ? loc.hostname.toLowerCase() : '';
    if (!isOriginHost(host, suffix) || loc.protocol !== 'https:' || loc.port !== port) return null;
    return labelOrigin('t', host.slice(1, 1 + CORE_LENGTH), suffix.toLowerCase(), port);
}

export function frameParents(loc, { cpOrigin, suffix, port, ownTab }) {
    const tab = ownTab === 'on' ? tabOrigin(loc, suffix, port) : null;
    return tab === null ? [cpOrigin] : [cpOrigin, tab];
}
