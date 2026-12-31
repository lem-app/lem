// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ActivityDialog } from './ActivityDialog';
import { AddMachineDialog } from './AddMachineDialog';
import { AppDialog } from './AppDialog';
import { ConnectionDialog } from './ConnectionDialog';
import { DialogsContext, type DialogRequest, type Dialogs } from './controller';
import { CreateDialog } from './CreateDialog';
import { RemoveMachineDialog } from './RemoveMachineDialog';
import { RenameDialog, RenameMachineDialog } from './RenameDialog';
import { ResourceDialog } from './ResourceDialog';
import { ReviewMachinesDialog } from './ReviewMachinesDialog';
import { SearchDialog } from './SearchDialog';
import { SessionDialog } from './SessionDialog';
import { TerminalDetailsDialog } from './TerminalDetails';
import { TerminalDialog } from './TerminalDialog';
import { TurnOffDialog } from '@/components/lock/TurnOff';
import { TurnOnDialog } from '@/components/lock/TurnOn';
import { AddServiceDialog } from '@/components/services/AddServiceDialog';
import { LocalPortDialog } from '@/components/services/LocalPortDialog';
import { RenameServiceDialog } from '@/components/services/RenameServiceDialog';
import { ServiceDialog } from '@/components/services/ServiceDialog';
import { InvitationDialog } from '@/components/sharing/Invitation';
import { ReportDialog } from '@/components/sharing/ReportDialog';
import { ShareDialog } from '@/components/sharing/ShareDialog';

function DialogHost({ request, close }: { request: DialogRequest; close: () => void }) {
  switch (request.kind) {
    case 'create':
      return <CreateDialog request={request} close={close} />;
    case 'session':
      return <SessionDialog request={request} close={close} />;
    case 'terminal':
      return <TerminalDialog request={request} close={close} />;
    case 'app':
      return <AppDialog request={request} close={close} />;
    case 'resource':
      return <ResourceDialog request={request} close={close} />;
    case 'add-service':
      return <AddServiceDialog request={request} close={close} />;
    case 'service':
      return <ServiceDialog request={request} close={close} />;
    case 'rename-service':
      return <RenameServiceDialog request={request} close={close} />;
    case 'local-port':
      return <LocalPortDialog request={request} close={close} />;
    case 'rename':
      return <RenameDialog request={request} close={close} />;
    case 'rename-machine':
      return <RenameMachineDialog request={request} close={close} />;
    case 'remove-machine':
      return <RemoveMachineDialog request={request} close={close} />;
    case 'review-machines':
      return <ReviewMachinesDialog request={request} close={close} />;
    case 'add-machine':
      return <AddMachineDialog request={request} close={close} />;
    case 'connection':
      return <ConnectionDialog request={request} close={close} />;
    case 'terminal-details':
      return <TerminalDetailsDialog request={request} close={close} />;
    case 'search':
      return <SearchDialog request={request} close={close} />;
    case 'activity':
      return <ActivityDialog request={request} close={close} />;
    case 'lock-on':
      return <TurnOnDialog request={request} close={close} />;
    case 'lock-off':
      return <TurnOffDialog request={request} close={close} />;
    case 'share':
      return <ShareDialog request={request} close={close} />;
    case 'report':
      return <ReportDialog request={request} close={close} />;
    case 'invitation':
      return <InvitationDialog request={request} close={close} />;
  }
}

export function isSearchKey(e: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>) {
  return (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k';
}

export function DialogsProvider({ children }: { children: ReactNode }) {
  // seq: a new request mounts a new dialog, even of the same kind.
  const [current, setCurrent] = useState<{ request: DialogRequest; seq: number } | null>(null);
  const held = useRef(false);
  const open = useCallback((request: DialogRequest) => {
    if (!held.current) setCurrent((c) => ({ request, seq: (c?.seq ?? 0) + 1 }));
  }, []);
  const close = useCallback(() => setCurrent(null), []);
  const hold = useCallback((on: boolean) => {
    held.current = on;
  }, []);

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
    () => ({ current: current?.request ?? null, open, close, hold }),
    [current, open, close, hold],
  );
  return (
    <DialogsContext.Provider value={value}>
      {children}
      {current !== null && <DialogHost key={current.seq} request={current.request} close={close} />}
    </DialogsContext.Provider>
  );
}
