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
 * The workspace document the control plane keeps for the user (GET and PUT
 * /v1/workspace, the wire contract's workspace_state): the tabs in order,
 * each by its own ID and the resource it shows, the layout, the tab in each
 * pane and the pane tabs open in. No names: the inventory has those.
 */

import type { WorkspaceStateV1, WorkspaceTabDoc } from '@/api/types';

/** The document this build keeps: version 1 only. */
export type WorkspaceDoc = WorkspaceStateV1;

/** The wire contract's cap. */
export const MAX_TABS = 50;

/** What a user with no stored workspace has (revision 0). */
export const EMPTY_DOC: WorkspaceDoc = { v: 1, tabs: [], layout: 'single', panes: ['', ''], focus: 0 };

const TAB_ID = /^[A-Za-z0-9_-]{8,32}$/;

/** A new tab's own ID: 16 random bytes, base64url (22 characters). */
export function newTabId(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  let s = '';
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function sameDoc(a: WorkspaceDoc, b: WorkspaceDoc): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * The document made consistent, as the CP requires beyond the schema: no
 * tab ID twice, at most MAX_TABS tabs, panes naming tabs it has and not the
 * same one twice, and one pane (the first, focused) in 'single'.
 */
export function sanitize(d: WorkspaceDoc): WorkspaceDoc {
  const seen = new Set<string>();
  const tabs: WorkspaceTabDoc[] = [];
  for (const t of d.tabs) {
    if (seen.has(t.id) || !TAB_ID.test(t.id) || tabs.length >= MAX_TABS) continue;
    seen.add(t.id);
    tabs.push(t);
  }
  const has = (id: string) => id !== '' && seen.has(id);
  const first = has(d.panes[0]) ? d.panes[0] : '';
  let second = has(d.panes[1]) && d.panes[1] !== first ? d.panes[1] : '';
  let focus = d.focus;
  if (d.layout === 'single') {
    second = '';
    focus = 0;
  }
  return { v: 1, tabs, layout: d.layout, panes: [first, second], focus };
}

/**
 * Three-way merge of a local change into what another device stored, both
 * made from `base`: what is stored wins, then this device's own changes are
 * applied again to it. Tabs this device closed since `base` stay closed; tabs
 * it opened are added, after the tab they follow here (first if none does).
 * The arrangement (layout, panes, focus) is this device's if it changed it,
 * else the stored one. The result is consistent (sanitize). What is stored
 * is kept whole: a tab opened here that does not fit (MAX_TABS) is left out,
 * and the caller says so (lostInMerge).
 */
export function mergeDocs(base: WorkspaceDoc, local: WorkspaceDoc, remote: WorkspaceDoc): WorkspaceDoc {
  const inBase = new Set(base.tabs.map((t) => t.id));
  const inLocal = new Set(local.tabs.map((t) => t.id));
  const closedHere = (id: string) => inBase.has(id) && !inLocal.has(id);
  const tabs = remote.tabs.filter((t) => !closedHere(t.id));
  local.tabs.forEach((t, i) => {
    if (inBase.has(t.id) || tabs.some((x) => x.id === t.id) || tabs.length >= MAX_TABS) return;
    let at = 0;
    for (let j = i - 1; j >= 0; j--) {
      const before = local.tabs[j];
      const k = before === undefined ? -1 : tabs.findIndex((x) => x.id === before.id);
      if (k >= 0) {
        at = k + 1;
        break;
      }
    }
    tabs.splice(at, 0, t);
  });
  const arranged = (d: WorkspaceDoc) => JSON.stringify([d.layout, d.panes, d.focus]);
  const from = arranged(local) !== arranged(base) ? local : remote;
  return sanitize({ v: 1, tabs, layout: from.layout, panes: from.panes, focus: from.focus });
}

/** The tabs opened here (since base) that a merge left out: no room. */
export function lostInMerge(base: WorkspaceDoc, local: WorkspaceDoc, merged: WorkspaceDoc): number {
  const inBase = new Set(base.tabs.map((t) => t.id));
  const kept = new Set(merged.tabs.map((t) => t.id));
  return local.tabs.filter((t) => !inBase.has(t.id) && !kept.has(t.id)).length;
}
