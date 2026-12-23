// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const { cases } = JSON.parse(readFileSync(new URL('../../../../protocol/vectors/wire/open-ask.json', import.meta.url), 'utf8'));

test('the addresses to open name the hosts their vectors say', () => {
    assert.ok(cases.length > 50);
    for (const c of cases) {
        const u = URL.canParse(c.url) ? new URL(c.url) : null;
        assert.equal(u?.hostname ?? '', c.host, c.id);
        if (!c.ok) continue;
        // What was given is what is opened.
        const given = c.url.split('://')[1].split(/[/?#]/)[0].toLowerCase();
        assert.equal(given.replace(/:\d+$/, ''), u.hostname, c.id);
    }
});
