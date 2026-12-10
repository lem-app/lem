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
 * The two ways this build keeps the user's workspace document, which
 * runtime/workspace-sync.ts reads and writes with:
 *
 *   V1  version 1, as before ADR-0015: a stored version 2 is a later version,
 *       never adopted, merged into or written over (WorkspaceSync's later).
 *   V2  version 2 (ADR-0015 §4), where the deployment turns it on
 *       (me.response panes, LEM_PANES): a stored version 1 is migrated
 *       (§4.5) and the migration written; a stored version 2 is untrusted
 *       input, decoded and normalised (§4.4) before it is shown or merged.
 *       Nothing is written that fails the dashboard's own check (the control
 *       plane's rules, rule 7 by resource, and the wire contract with its
 *       32 KiB cap): such a write is a bug, never sent, and the page says so
 *       (the refused-write banner, §4.6).
 */

import type { WorkspaceState } from '@/api/types';
import { SCHEMA } from '@/api/wire';
import { validateText } from '@lem/runtime/lem-wire.js';
import { mergeLayouts } from './layout/merge';
import { migrate } from './layout/migrate';
import { checkRule, decode, distinctPanes, encode, sameLayout, type Layout } from './layout/model';
import { normalise } from './layout/normalise';
import { EMPTY_DOC, lostInMerge, mergeDocs, sameDoc, sanitize, type WorkspaceDoc } from './workspace-doc';

/** What is stored, as this page keeps it. */
export interface Stored<D> {
  doc: D;
  /** What is stored is not `doc` as written: written over (the migration
   * of a version 1, a version 2 normalise changed). */
  rewrite: boolean;
  /** The pane the migration selected on this device (§4.5). */
  selected?: string | null;
}

export interface DocFormat<D> {
  readonly version: 1 | 2;
  /** The document of a user with none stored (revision 0). */
  readonly empty: D;
  /** What is stored, as this page keeps it; null for a later version. */
  read(state: WorkspaceState, revision: number): Stored<D> | null;
  same(a: D, b: D): boolean;
  /** This page's change since `base` made again on `remote`; `lost`, the
   * panes or tabs opened here that did not fit. */
  merge(base: D, local: D, remote: D): { doc: D; lost: number };
  wire(d: D): WorkspaceState;
  /** Whether `d` may be written: false is this build's bug (§4.4). */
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

/** A user with no stored document: one workspace, holding the empty pane. */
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
