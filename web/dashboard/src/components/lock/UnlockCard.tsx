// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { FingerprintIcon, LockIcon } from '@phosphor-icons/react';
import { useEffect, useId, useState, type ReactNode, type Ref } from 'react';
import { Button } from '@lem/design-system/react/button';
import { Card } from '@lem/design-system/react/card';
import { cn } from '@lem/design-system/react/cn';
import { useLem, useLock } from '@/app-context';
import { useArming } from '@/lib/arming';
import { plain } from '@/lib/sharing';
import { passkeys, type Outcome } from '@/lock/keeper';
import { AllLost } from './AllLost';
import { failure, useAttempt, type Ended } from './attempt';
import { useBack, useLost } from './lost';
import { Names } from './Names';
import { PhoneHelp } from './PhoneHelp';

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
  // It takes the place of a pane and leaves the focus alone, so a screen reader has to be told. Only what
  // comes into a region that is there already is read out.
  const [said, setSaid] = useState('');
  useEffect(() => setSaid(title), [title]);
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
      <p role="status" className="sr-only">
        {said}
      </p>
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
  // The machine that asked for it: it may have another lock than the rest, and the passkey is then
  // asked for that one.
  machineId?: string;
  // Only a press and a touch on this card call it, even if the card is gone by then. A pass that came
  // another way shows in the view alone.
  onUnlocked?: () => void;
  // A press elsewhere that failed, where the card takes over from it.
  last?: Ended;
  // Shows the way back in the card's place, for a parent that outlives the card.
  onLost?: () => void;
  // Its button, for that parent to give the focus to.
  button?: Ref<HTMLButtonElement>;
  // Inside something that has a border of its own.
  bare?: boolean;
  className?: string;
}

// The ends that say something about the person's passkeys. Any other can be brought about by whoever
// withholds the machines' answers, and must not lead to the command that takes Lock off.
const PASSKEY_FAILED: readonly (Outcome | null)[] = ['declined', 'elsewhere', 'other-passkey', 'removed'];

export function UnlockCard({
  opens,
  machineId,
  onUnlocked,
  last,
  onLost,
  button,
  bare,
  className,
}: UnlockCardProps) {
  const { lock } = useLem();
  const view = useLock();
  const { busy, failed, outcome, run } = useAttempt(last);
  const [lost, setLost] = useLost();
  const back = useBack(lost);
  // Said only where this browser is unlocked for a lock of its own: to one that never had any, every locked
  // machine has another.
  const other =
    view.state === 'open' && machineId !== undefined && view.machines.get(machineId)?.other === true;
  const shown = [machineId, other, plain(opens?.name ?? ''), plain(opens?.machine ?? '')].join('\n');
  const { armed, guard, say } = useArming(shown);
  const unlock = () => {
    void run((signal) => lock.unlock(passkeys(signal), machineId)).then((out) => {
      if (out === 'done') onUnlocked?.();
    });
  };
  if (lost) return <AllLost onBack={() => setLost(false)} bare={bare} className={className} />;
  return (
    <Frame title="Unlock your machines" bare={bare} className={className} testid="unlock-card">
      <div className="flex flex-col gap-2 text-sm text-muted-foreground">
        <p>
          {other
            ? 'This machine has a different lock. If you turned Lock on again, use the passkey you created then.'
            : 'Lock is on. Use your passkey to open your machines from this browser.'}{' '}
          {view.trusted
            ? "You won't be asked here again for 30 days."
            : "You'll be asked again after you close it, and after 12 hours at most."}
        </p>
        {opens !== undefined && (
          <div className="mx-auto max-w-full">
            <Names
              rows={[
                ['Opens', opens.name],
                ['Machine', opens.machine],
              ]}
            />
          </div>
        )}
        {opens?.note}
      </div>
      <Failed text={failed} />
      {busy && view.asking && (
        <p role="status" className="text-sm text-muted-foreground">
          Checking your machines…
        </p>
      )}
      {outcome === 'declined' && <PhoneHelp />}
      <Button
        ref={button ?? back}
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
            Use passkey
          </span>,
        )}
      </Button>
      {PASSKEY_FAILED.includes(outcome) && (
        <Button variant="link" size="sm" onClick={onLost ?? (() => setLost(true))}>
          I lost my passkeys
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
        <p>This browser is set up for a different Lem account.</p>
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
