// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Where each machine stands. The standing is the machine's own signed word; its name and whether it is
// on the account's list are the control plane's.

import { CircleNotchIcon, DotsThreeIcon, HardDrivesIcon } from '@phosphor-icons/react';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { CommandBox } from '@lem/design-system/react/brand';
import { Button } from '@lem/design-system/react/button';
import { Card, Input, Label } from '@lem/design-system/react/card';
import { cn } from '@lem/design-system/react/cn';
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@lem/design-system/react/dialog';
import { MenuButton } from '@lem/design-system/react/menu';
import { useLem, useLock } from '@/app-context';
import { Text } from '@/components/sharing/bits';
import { failure } from './attempt';
import { useActive, useLockRows } from './MachineNames';
import { Names } from './Names';
import { rowText, type LockRow } from './standing';

export function LockMachines() {
  const view = useLock();
  const all = useLockRows();
  const off = view.state === 'off';
  // With Lock off, those it has not reached, and those that have to be verified before it can be on again.
  const rows = off ? all.filter((r) => r.on || r.stands === 'changed') : all;
  const listed = new Set(useActive().map((m) => m.machine_id));
  const [verify, setVerify] = useState<LockRow | null>(null);
  return (
    <>
      {rows.length > 0 && (
        <Card>
          <p className="flex min-h-13 items-center border-b border-border px-5 py-2.5 text-sm text-secondary-foreground">
            Machines
          </p>
          <ul className="divide-y divide-border" aria-label="Machines and Lock">
            {rows.map((r) => (
              <Row
                key={r.id}
                row={r}
                text={rowText(r, off)}
                lockable={view.state === 'open' && r.stands === 'unlocked'}
                listed={listed.has(r.id)}
                verify={() => setVerify(r)}
              />
            ))}
          </ul>
        </Card>
      )}
      {verify !== null && <VerifyDialog row={verify} close={() => setVerify(null)} />}
    </>
  );
}

function Row({
  row,
  text,
  lockable,
  listed,
  verify,
}: {
  row: LockRow;
  text: string;
  lockable: boolean;
  listed: boolean;
  verify: () => void;
}) {
  const { lock } = useLem();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const run = (what: () => Promise<void>) => {
    setBusy(true);
    setFailed(null);
    what()
      .catch((e: unknown) => setFailed(failure(e)))
      .finally(() => setBusy(false));
  };
  const changed = row.stands === 'changed';
  const items = [
    ...(['locked', 'unlocked'].includes(row.stands) ? [{ label: 'Verify', onSelect: verify }] : []),
    // It was removed from the account, so nothing else takes it off this list.
    ...(listed ? [] : [{ label: 'Forget', onSelect: () => run(() => lock.forget(row.id)) }]),
  ];
  return (
    <li className="flex items-center gap-3.5 px-5 py-3.5 text-sm">
      <span
        aria-hidden="true"
        className="grid size-9 shrink-0 place-items-center rounded-lg border border-border bg-subtle text-muted-foreground"
      >
        <HardDrivesIcon className="size-4" />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <Text value={row.name} className="font-medium" />
        <span className={cn('text-xs text-muted-foreground', changed && 'text-red-700')}>{text}</span>
        {failed !== null && (
          <span role="alert" className="text-xs text-red-700">
            {failed}
          </span>
        )}
      </div>
      {changed && (
        <Button size="sm" variant="outline" aria-label={`Verify ${row.name}`} onClick={verify}>
          Verify
        </Button>
      )}
      {lockable && (
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          aria-label={`Lock ${row.name}`}
          onClick={() => run(() => lock.lockMachine(row.id))}
        >
          {busy && <CircleNotchIcon className="animate-spin" aria-hidden="true" />}
          Lock
        </Button>
      )}
      {items.length > 0 && (
        <MenuButton
          size="icon-sm"
          variant="ghost"
          className="max-md:size-11"
          aria-label={`More: ${row.name}`}
          title="More"
          menuLabel={`More: ${row.name}`}
          disabled={busy}
          items={items}
        >
          <DotsThreeIcon aria-hidden="true" />
        </MenuButton>
      )}
    </li>
  );
}

export const WRONG_CODE = 'That is not the code of this machine. If you typed it right, do not go on.';

// The page never says which code it expects: shown here, it would be copied rather than compared.
export function VerifyDialog({
  row,
  close,
  onVerified,
}: {
  row: Pick<LockRow, 'id' | 'name'>;
  close: () => void;
  onVerified?: () => void;
}) {
  const { lock } = useLem();
  const id = useId();
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || code.trim() === '') return;
    setBusy(true);
    setFailed(null);
    let why: string | null;
    try {
      why = (await lock.trust(row.id, code)) ? null : WRONG_CODE;
    } catch (x) {
      why = failure(x);
    }
    if (!live.current) return;
    if (why === null) {
      close();
      onVerified?.();
      return;
    }
    setBusy(false);
    setFailed(why);
  };
  return (
    <Dialog open size="sm" onOpenChange={(o) => !o && close()}>
      <form className="contents" onSubmit={(e) => void submit(e)}>
        <DialogHeader>
          <DialogTitle>Verify machine</DialogTitle>
          <DialogDescription>Run this on the machine, then enter its machine key.</DialogDescription>
        </DialogHeader>
        <DialogBody className="gap-4">
          <Names rows={[['Machine', row.name]]} />
          <CommandBox command="lem lock status" />
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={id}>Machine key</Label>
            <Input
              id={id}
              value={code}
              className="font-mono"
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              data-autofocus
              aria-invalid={failed !== null}
              onChange={(e) => {
                setCode(e.target.value);
                setFailed(null);
              }}
            />
          </div>
          {failed !== null && (
            <p role="alert" className="text-sm text-red-700">
              {failed}
            </p>
          )}
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={close}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy || code.trim() === ''}>
            {busy && <CircleNotchIcon className="animate-spin" aria-hidden="true" />}
            Verify
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
