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

import type { WorkspaceStateV1, WorkspaceTabDoc } from '@/api/types';

export type WorkspaceDoc = WorkspaceStateV1;

export const MAX_TABS = 50;

export const EMPTY_DOC: WorkspaceDoc = { v: 1, tabs: [], layout: 'single', panes: ['', ''], focus: 0 };

const TAB_ID = /^[A-Za-z0-9_-]{8,32}$/;

export function newTabId(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  let s = '';
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function sameDoc(a: WorkspaceDoc, b: WorkspaceDoc): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

// Consistent as the CP requires beyond the schema.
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

// What is stored is kept whole: a tab opened here that does not fit is left out (lostInMerge).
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

export function lostInMerge(base: WorkspaceDoc, local: WorkspaceDoc, merged: WorkspaceDoc): number {
  const inBase = new Set(base.tabs.map((t) => t.id));
  const kept = new Set(merged.tabs.map((t) => t.id));
  return local.tabs.filter((t) => !inBase.has(t.id) && !kept.has(t.id)).length;
}
