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
 * ADR-0003 §3: one browser origin per resource, computed only from IDs.
 *
 *   core = base32lower(SHA-256(D("lem-origin-v1") ‖ str16(cp_origin) ‖
 *          str16(user_id) ‖ str16(machine_id) ‖ str16(resource_id)))[0:20]
 *   app       https://a<core>.<origin_suffix>
 *   terminal  https://r<core>.<origin_suffix>
 *   Host      ^[ar][a-z2-7]{20}\.<origin_suffix>$  (lowercased, port stripped)
 *
 * Used by the dashboard (to build a frame's URL) and by every resource frame
 * (to refuse an init whose IDs do not name its own host). Vectors:
 * protocol/vectors/origin-v1.json, shared with Go (protocol.OriginCore).
 * Labels are not secret (§3); what makes that safe is tested elsewhere.
 */

import { encodeDomain, encodeStr16, validateOrigin, ProtocolError } from './lem-protocol.js';

export const DOMAIN_ORIGIN = 'lem-origin-v1';
export const CORE_LENGTH = 20;

const RESOURCE_RE = /^(trm|app)_[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const B32 = 'abcdefghijklmnopqrstuvwxyz234567';

/** 'r' for a terminal ID, 'a' for an app ID; throws ProtocolError otherwise. */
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

/** The 20-character core. Resolves, or rejects with ProtocolError. */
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

/** The resource's host name (no port): prefix ‖ core ‖ "." ‖ suffix. */
export async function originHost(ids, suffix) {
    return `${prefixFor(ids.resourceId)}${await originCore(ids)}.${suffix}`;
}

const LABEL_KINDS = new Set(['a', 'r', 't']);
const CORE_RE = new RegExp(`^[a-z2-7]{${CORE_LENGTH}}$`);

/**
 * Every label origin is built here: kind ‖ core ‖ "." ‖ suffix, on https,
 * with the configured port if there is one. kind is a (an app), r (a
 * terminal) or t (an app's or terminal's own tab shell, ADR-0014 §3.2);
 * anything else, or a core that is not 20 base32 characters, throws
 * ProtocolError.
 */
export function labelOrigin(kind, core, suffix, port) {
    if (!LABEL_KINDS.has(kind)) throw new ProtocolError('label kind: not a, r or t');
    if (typeof core !== 'string' || !CORE_RE.test(core)) throw new ProtocolError('label core: not 20 base32 characters');
    return `https://${kind}${core}.${suffix}${port ? `:${port}` : ''}`;
}

/** The resource's origin, with the configured port if there is one. */
export async function resourceOrigin(ids, suffix, port) {
    return labelOrigin(prefixFor(ids.resourceId), await originCore(ids), suffix, port);
}

const escapeRE = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Whether a Host header value names a resource origin under suffix: lower
 * cased, port stripped, then the §3 regex exactly. Anything else (the
 * dashboard host, a deeper name, the suffix followed by more) is not a label.
 */
export function isOriginHost(host, suffix) {
    if (typeof host !== 'string' || typeof suffix !== 'string' || suffix === '') return false;
    const name = host.toLowerCase().replace(/:[0-9]+$/, '');
    return new RegExp(`^[ar][a-z2-7]{${CORE_LENGTH}}\\.${escapeRE(suffix.toLowerCase())}$`).test(name);
}

/**
 * ADR-0014 §3.2: the tab shell's origin for the resource frame at loc,
 * https://t<own core>.<suffix>[:port]: its own host with the prefix swapped
 * to t, computed from that host, never from a message. null unless loc is an
 * a or r label host under suffix, on https, at the configured port. A t host
 * serves only Lem's shell, so it is never a frame origin itself: the label
 * grammar here stays [ar].
 */
export function tabOrigin(loc, suffix, port) {
    const host = typeof loc?.hostname === 'string' ? loc.hostname.toLowerCase() : '';
    if (!isOriginHost(host, suffix) || loc.protocol !== 'https:' || loc.port !== port) return null;
    return labelOrigin('t', host.slice(1, 1 + CORE_LENGTH), suffix.toLowerCase(), port);
}

/**
 * The origins a resource frame at loc admits as its parent (ADR-0014 §3.2):
 * the dashboard's, and, only where own tabs are on (config.ownTab "on", the
 * control plane's deployment switch), its own tab shell's. Each is exact.
 */
export function frameParents(loc, { cpOrigin, suffix, port, ownTab }) {
    const tab = ownTab === 'on' ? tabOrigin(loc, suffix, port) : null;
    return tab === null ? [cpOrigin] : [cpOrigin, tab];
}
