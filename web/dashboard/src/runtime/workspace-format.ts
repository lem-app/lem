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

// V1: a stored version 2 is a later version, never adopted, merged into or written over.
// V2: a stored version 2 is untrusted input, decoded and normalised before it is shown or merged;
// a write that fails the dashboard's own check is a bug, never sent.

import type { WorkspaceState } from '@/api/types';
import { SCHEMA } from '@/api/wire';
import { validateText } from '@lem/runtime/lem-wire.js';
import { mergeLayouts } from './layout/merge';
import { migrate } from './layout/migrate';
import { checkRule, decode, distinctPanes, encode, sameLayout, type Layout } from './layout/model';
import { normalise } from './layout/normalise';
import { EMPTY_DOC, lostInMerge, mergeDocs, sameDoc, sanitize, type WorkspaceDoc } from './workspace-doc';

export interface Stored<D> {
  doc: D;
  rewrite: boolean;
  selected?: string | null;
}

export interface DocFormat<D> {
  readonly version: 1 | 2;
  readonly empty: D;
  read(state: WorkspaceState, revision: number): Stored<D> | null;
  same(a: D, b: D): boolean;
  merge(base: D, local: D, remote: D): { doc: D; lost: number };
  wire(d: D): WorkspaceState;
  writable(d: D, userId: string, revision: number): boolean;
}

export const V1: DocFormat<WorkspaceDoc> = {
  version: 1,
  empty: EMPTY_DOC,
  read: (state) => (state.v === 1 ? { doc: sanitize(state), rewrite: false } : null),
  same: sameDoc,
  merge: (base, local, remote) => {
    const doc = mergeDocs(base, local, remote);
    return { doc, lost: lostInMerge(base, local, doc) };
  },
  wire: (d) => d,
  writable: () => true,
};

const EMPTY_LAYOUT: Layout = migrate(EMPTY_DOC).layout;

export const V2: DocFormat<Layout> = {
  version: 2,
  empty: EMPTY_LAYOUT,
  read: (state, revision) => {
    if (state.v === 1) {
      const m = migrate(state);
      // Revision 0 is no stored document: there is nothing to migrate.
      return { doc: m.layout, rewrite: revision > 0, selected: m.selected };
    }
    const decoded = decode(state);
    const doc = normalise(decoded, decoded).layout;
    return { doc, rewrite: !sameLayout(doc, decoded) };
  },
  same: sameLayout,
  merge: (base, local, remote) => {
    const m = mergeLayouts(base, local, remote);
    return { doc: m.layout, lost: m.closed };
  },
  wire: encode,
  writable: (d, userId, revision) => {
    const state = encode(d);
    if (checkRule(state) !== 0 || !distinctPanes(state.panes)) return false;
    try {
      validateText(
        SCHEMA,
        'http',
        'workspace.put.request',
        JSON.stringify({ user_id: userId, revision, state }),
      );
    } catch {
      return false;
    }
    return true;
  },
};
