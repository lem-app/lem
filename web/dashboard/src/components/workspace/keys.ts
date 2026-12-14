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

// Says where the keys went, not who moved them: one frame can push them into another.

import { toastName } from '@/lib/sharing';
import type { Tab } from '@/runtime/workspace';

type Named = Pick<Tab, 'label' | 'machineAlias' | 'guest' | 'ref'>;

const kind = (t: Named) => (t.ref.kind === 'app' ? 'app' : 'terminal');

function pane(t: Named | undefined): { name: string; comma: string } {
  if (t === undefined) return { name: 'a pane', comma: '' };
  if (t.guest !== undefined)
    return {
      name: `${toastName(t.label)}, ${t.ref.kind === 'app' ? 'an app' : 'a terminal'} shared by ${toastName(t.guest.ownerName)}`,
      comma: ',',
    };
  return { name: `your ${kind(t)} ${toastName(t.label)} on ${toastName(t.machineAlias)}`, comma: '' };
}

export function strikeText(t: Named | undefined, had: Named | undefined): string {
  const p = pane(t);
  return `The keyboard went to ${p.name}${p.comma} without a click from you. Lem took it back.${back(had)}`;
}

export function movedText(t: Named | undefined, had: Named | undefined): string {
  const p = pane(t);
  return `The keyboard was moved to ${p.name}${p.comma} without a click from you. Lem took it back.${back(had)}`;
}

export function closedText(t: Named | undefined, had: Named | undefined): string {
  const p = pane(t);
  return `Lem closed ${p.name}: it kept receiving the keyboard without a click from you.${back(had)}`;
}

function back(had: Named | undefined): string {
  return had === undefined ? '' : ` Click ${toastName(had.label)} to type there again.`;
}

const short = (t: Named | undefined): string =>
  t === undefined ? 'A pane' : `${toastName(t.label)} on ${toastName(t.machineAlias)}`;

export type KeysAt = 'workspace' | 'field';

const AT: Record<KeysAt, string> = { workspace: 'Keys: Workspace.', field: 'Keys: where you were typing.' };

export function keysMovedLine(t: Named | undefined): string {
  return `${AT.workspace} ${short(t)} is no longer shown.`;
}

export function paneStatus(t: Named | null | undefined, framed: boolean): string {
  if (t === null) return 'Enter to choose';
  return framed ? 'Enter to type here' : 'Selected';
}

export function paneName(t: Named | null | undefined): string {
  if (t === null) return 'Empty pane';
  if (t === undefined) return 'A pane';
  return t.guest !== undefined ? pane(t).name : short(t);
}

export function keysTriedLine(t: Named | undefined, at: KeysAt): string {
  return t !== undefined && t.ref.kind === 'terminal'
    ? `The keys were moved to ${short(t)}. ${AT[at]}`
    : `${short(t)} tried to take the keys. ${AT[at]}`;
}
