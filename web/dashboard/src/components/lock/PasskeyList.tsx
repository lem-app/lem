// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The passkeys of the lock, from the history this browser checked and what its machines signed. The
// control plane has no part in any of it but the machines' names.

import { KeyIcon, PlusIcon } from '@phosphor-icons/react';
import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { useState } from 'react';
import { useLock } from '@/app-context';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import type { PasskeyView } from '@/lock/keeper';
import { AddPasskeyDialog } from './AddPasskey';
import { MachineNames, useNotTaken, useStranded } from './MachineNames';
import { addedOn, keeperName } from './passkey-kind';
import { RemovePasskeyDialog } from './RemovePasskey';

export function PasskeyList() {
  const view = useLock();
  const [dialog, setDialog] = useState<'add' | PasskeyView | null>(null);
  // The one passkey left has no Remove: without it nobody could sign anything any more.
  const several = view.passkeys.filter((p) => p.state === 'in').length > 1;
  const stranded = useStranded();
  const open = view.state === 'open' && !stranded;
  const close = () => setDialog(null);
  return (
    <>
      {view.passkeys.length > 0 && (
        <Card>
          <div className="flex min-h-13 items-center justify-between gap-3 border-b border-border px-5 py-2.5">
            <p className="text-sm text-secondary-foreground">Passkeys</p>
            {open && (
              <Button size="sm" variant="outline" onClick={() => setDialog('add')}>
                <PlusIcon aria-hidden="true" />
                Add passkey
              </Button>
            )}
          </div>
          <ul className="divide-y divide-border" aria-label="Passkeys">
            {view.passkeys.map((p) => (
              <Row
                key={`${encodeBase64Url(p.credentialId)} ${encodeBase64Url(p.publicKey)}`}
                passkey={p}
                onRemove={open && several && p.state === 'in' ? () => setDialog(p) : null}
              />
            ))}
          </ul>
          {!view.checked && (
            <p role="status" className="border-t border-border px-5 py-3 text-xs text-muted-foreground">
              None of your machines has answered yet, so this list may be out of date.
            </p>
          )}
          {[...view.machines.values()].some((m) => m.unread) && (
            <p role="status" className="border-t border-border px-5 py-3 text-xs text-muted-foreground">
              Passkeys of a machine could not be read, so this list may not be complete.
            </p>
          )}
        </Card>
      )}
      {dialog === 'add' && <AddPasskeyDialog close={close} />}
      {dialog !== null && dialog !== 'add' && <RemovePasskeyDialog passkey={dialog} close={close} />}
    </>
  );
}

function Row({ passkey: p, onRemove }: { passkey: PasskeyView; onRemove: (() => void) | null }) {
  const name = keeperName(p);
  return (
    <li className="flex items-center gap-3.5 px-5 py-3.5 text-sm">
      <span
        aria-hidden="true"
        className="grid size-9 shrink-0 place-items-center rounded-lg border border-border bg-subtle text-muted-foreground"
      >
        <KeyIcon className="size-4" />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="font-medium">{name}</span>
        <div className="flex flex-col gap-0.5 text-xs text-muted-foreground">
          <Meta passkey={p} />
        </div>
      </div>
      {onRemove !== null && (
        <Button
          size="sm"
          variant="outline"
          aria-label={`Remove ${name}, added ${addedOn(p)}`}
          onClick={onRemove}
        >
          Remove
        </Button>
      )}
    </li>
  );
}

function Meta({ passkey: p }: { passkey: PasskeyView }) {
  const notTaken = useNotTaken();
  switch (p.state) {
    case 'in':
      // Whether it did sync is nothing the browser tells.
      return `${p.syncable ? 'Can sync' : 'On one device'} · added ${addedOn(p)}`;
    case 'adding':
    case 'removing':
      return (
        <>
          <span>{p.state === 'adding' ? 'Not added yet' : 'Not removed yet'}</span>
          <MachineNames label="Waiting for" ids={notTaken} />
        </>
      );
    case 'apart':
      return (
        <>
          <span>Not on every machine</span>
          <MachineNames label="Opens" ids={p.acceptedBy} />
        </>
      );
    case 'removed':
      return (
        <>
          <span>{p.acceptedBy.length === 0 ? 'Removed' : 'Not removed everywhere yet'}</span>
          <MachineNames label="Still opens" ids={p.acceptedBy} />
        </>
      );
  }
}
