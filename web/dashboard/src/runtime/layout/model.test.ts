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

// The workspaces model (ADR-0015 §4.1-§4.3): the tree and the flat cells of
// version 2, both ways; the dashboard's own copy of the control plane's
// check, rule for rule against the shared vectors; the derived IDs.

import { describe, expect, it } from 'vitest';
import { L, col, layoutOf, randomLayout, randomState, rng, row, schemaTakes, vectors } from '@/test-layout';
import { checkRule, decode, derivedId, encode, freshId, sameLayout } from './model';
import { base64url, sha256 } from './sha256';

describe('sha256', () => {
  it('is FIPS 180-4 SHA-256, as WebCrypto computes it', async () => {
    const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
    expect(hex(sha256(new TextEncoder().encode('abc')))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(hex(sha256(new Uint8Array()))).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    const r = rng(1);
    for (const n of [1, 55, 56, 63, 64, 65, 119, 120, 1000]) {
      const data = Uint8Array.from({ length: n }, () => r.int(256));
      const web = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
      expect(hex(sha256(data))).toBe(hex(web));
    }
  });

  it('w(x) is the first 22 characters of base64url(SHA-256("lem-workspace/1" LF x)) (§4.5)', async () => {
    const x = 'tab_aaaaaaaa';
    const web = new Uint8Array(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`lem-workspace/1\n${x}`)),
    );
    expect(derivedId(x)).toBe(base64url(web).slice(0, 22));
    expect(derivedId(x)).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(derivedId('')).not.toBe(derivedId(x));
    const taken = new Set([derivedId(x)]);
    expect(freshId(x, taken)).not.toBe(derivedId(x));
    expect(freshId(x, new Set())).toBe(derivedId(x));
  });
});

describe('encode and decode (§4.2)', () => {
  it('a tree is cells by workspace, then pre-order, parents within the workspace', () => {
    const l = layoutOf(row(L(1, 4000), col(L(2), L(3)), L(null, 1000)), L(4));
    const st = encode(l);
    expect(st.cells).toEqual([
      { workspace: 0, weight: 10000, split: 'row' },
      { workspace: 0, parent: 0, weight: 4000, pane: 'pane_0001' },
      { workspace: 0, parent: 0, weight: 10000, split: 'column' },
      { workspace: 0, parent: 2, weight: 10000, pane: 'pane_0002' },
      { workspace: 0, parent: 2, weight: 10000, pane: 'pane_0003' },
      { workspace: 0, parent: 0, weight: 1000 },
      { workspace: 1, weight: 10000, pane: 'pane_0004' },
    ]);
    expect(decode(st)).toEqual(l);
  });

  it('round trip: decode(encode(x)) is x for generated layouts; encode(decode(s)) is s for every accepted vector', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const l = randomLayout(rng(seed));
      expect(decode(encode(l)), `seed ${seed}`).toEqual(l);
      expect(sameLayout(decode(encode(l)), l)).toBe(true);
      expect(schemaTakes(encode(l)), `seed ${seed}`).toBe(true);
    }
    for (const v of vectors().filter((x) => x.rule === 0))
      expect(encode(decode(v.state)), v.id).toEqual(v.state);
  });

  it('[secure] decode is total: any state the schema takes decodes, whatever rule it breaks', () => {
    for (const v of vectors()) expect(() => decode(v.state), v.id).not.toThrow();
    let n = 0;
    for (let seed = 1; seed <= 500; seed++) {
      const st = randomState(rng(seed));
      if (!schemaTakes(st)) continue;
      n++;
      expect(() => decode(st), `seed ${seed}`).not.toThrow();
    }
    expect(n).toBeGreaterThan(400);
  });
});

describe('checkRule: the control plane’s check, rule for rule (§4.3)', () => {
  it('matches every shared vector’s rule number', () => {
    const all = vectors();
    expect(all.length).toBeGreaterThan(40);
    for (const v of all) expect(checkRule(v.state), `${v.id}: ${v.note ?? ''}`).toBe(v.rule);
    // Every rule has a vector.
    expect(new Set(all.map((v) => v.rule))).toEqual(new Set([0, 1, 2, 3, 4, 5, 6, 7]));
  });
});
