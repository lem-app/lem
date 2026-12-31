// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useEffect, useRef, useState } from 'react';
import { Button } from '@lem/design-system/react/button';
import { Alert } from '@lem/design-system/react/card';
import { cn } from '@lem/design-system/react/cn';
import { Dialog, DialogBody } from '@lem/design-system/react/dialog';
import { useLem, useLock } from '@/app-context';
import { useArming } from '@/lib/arming';
import { useInventory } from '@/lib/inventory';
import { passkeys } from '@/lock/keeper';
import { AllLost } from './AllLost';
import { AddPasskeyDialog } from './AddPasskey';
import { useAttempt, type Ended } from './attempt';
import { useBack, useLost } from './lost';
import { PasskeyOffer } from './PasskeyOffer';
import { AccountCard, UnlockCard } from './UnlockCard';

const HOUR = 60 * 60 * 1000;
export const DAY = 24 * HOUR;
export const REMIND = 3 * DAY;

// until: the pass's end in Unix seconds, now: this browser's clock in milliseconds. A weekday names
// one day of the next three, and a time one moment of the next 24 hours.
export function reminderText(until: number | null, now: number): string | null {
  if (until === null) return null;
  const end = until * 1000;
  const left = end - now;
  if (left <= 0 || left > REMIND) return null;
  const by =
    left >= DAY
      ? new Date(end).toLocaleDateString(undefined, { weekday: 'short' })
      : new Date(end).toLocaleTimeString(undefined, { timeStyle: 'short' });
  return `Passkey due by ${by}`;
}

// Until the text may change. At most an hour: a timer stands still while a computer sleeps, and a
// clock can be set.
function nextLook(until: number, now: number): number {
  const left = until * 1000 - now;
  const to = [left - REMIND, left - DAY, left].filter((ms) => ms >= 0);
  // One past the boundary, on whose far side the text is the other one.
  return Math.min(HOUR, ...to.map((ms) => ms + 1));
}

function useNow(until: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const look = () => setNow(Date.now());
    const timer = until === null ? undefined : window.setTimeout(look, nextLook(until, Date.now()));
    document.addEventListener('visibilitychange', look);
    window.addEventListener('focus', look);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', look);
      window.removeEventListener('focus', look);
    };
  }, [until, now]);
  return now;
}

// The one place on a page for unlocking this browser, and once it is unlocked for the offer of a passkey on
// this device. The way back stays though the pass may end meanwhile.
export function UnlockHere({ className }: { className?: string }) {
  const { state, account } = useLock();
  const [lost, setLost] = useLost();
  const button = useBack(lost);
  if (lost) return <AllLost onBack={() => setLost(false)} className={className} />;
  if (account) return <AccountCard className={className} />;
  if (state !== 'locked') return <OfferHere />;
  return <UnlockCard onLost={() => setLost(true)} button={button} className={className} />;
}

function useReminder(): { until: number | null; text: string | null } {
  const { state, trusted, until: end } = useLock();
  const until = trusted && state === 'open' ? end : null;
  return { until, text: reminderText(until, useNow(until)) };
}

// Never beside the reminder: the two would ask for two things at once.
function OfferHere() {
  const { offer } = useLock();
  const due = useReminder().text !== null;
  const [adding, setAdding] = useState(false);
  return (
    <>
      {offer === 'here' && !due && (
        <Alert icon={null} className="px-2.5 py-2 sm:px-3">
          <PasskeyOffer offer="here" onAdd={() => setAdding(true)} />
        </Alert>
      )}
      {/* It stays when the row goes, which is as soon as the passkey is in. */}
      {adding && <AddPasskeyDialog here close={() => setAdding(false)} />}
    </>
  );
}

// In the shell, for whatever page the person is on: when the pass ends, every pane does. The row stays one
// row; a try that fails gets the card in a dialog, until the pass is renewed or Lock is off.
export function Reminder({ className }: { className?: string }) {
  const { state } = useLock();
  const { until, text } = useReminder();
  const [failed, setFailed] = useState<(Ended & { until: number }) | null>(null);
  const [lost, setLost] = useLost();
  const button = useBack(lost);
  const over = failed !== null && ((state === 'off' && !lost) || (until !== null && until > failed.until));
  if (over) setFailed(null);
  const close = () => {
    setFailed(null);
    setLost(false);
  };
  return (
    <>
      {text !== null && until !== null && (
        <Row text={text} onFailed={(last) => setFailed({ ...last, until })} className={className} />
      )}
      {failed !== null && !over && (
        <Dialog open aria-label="Unlock your machines" aria-labelledby={undefined} onOpenChange={close}>
          <DialogBody className="py-6">
            {lost ? (
              <AllLost bare onBack={() => setLost(false)} />
            ) : (
              <UnlockCard
                bare
                last={failed}
                button={button}
                onUnlocked={close}
                onLost={() => setLost(true)}
              />
            )}
          </DialogBody>
        </Dialog>
      )}
    </>
  );
}

function Row({
  text,
  onFailed,
  className,
}: {
  text: string;
  onFailed: (last: Ended) => void;
  className?: string;
}) {
  const { lock } = useLem();
  const { checked, asking } = useLock();
  const { machines } = useInventory();
  const { busy, failed, outcome, run } = useAttempt();
  // A machine is asked before the press, so that the press need not wait for the network. Again with
  // every reading of the list, which comes when the person comes back: a machine may be awake by then.
  useEffect(() => {
    if (checked || machines.state !== 'ok') return;
    lock.look(machines.value.filter((m) => m.status === 'active')).catch(() => {});
  }, [lock, checked, machines]);
  const { armed, guard, say } = useArming(text, (asking && !checked) || busy);

  const told = useRef(onFailed);
  told.current = onFailed;
  useEffect(() => {
    if (failed !== null) told.current({ failed, outcome });
  }, [failed, outcome]);

  const unlock = () => void run((signal) => lock.unlock(passkeys(signal)));
  return (
    <Alert icon={null} className={cn('px-3 py-2', className)} data-testid="pass-ending">
      <div className="flex items-center justify-between gap-2">
        <p className="whitespace-nowrap text-[13px]">{text}</p>
        <Button
          size="xs"
          data-arm="unlock-again"
          aria-disabled={!armed}
          onClick={guard('unlock-again', unlock)}
        >
          {say('unlock-again', 'Use passkey')}
        </Button>
      </div>
    </Alert>
  );
}
