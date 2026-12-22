// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { FingerprintIcon, LockIcon } from '@phosphor-icons/react';
import { useId, useState, type ReactNode } from 'react';
import { useLem, useLock } from '@/app-context';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { useArming } from '@/lib/arming';
import { plain } from '@/lib/sharing';
import { cn } from '@/lib/utils';
import { passkeys } from '@/lock/keeper';
import { failure, useAttempt } from './attempt';
import { Names } from './Names';

function Frame({
  title,
  children,
  bare = false,
  className,
  testid,
}: {
  title: string;
  children: ReactNode;
  bare?: boolean;
  className?: string;
  testid: string;
}) {
  const id = useId();
  return (
    <Card
      aria-labelledby={id}
      data-testid={testid}
      className={cn(
        'flex w-full flex-col items-center gap-4 text-center',
        bare ? 'border-0 bg-transparent shadow-none' : 'max-w-md p-5 sm:p-7',
        className,
      )}
    >
      <span
        aria-hidden="true"
        className="grid size-10 place-items-center rounded-lg border border-border bg-subtle"
      >
        <LockIcon className="size-5" />
      </span>
      <h2 id={id} className="text-lg font-semibold leading-tight tracking-tight">
        {title}
      </h2>
      {children}
    </Card>
  );
}

const Failed = ({ text }: { text: string | null }) =>
  text === null ? null : (
    <p role="alert" className="text-sm text-red-700">
      {text}
    </p>
  );

export interface UnlockCardProps {
  // What the same press opens, where the card stands in for a question to open it. Names are the
  // control plane's word.
  opens?: { name: string; machine: string; note?: ReactNode };
  // The machine that has another lock: the passkey is asked for that one.
  machineId?: string;
  // Its name, where nothing around the card says which machine that is. The control plane's word.
  machine?: string;
  // Only a press and a touch on this card call it, even if the card is gone by then. A pass that came
  // another way shows in the view alone.
  onUnlocked?: () => void;
  // Inside something that has a border of its own.
  bare?: boolean;
  className?: string;
}

export function UnlockCard({ opens, machineId, machine, onUnlocked, bare, className }: UnlockCardProps) {
  const { lock } = useLem();
  const view = useLock();
  const { busy, failed, run } = useAttempt();
  // The lock kept here is over and this machine has another. No machine is added until the person has said
  // which lock is theirs, so one that is gone for good must have a way out besides its passkey. One never
  // known here (no time of a report) holds nothing up, and forgetting it would do nothing that lasts.
  const known = machineId === undefined ? undefined : view.machines.get(machineId);
  const forgettable =
    view.kept === 'known' && view.state === 'off' && known?.stands === 'other' && known.at !== null;
  const names: [string, string][] =
    opens !== undefined
      ? [
          ['Opens', opens.name],
          ['Machine', opens.machine],
        ]
      : machine !== undefined
        ? [['Machine', machine]]
        : [];
  const shown = [machineId, forgettable, ...names.map(([, name]) => plain(name))].join('\n');
  const { armed, guard, say } = useArming(shown);
  const unlock = () => {
    void run((signal) => lock.unlock(passkeys(signal), machineId)).then((out) => {
      if (out === 'done') onUnlocked?.();
    });
  };
  const forget = () => {
    if (machineId !== undefined) void run(() => lock.forget(machineId).then(() => 'done' as const));
  };
  return (
    <Frame title="Unlock this browser" bare={bare} className={className} testid="unlock-card">
      <div className="flex flex-col gap-2 text-sm text-muted-foreground">
        <p>
          {machineId === undefined
            ? 'Your passkey lets it open your machines for 30 days.'
            : 'This machine has another lock. If you turned Lock on again, use the passkey you made then.'}
        </p>
        {names.length > 0 && (
          <div className="mx-auto max-w-full">
            <Names rows={names} />
          </div>
        )}
        {opens?.note}
      </div>
      <Failed text={failed} />
      {busy && view.asking && (
        <p role="status" className="text-sm text-muted-foreground">
          Asking your machines…
        </p>
      )}
      <Button
        size="lg"
        className="w-full"
        data-arm="unlock"
        aria-disabled={!armed || busy}
        onClick={guard('unlock', unlock)}
      >
        {say(
          'unlock',
          <span className="flex items-center gap-2">
            <FingerprintIcon aria-hidden="true" />
            {opens === undefined ? 'Unlock' : 'Unlock and open'}
          </span>,
        )}
      </Button>
      {forgettable && (
        <Button
          variant="outline"
          className="w-full"
          data-arm="forget"
          aria-disabled={!armed || busy}
          onClick={guard('forget', forget)}
        >
          {say('forget', 'Forget this machine')}
        </Button>
      )}
    </Frame>
  );
}

// This browser holds a lock of another account. The control plane says who is signed in, so it could
// name another account to get past the lock: only the person knows whether they changed accounts.
export function AccountCard({ className }: { className?: string }) {
  const { lock, session } = useLem();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const who = plain(session.user.email ?? session.user.name, 64);
  const { armed, guard, say } = useArming(who);
  const accept = () => {
    if (busy) return;
    setBusy(true);
    setFailed(null);
    lock
      .accept()
      .catch((e: unknown) => setFailed(failure(e)))
      .finally(() => setBusy(false));
  };
  return (
    <Frame title="Did you change accounts?" className={className} testid="account-card">
      <div className="flex flex-col gap-2 text-sm text-muted-foreground">
        <p>This browser is locked for another Lem account.</p>
        <div className="mx-auto max-w-full">
          <Names rows={[['Signed in as', who]]} />
        </div>
        <p>If you did not change accounts, do not go on.</p>
      </div>
      <Failed text={failed} />
      <Button
        size="lg"
        variant="outline"
        className="w-full"
        data-arm="accept"
        aria-disabled={!armed || busy}
        onClick={guard('accept', accept)}
      >
        {say('accept', 'I changed accounts')}
      </Button>
    </Frame>
  );
}
