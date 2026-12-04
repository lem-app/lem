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
import type { ResourceRef } from '@/api/types';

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
  /** A workspace tab's connection (Tab.id of runtime/workspace.ts). */
  | { kind: 'connection'; tabId: string }
  | { kind: 'search' }
  | { kind: 'activity' };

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
