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

// normalise over deep and wide trees built from late cells: what decodes
// comes out passing the control plane's checks, and one pass reaches the
// fixed point. A file of its own, beside normalise.test.ts's property, so
// the two run at once.

import { describe, expect, it } from 'vitest';
import { passes, randomState, rng, schemaTakes } from '@/test-layout';
import { decode, leaves, sameLayout, type TreeNode } from './model';
import { normalise, pass } from './normalise';

/** The levels of a tree: a leaf is 1. */
const depth = (n: TreeNode): number => (n.kind === 'leaf' ? 1 : 1 + Math.max(0, ...n.children.map(depth)));

// 1500 states: seconds on a loaded runner, so it has its own limit (the
// default 5 s was passed on CI).
describe('normalise: any state the schema takes (property)', () => {
  it('the same over deep and wide trees built from late cells', () => {
    let n = 0;
    let deep = 0;
    let wide = 0;
    for (let seed = 1; seed <= 1500; seed++) {
      const st = randomState(rng(seed), true);
      if (!schemaTakes(st)) continue;
      n++;
      const d = decode(st);
      if (d.workspaces.some((w) => depth(w.root) >= 4)) deep++;
      if (d.workspaces.some((w) => leaves(w.root).length > 8)) wide++;
      const once = pass(d, null).layout;
      expect(sameLayout(pass(once, null).layout, once), `seed ${seed}: a second pass changed it`).toBe(true);
      const out = normalise(d, null).layout;
      expect(passes(out), `seed ${seed}`).toBe(true);
      expect(normalise(out, null).layout).toBe(out);
    }
    // Every state the schema takes; and the generator does reach what it is
    // for: chains four deep, and past the 8-leaf cap (measured: 1303 and 642).
    expect(n).toBe(1500);
    expect(deep).toBeGreaterThan(1000);
    expect(wide).toBeGreaterThan(400);
  }, 60_000);
});
