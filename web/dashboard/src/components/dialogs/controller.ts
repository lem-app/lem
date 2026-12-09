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
 * The dialog controller (docs/design/dashboard-workspace.md §3): one dialog
 * open at a time, asked for by what it is. DialogsProvider (DialogHost.tsx)
 * holds it and renders the open one; each kind's dialog lives in its own
 * file.
 */

import { createContext, useContext } from 'react';
import type { ResourceRef, ShareItem } from '@/api/types';
import type { ShareDraft, Side } from '@/lib/sharing';

export type DialogRequest =
  | { kind: 'create' }
  /** Add to workspace: a terminal or app there already is. */
  | { kind: 'add' }
  /** New terminal; machineId presets "Run on". */
  | { kind: 'terminal'; machineId?: string }
  /** Connect an app; machineId presets "Run on". */
  | { kind: 'app'; machineId?: string }
  | { kind: 'resource'; machineId: string; ref: ResourceRef }
  /** Rename a terminal or an app. */
  | { kind: 'rename'; machineId: string; ref: ResourceRef }
  | { kind: 'rename-machine'; machineId: string }
  /** A workspace tab's connection (Tab.id of runtime/workspace.ts). keys:
   * its frame had the keys by the dashboard's give when the press opened it
   * (struck: its strikes then): they go back to it as the dialog closes,
   * unless it was struck since (focus-guard.ts keysBack, grantMark). */
  | { kind: 'connection'; tabId: string; keys?: { struck: number } }
  | { kind: 'search' }
  | { kind: 'activity' }
  /** Share a terminal or an app (the owner's): who has it, and inviting
   * someone. confirm opens one accepted share's confirmation; draft is a
   * form kept across a sign-in. */
  | {
      kind: 'share';
      machineId: string;
      /** The terminal's (trm_) or the app's (app_) ID. */
      resourceId: string;
      confirm?: string;
      draft?: ShareDraft;
      /** Back from the sign-in giving access (or Continue sharing) needs:
       * it is not asked again. */
      signedIn?: true;
      /** An invitation whose link was lost: cancel it and make a new one
       * with the same terms (the row's "New link"). */
      newLink?: string;
    }
  /** Report a share or an invitation to the operator. */
  | {
      kind: 'report';
      share: ShareItem;
      side: Side;
      /** The link an invitation was opened by: its decline names it. */
      token?: string;
      /** After the report is sent and the share ended (Also stop, leave or
       * decline): the caller's next step (the invitation page's answer). */
      onEnded?: () => void;
    }
  /** An invitation addressed to the user (Shared with me): review it. */
  | { kind: 'invitation'; share: ShareItem };

export type DialogKind = DialogRequest['kind'];

/** What the host gives the dialog of kind K. `close` closes it; opening
 * another dialog (useDialogs().open) replaces it. */
export interface DialogProps<K extends DialogKind> {
  request: Extract<DialogRequest, { kind: K }>;
  close: () => void;
}

export interface Dialogs {
  /** The dialog open now, or null. */
  current: DialogRequest | null;
  /** Opens d, replacing the one open. */
  open: (d: DialogRequest) => void;
  close: () => void;
}

export const DialogsContext = createContext<Dialogs | null>(null);

export function useDialogs(): Dialogs {
  const v = useContext(DialogsContext);
  if (v === null) throw new Error('useDialogs outside the signed-in shell');
  return v;
}
