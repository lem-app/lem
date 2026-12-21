// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { createContext, useContext } from 'react';
import type { ResourceRef, ShareItem } from '@/api/types';
import type { ShareDraft, Side } from '@/lib/sharing';

export type DialogRequest =
  | { kind: 'create' }
  | { kind: 'terminal'; machineId?: string }
  | { kind: 'app'; machineId?: string }
  | { kind: 'resource'; machineId: string; ref: ResourceRef }
  | { kind: 'rename'; machineId: string; ref: ResourceRef }
  | { kind: 'rename-machine'; machineId: string }
  // Linking a machine to this browser; machineId: the one whose panes wait for it.
  | { kind: 'link-machine'; machineId?: string }
  // Adding a machine not enrolled yet, with an install line this browser makes.
  | { kind: 'add-machine' }
  // This browser, on the account's roster, shows a link that adds another browser.
  | { kind: 'add-browser' }
  // This browser takes such a link; machineId: the one whose panes wait for it.
  | { kind: 'join-browser'; machineId?: string }
  // keys: its frame had the keys by D's give when the press opened it; they go back to it as the
  // dialog closes, unless it was struck since.
  | { kind: 'connection'; tabId: string; keys?: { struck: number } }
  | { kind: 'terminal-details'; tabId: string }
  | { kind: 'appearance' }
  | { kind: 'search' }
  | { kind: 'activity' }
  | {
      kind: 'share';
      machineId: string;
      resourceId: string;
      confirm?: string;
      draft?: ShareDraft;
      signedIn?: true;
      newLink?: string;
    }
  | {
      kind: 'report';
      share: ShareItem;
      side: Side;
      token?: string;
      onEnded?: () => void;
    }
  | { kind: 'invitation'; share: ShareItem };

export type DialogKind = DialogRequest['kind'];

export interface DialogProps<K extends DialogKind> {
  request: Extract<DialogRequest, { kind: K }>;
  close: () => void;
}

export interface Dialogs {
  current: DialogRequest | null;
  open: (d: DialogRequest) => void;
  close: () => void;
}

export const DialogsContext = createContext<Dialogs | null>(null);

export function useDialogs(): Dialogs {
  const v = useContext(DialogsContext);
  if (v === null) throw new Error('useDialogs outside the signed-in shell');
  return v;
}
