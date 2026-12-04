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
 * A workspace tab's connection (spec §3): its state, path, detail and
 * reconnects left, live; `Reconnect (n)` and `Relay only` / `Allow direct`.
 * Either action closes the dialog, so the pane shows what follows. The
 * dialog closes when its tab does.
 */

import { ArrowClockwiseIcon } from '@phosphor-icons/react';
import { useEffect, useSyncExternalStore } from 'react';
import type { Transport } from '@/api/types';
import { useLem } from '@/app-context';
import { Dot } from '@/components/brand';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  connecting,
  pathWord,
  statusLabel,
  tone,
  useConn,
  type TabSnapshot,
} from '@/components/workspace/conn';
import type { Tab } from '@/runtime/workspace';
import { cn } from '@/lib/utils';
import type { DialogProps } from './controller';

/** The path in words, with the user's choice when there is none. */
function pathText(s: TabSnapshot): string {
  const p = pathWord(s);
  if (p !== null) return p.charAt(0).toUpperCase() + p.slice(1);
  return s.transport === 'relay' ? 'Relay only; not connected' : 'Not connected';
}

function Details({ tab, close }: { tab: Tab; close: () => void }) {
  const s = useConn(tab);
  const relayOnly = s.transport === 'relay';
  const spent = s.reconnectsLeft === 0;
  // The same calls the pane's buttons made: no transport keeps the one chosen.
  const conn = tab.conn;
  const reconnect = (transport?: Transport) => {
    close();
    void (transport === undefined ? conn?.reconnect() : conn?.reconnect(transport));
  };
  return (
    <Dialog open onOpenChange={(o) => !o && close()}>
      <DialogHeader>
        <DialogTitle>Connection</DialogTitle>
        <DialogDescription>
          {tab.label} on {tab.machineAlias}
        </DialogDescription>
      </DialogHeader>
      <DialogBody>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
          <dt className="text-muted-foreground">State</dt>
          <dd className="flex items-center gap-1.5" data-testid="connection-state">
            <Dot tone={tone(s)} pulse={connecting(s)} />
            {statusLabel(s)}
          </dd>
          <dt className="text-muted-foreground">Path</dt>
          <dd data-testid="connection-path">{pathText(s)}</dd>
          {s.detail !== '' && (
            <>
              <dt className="text-muted-foreground">Detail</dt>
              <dd className="break-words">{s.detail}</dd>
            </>
          )}
          {conn !== null && (
            <>
              <dt className="text-muted-foreground">Reconnects left</dt>
              <dd>{s.reconnectsLeft}</dd>
            </>
          )}
        </dl>
        <p className="text-xs text-muted-foreground">
          Direct or relayed is only the route: either way the connection is end-to-end encrypted between this
          browser and the machine, and the machine&apos;s identity is checked.
        </p>
      </DialogBody>
      {/* A tab not connected yet connects when shown: nothing to reconnect. */}
      <DialogFooter className={cn(conn === null && 'hidden')}>
        <Button
          variant="outline"
          onClick={() => reconnect(relayOnly ? 'auto' : 'relay')}
          disabled={spent}
          title={
            relayOnly
              ? 'Reconnect, trying a direct connection first'
              : 'Reconnect through the relay only: use it when the direct connection fails or is unstable'
          }
        >
          {relayOnly ? 'Allow direct' : 'Relay only'}
        </Button>
        <Button
          onClick={() => reconnect()}
          disabled={spent}
          title={`Connect again (${s.reconnectsLeft} left for now)`}
        >
          <ArrowClockwiseIcon aria-hidden="true" />
          Reconnect ({s.reconnectsLeft})
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

export function ConnectionDialog({ request, close }: DialogProps<'connection'>) {
  const { workspace } = useLem();
  const tab = useSyncExternalStore(workspace.subscribe, () =>
    workspace.snapshot.tabs.find((t) => t.id === request.tabId),
  );
  // Its tab closed (or never was): nothing to show.
  useEffect(() => {
    if (tab === undefined) close();
  }, [tab, close]);
  return tab === undefined ? null : <Details tab={tab} close={close} />;
}
