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

/** The first strike against a pane: where the keys went, and the pane the
 * user was typing in, to click back into (Lem gives a frame the keys only
 * by the user's act). */
export function strikeText(t: Named | undefined, chosen: Named | undefined): string {
  const p = pane(t);
  const after = chosen === undefined ? '' : ` Click ${toastName(chosen.label)} to type there again.`;
  return `The keyboard went to ${p.name}${p.comma} without a click from you. Lem took it back.${after}`;
}

/** The last strike: the pane's tab was closed. */
export function closedText(t: Named | undefined): string {
  const p = pane(t);
  return `Lem closed ${p.name}: the keyboard kept going to it without a click from you.`;
}
