// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A machine that answers under a key this browser does not believe counts for nothing until a person has
// compared that key. Whatever is refused because of it names the machine and leads there.

import { CircleNotchIcon } from '@phosphor-icons/react';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useLem } from '@/app-context';
import { CommandBox } from '@/components/brand';
import { Text } from '@/components/sharing/bits';
import { Button } from '@/components/ui/button';
import { Input, Label } from '@/components/ui/card';
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { STANDING_TEXT } from '@/lock/keeper';
import { failure, type Attempt } from './attempt';
import { useLockRows } from './MachineNames';
import { Names } from './Names';
import type { LockRow } from './standing';

export const VERIFY_FIRST = 'No verified machine answered. Verify one, then try again.';

export function useUnverified(): LockRow[] {
  return useLockRows().filter((r) => r.stands === 'key');
}

export function Unverified({ rows }: { rows: readonly LockRow[] }) {
  const [row, setRow] = useState<LockRow | null>(null);
  const label = STANDING_TEXT.key;
  return (
    <div className="flex flex-col gap-1.5 text-sm">
      <p role="status" className="text-muted-foreground">
        {label}
      </p>
      <ul aria-label={label} className="flex flex-col gap-1.5">
        {rows.map((r) => (
          <li key={r.id} className="flex items-center gap-3">
            <span className="min-w-0 flex-1">
              <Text wrap value={r.name} className="font-medium" />
            </span>
            <Button size="sm" variant="outline" aria-label={`Verify ${r.name}`} onClick={() => setRow(r)}>
              Verify
            </Button>
          </li>
        ))}
      </ul>
      {row !== null && <VerifyDialog row={row} close={() => setRow(null)} />}
    </div>
  );
}

// How a press ended, where it did not do what it says.
export function Failed({ failed, outcome }: Pick<Attempt, 'failed' | 'outcome'>) {
  const rows = useUnverified();
  const none = outcome === 'no-machine';
  // Once the last one is verified there is an answer: the words of the press before are no longer true.
  const [offered, setOffered] = useState(false);
  if (offered !== (none && (offered || rows.length > 0))) setOffered(!offered);
  if (failed === null || (offered && rows.length === 0)) return null;
  const verify = none && rows.length > 0;
  return (
    <>
      <p role="alert" className="text-sm text-red-700">
        {verify ? VERIFY_FIRST : failed}
      </p>
      {verify && <Unverified rows={rows} />}
    </>
  );
}

export const WRONG_CODE = 'That is not the code of this machine. If you typed it right, do not go on.';

// The page never says which code it expects: shown here, it would be copied rather than compared.
export function VerifyDialog({ row, close }: { row: LockRow; close: () => void }) {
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
    if (why === null) return close();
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
