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
 * The dialog controller's provider and host: one dialog at a time, mounted
 * while open (its state starts afresh each time), and ⌘K / Ctrl+K for
 * search. Keys typed in a terminal or app go to its frame, never here.
 */

import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { ActivityDialog } from './ActivityDialog';
import { AddDialog } from './AddDialog';
import { AppDialog } from './AppDialog';
import { ConnectionDialog } from './ConnectionDialog';
import { DialogsContext, type DialogRequest, type Dialogs } from './controller';
import { CreateDialog } from './CreateDialog';
import { RenameDialog, RenameMachineDialog } from './RenameDialog';
import { ResourceDialog } from './ResourceDialog';
import { SearchDialog } from './SearchDialog';
import { TerminalDialog } from './TerminalDialog';
import { InvitationDialog } from '@/components/sharing/Invitation';
import { ReportDialog } from '@/components/sharing/ReportDialog';
import { ShareDialog } from '@/components/sharing/ShareDialog';

function DialogHost({ request, close }: { request: DialogRequest; close: () => void }) {
  switch (request.kind) {
    case 'create':
      return <CreateDialog request={request} close={close} />;
    case 'add':
      return <AddDialog request={request} close={close} />;
    case 'terminal':
      return <TerminalDialog request={request} close={close} />;
    case 'app':
      return <AppDialog request={request} close={close} />;
    case 'resource':
      return <ResourceDialog request={request} close={close} />;
    case 'rename':
      return <RenameDialog request={request} close={close} />;
    case 'rename-machine':
      return <RenameMachineDialog request={request} close={close} />;
    case 'connection':
      return <ConnectionDialog request={request} close={close} />;
    case 'search':
      return <SearchDialog request={request} close={close} />;
    case 'activity':
      return <ActivityDialog request={request} close={close} />;
    case 'share':
      return <ShareDialog request={request} close={close} />;
    case 'report':
      return <ReportDialog request={request} close={close} />;
    case 'invitation':
      return <InvitationDialog request={request} close={close} />;
  }
}

/** ⌘K on a Mac, Ctrl+K elsewhere. */
export function isSearchKey(e: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>) {
  return (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k';
}

export function DialogsProvider({ children }: { children: ReactNode }) {
  // seq: a new request mounts a new dialog, even of the same kind.
  const [current, setCurrent] = useState<{ request: DialogRequest; seq: number } | null>(null);
  const open = useCallback(
    (request: DialogRequest) => setCurrent((c) => ({ request, seq: (c?.seq ?? 0) + 1 })),
    [],
  );
  const close = useCallback(() => setCurrent(null), []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isSearchKey(e)) return;
      e.preventDefault();
      open({ kind: 'search' });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  const value: Dialogs = useMemo(
    () => ({ current: current?.request ?? null, open, close }),
    [current, open, close],
  );
  return (
    <DialogsContext.Provider value={value}>
      {children}
      {current !== null && <DialogHost key={current.seq} request={current.request} close={close} />}
    </DialogsContext.Provider>
  );
}
