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
 * What the focus guard (runtime/focus-guard.ts) says when it takes the keys
 * back: which pane they went to and whose it is, in names already cleaned
 * and quoted (toastName). It says where the keys went, not who moved them:
 * one frame can push them into another (M-4), and the dashboard cannot tell
 * which did.
 */

import { toastName } from '@/lib/sharing';
import type { Tab } from '@/runtime/workspace';

type Named = Pick<Tab, 'label' | 'machineAlias' | 'guest' | 'ref'>;

const kind = (t: Named) => (t.ref.kind === 'app' ? 'app' : 'terminal');

/** The pane, and whose it is: "your app "x" on "m"", or ""x", an app shared
 * by "o","; undefined: a pane no longer there. */
function pane(t: Named | undefined): { name: string; comma: string } {
  if (t === undefined) return { name: 'a pane', comma: '' };
  if (t.guest !== undefined)
    return {
      name: `${toastName(t.label)}, ${t.ref.kind === 'app' ? 'an app' : 'a terminal'} shared by ${toastName(t.guest.ownerName)}`,
      comma: ',',
    };
  return { name: `your ${kind(t)} ${toastName(t.label)} on ${toastName(t.machineAlias)}`, comma: '' };
}

/** An app found with the keys: where they went, and the pane the user was
 * typing in, to click back into (Lem gives a frame the keys only by the
 * user's act). */
export function strikeText(t: Named | undefined, had: Named | undefined): string {
  const p = pane(t);
  return `The keyboard went to ${p.name}${p.comma} without a click from you. Lem took it back.${back(had)}`;
}

/** A terminal found with the keys: its code is Lem's, so it is not blamed,
 * only the move told (another frame can push the keys into it). */
export function movedText(t: Named | undefined, had: Named | undefined): string {
  const p = pane(t);
  return `The keyboard was moved to ${p.name}${p.comma} without a click from you. Lem took it back.${back(had)}`;
}

/** An app's last strike: its tab is closed. It says the app received the
 * keys, not that it took them (another frame can push them into it). */
export function closedText(t: Named | undefined, had: Named | undefined): string {
  const p = pane(t);
  return `Lem closed ${p.name}: it kept receiving the keyboard without a click from you.${back(had)}`;
}

function back(had: Named | undefined): string {
  return had === undefined ? '' : ` Click ${toastName(had.label)} to type there again.`;
}

// The keys line (ADR-0015 §6.2): one line under the tab strip, for a few
// seconds, whenever the keys moved without the user's own act, saying where
// they are now. Until step 3's workspace strip, the Workspace region holds
// them (the focus guard's home).

/** The pane, short: ""shell" on "nas"". */
const short = (t: Named | undefined): string =>
  t === undefined ? 'A pane' : `${toastName(t.label)} on ${toastName(t.machineAlias)}`;

/** Where the keys are after the guard took them back. */
export type KeysAt = 'workspace' | 'field';

const AT: Record<KeysAt, string> = { workspace: 'Keys: Workspace.', field: 'Keys: where you were typing.' };

/** The pane with the keys stopped being shown (§6.3 rule 3). */
export function keysMovedLine(t: Named | undefined): string {
  return `${AT.workspace} ${short(t)} is no longer shown.`;
}

/** Pane mode's status (§6.4), in the selected pane's own header, beside its
 * name (and a share's mark): what Enter does there. null: the empty pane;
 * `framed` false: a pane with nothing to type in yet. */
export function paneStatus(t: Named | null | undefined, framed: boolean): string {
  if (t === null) return 'Enter to choose';
  return framed ? 'Enter to type here' : 'Selected';
}

/** The selected pane, for a screen reader (the status's own words are
 * short): ""shell" on "nas"", or ""x", a terminal shared by "o"". */
export function paneName(t: Named | null | undefined): string {
  if (t === null) return 'Empty pane';
  if (t === undefined) return 'A pane';
  return t.guest !== undefined ? pane(t).name : short(t);
}

/** A frame found with the keys, taken back (§6.2): an app tried; a terminal
 * had them moved into it (by another frame: Lem's terminal never takes them). */
export function keysTriedLine(t: Named | undefined, at: KeysAt): string {
  return t !== undefined && t.ref.kind === 'terminal'
    ? `The keys were moved to ${short(t)}. ${AT[at]}`
    : `${short(t)} tried to take the keys. ${AT[at]}`;
}
