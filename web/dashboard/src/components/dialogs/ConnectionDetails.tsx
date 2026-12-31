// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Nothing here reaches the control plane but through the connection's own API.

import { ArrowClockwiseIcon } from '@phosphor-icons/react';
import { Dot } from '@lem/design-system/react/brand';
import { Button } from '@lem/design-system/react/button';
import { cn } from '@lem/design-system/react/cn';
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@lem/design-system/react/dialog';
import type { Transport } from '@/api/types';
import {
  connecting,
  pathWord,
  statusLabel,
  tone,
  useConn,
  type TabSnapshot,
} from '@/components/workspace/conn';
import type { Tab } from '@/runtime/workspace';

function pathText(s: TabSnapshot): string {
  const p = pathWord(s);
  if (p !== null) return p.charAt(0).toUpperCase() + p.slice(1);
  return s.transport === 'relay' ? 'Relay only; not connected' : 'Not connected';
}

export function ConnectionDetails({
  tab,
  close,
}: {
  tab: Pick<Tab, 'conn' | 'idle' | 'label' | 'machineAlias'>;
  close: () => void;
}) {
  const s = useConn(tab);
  const relayOnly = s.transport === 'relay';
  const spent = s.reconnectsLeft === 0;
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
