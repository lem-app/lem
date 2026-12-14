// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Runs lem-wire.js over protocol/vectors/wire/ with the canonical schema,
// keyed "channel/id" as internal/protocol/wire's agreement test expects.

import { readFileSync } from 'node:fs';
import { validateText, WireError } from '../lem-wire.js';

const ROOT = new URL('../../../../', import.meta.url);
export const CHANNELS = ['control', 'signaling', 'http', 'frame', 'operation'];

export function loadSchema() {
    return JSON.parse(readFileSync(new URL('internal/protocol/wire/schema.json', ROOT), 'utf8'));
}

export function loadWireVectors() {
    return Object.fromEntries(CHANNELS.map((c) => [c,
        JSON.parse(readFileSync(new URL(`protocol/vectors/wire/${c}.json`, ROOT), 'utf8')).cases]));
}

/** channel/id -> {ok, name} as this module decides. */
export function computeWire(schema, vectors) {
    const out = {};
    for (const [channel, cases] of Object.entries(vectors)) {
        for (const c of cases) {
            let r;
            try {
                // version: the control version an operation document is
                // checked at (the session's), when the case names one.
                r = { ok: true, name: validateText(schema, channel, channel === 'http' ? c.name : null, c.json, c.version) };
            } catch (e) {
                if (!(e instanceof WireError)) throw e;
                r = { ok: false, name: '' };
            }
            out[`${channel}/${c.id}`] = r;
        }
    }
    return out;
}
