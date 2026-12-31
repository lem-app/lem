// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { createContext, useContext, useLayoutEffect } from 'react';
import type { ResourceRef, ShareItem } from '@/api/types';
import type { ShareDraft, Side } from '@/lib/sharing';
import type { AfterLine } from '@/session/add-press';

export type DialogRequest =
  | { kind: 'create' }
  | { kind: 'session' }
  | { kind: 'terminal'; machineId?: string }
  | { kind: 'app'; machineId?: string }
  // tabId: asked for from this pane, whose connection and timings it then leads to.
  | { kind: 'resource'; machineId: string; ref: ResourceRef; tabId?: string }
  | { kind: 'add-service'; machineId: string }
  // to: whom access was being given to, before a sign-in for it.
  | { kind: 'service'; machineId: string; id: string; to?: readonly string[] }
  | { kind: 'rename-service'; machineId: string; id: string }
  | { kind: 'local-port'; machineId: string; id: string }
  | { kind: 'rename'; machineId: string; ref: ResourceRef }
  | { kind: 'rename-machine'; machineId: string }
  | { kind: 'remove-machine'; machineId: string }
  | { kind: 'review-machines' }
  // Adding a machine not enrolled yet, with an install line this browser makes.
  // back: from a sign-in, with the line of before it.
  | { kind: 'add-machine'; back?: AfterLine }
  // keys: its frame had the keys by D's give when the press opened it; they go back to it as the
  // dialog closes, unless it was struck since.
  | { kind: 'connection'; tabId: string; keys?: { struck: number } }
  | { kind: 'terminal-details'; tabId: string }
  | { kind: 'search' }
  | { kind: 'activity' }
  // Here and not where their buttons are: turning Lock on or off changes what that place shows, and
  // they have to outlive it.
  | { kind: 'lock-on' }
  | { kind: 'lock-off' }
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
  hold: (on: boolean) => void;
}

export const DialogsContext = createContext<Dialogs | null>(null);

export function useDialogs(): Dialogs {
  const v = useContext(DialogsContext);
  if (v === null) throw new Error('useDialogs outside the signed-in shell');
  return v;
}

/** While on, no other dialog takes this one's place: what it waits for is told here. */
export function useHoldDialog(on: boolean): void {
  const { hold } = useDialogs();
  useLayoutEffect(() => {
    if (!on) return;
    hold(true);
    return () => hold(false);
  }, [on, hold]);
}
