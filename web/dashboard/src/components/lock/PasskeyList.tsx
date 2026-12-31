// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The passkeys of the lock, from the history this browser checked and what its machines signed. The
// control plane has no part in any of it but the machines' names.

import { KeyIcon, PlusIcon, ShieldWarningIcon } from '@phosphor-icons/react';
import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { useState } from 'react';
import { Button } from '@lem/design-system/react/button';
import { Alert, Card } from '@lem/design-system/react/card';
import { useLock } from '@/app-context';
import { Text } from '@/components/sharing/bits';
import type { PasskeyView } from '@/lock/keeper';
import { addedOn, called, keeperName, UNKNOWN } from '@/lock/passkey-kind';
import { AddPasskeyDialog } from './AddPasskey';
import { MachineNames, useNotTaken, useStranded } from './MachineNames';
import { PasskeyOffer } from './PasskeyOffer';
import { RemovePasskeyDialog } from './RemovePasskey';
import { RenamePasskeyDialog } from './RenamePasskey';

// goesOn: the person said that this is their device, to add a passkey, and came back from trusting it.
export function PasskeyList({ goesOn = false }: { goesOn?: boolean }) {
  const view = useLock();
  const [dialog, setDialog] = useState<'add' | { what: 'rename' | 'remove'; passkey: PasskeyView } | null>(
    null,
  );
  // The one passkey left has no Remove: without it nobody could sign anything any more.
  const several = view.passkeys.filter((p) => p.state === 'in').length > 1;
  const stranded = useStranded();
  const open = view.state === 'open' && !stranded;
  const [returned, setReturned] = useState(goesOn);
  const close = () => {
    setReturned(false);
    setDialog(null);
  };
  const isNew = (p: PasskeyView) => p.state === 'in' && view.fresh.includes(encodeBase64Url(p.credentialId));
  const news = view.passkeys.filter(isNew).length;
  return (
    <>
      {news > 0 && (
        <Alert variant="warning" icon={ShieldWarningIcon}>
          Not you? Remove {news === 1 ? 'it' : 'them'}, then check every passkey here.
        </Alert>
      )}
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
          {view.offer === 'second' && (
            <div role="status" className="border-b border-border bg-subtle px-5 py-2.5">
              <PasskeyOffer offer="second" onAdd={() => setDialog('add')} />
            </div>
          )}
          <ul className="divide-y divide-border" aria-label="Passkeys">
            {view.passkeys.map((p) => (
              <Row
                key={`${encodeBase64Url(p.credentialId)} ${encodeBase64Url(p.publicKey)}`}
                passkey={p}
                isNew={isNew(p)}
                onRename={open && p.state === 'in' ? () => setDialog({ what: 'rename', passkey: p }) : null}
                onRemove={
                  open && several && p.state === 'in' ? () => setDialog({ what: 'remove', passkey: p }) : null
                }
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
      {(dialog === 'add' || (returned && open)) && <AddPasskeyDialog close={close} />}
      {dialog !== null && dialog !== 'add' && dialog.what === 'rename' && (
        <RenamePasskeyDialog passkey={dialog.passkey} close={close} />
      )}
      {dialog !== null && dialog !== 'add' && dialog.what === 'remove' && (
        <RemovePasskeyDialog passkey={dialog.passkey} close={close} />
      )}
    </>
  );
}

interface RowProps {
  passkey: PasskeyView;
  isNew: boolean;
  onRename: (() => void) | null;
  onRemove: (() => void) | null;
}

function Row({ passkey: p, isNew, onRename, onRemove }: RowProps) {
  const name = called(p);
  const added = `, added ${addedOn(p)}`;
  return (
    <li className="flex flex-wrap items-center gap-x-3.5 gap-y-2.5 px-5 py-3.5 text-sm sm:flex-nowrap">
      <span
        aria-hidden="true"
        className="grid size-9 shrink-0 place-items-center rounded-lg border border-border bg-subtle text-muted-foreground"
      >
        <KeyIcon className="size-4" />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex flex-wrap items-baseline gap-x-2">
          <Text wrap value={name} className="font-medium" />
          {isNew && <span className="text-xs text-amber-700">New</span>}
        </span>
        <div className="flex flex-col gap-0.5 text-xs text-muted-foreground">
          <Meta passkey={p} />
        </div>
      </div>
      {(onRename !== null || onRemove !== null) && (
        <div className="flex w-full shrink-0 gap-2 pl-12.5 sm:w-auto sm:pl-0">
          {onRename !== null && (
            <Button
              size="sm"
              variant="outline"
              aria-label={`Rename ${name}${p.name === '' ? added : ''}`}
              onClick={onRename}
            >
              Rename
            </Button>
          )}
          {onRemove !== null && (
            <Button size="sm" variant="outline" aria-label={`Remove ${name}${added}`} onClick={onRemove}>
              Remove
            </Button>
          )}
        </div>
      )}
    </li>
  );
}

const NOT_YET = {
  adding: 'Not added yet',
  renaming: 'Not renamed yet',
  removing: 'Not removed yet',
} as const;

function Meta({ passkey: p }: { passkey: PasskeyView }) {
  const notTaken = useNotTaken();
  const keeper = keeperName(p);
  switch (p.state) {
    case 'in':
      // Whether it did sync is nothing the browser tells.
      return [
        keeper !== called(p) && keeper !== UNKNOWN && keeper,
        p.syncable ? 'can sync' : 'on one device',
        `added ${addedOn(p)}`,
        p.usedHere && 'used in this browser',
      ]
        .filter((x) => x !== false)
        .map((x, i) => (i === 0 ? x.charAt(0).toUpperCase() + x.slice(1) : x))
        .join(' · ');
    case 'adding':
    case 'renaming':
    case 'removing':
      return (
        <>
          <span>{NOT_YET[p.state]}</span>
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
