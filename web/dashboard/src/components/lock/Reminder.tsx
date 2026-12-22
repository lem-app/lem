// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useEffect, useRef, useState } from 'react';
import { useLem, useLock } from '@/app-context';
import { Button } from '@/components/ui/button';
import { Alert } from '@/components/ui/card';
import { useArming } from '@/lib/arming';
import { useInventory } from '@/lib/inventory';
import { passkeys } from '@/lock/keeper';
import { AllLost } from './AllLost';
import { useAttempt } from './attempt';
import { UnlockCard } from './UnlockCard';

interface Place {
  onLost: () => void;
  // The card's. The row is as wide as the page.
  className?: string;
}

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
  return `Unlock again by ${by}`;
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

// The one place on a page for unlocking this browser: the card without a pass, the reminder in its last
// days. The way back stays until the person leaves it, though the pass may end meanwhile.
export function UnlockHere({ className }: { className?: string }) {
  const { state } = useLock();
  const [lost, setLost] = useState(false);
  if (lost) return <AllLost onBack={() => setLost(false)} className={className} />;
  const onLost = () => setLost(true);
  if (state === 'locked') return <UnlockCard onLost={onLost} className={className} />;
  return <Reminder onLost={onLost} className={className} />;
}

// A try that fails puts the card in its place, until the pass is renewed or over.
function Reminder({ onLost, className }: Place) {
  const view = useLock();
  const until = view.state === 'open' ? view.until : null;
  const text = reminderText(until, useNow(until));
  return text === null ? null : <Row text={text} onLost={onLost} className={className} />;
}

function Row({ text, onLost, className }: Place & { text: string }) {
  const { lock } = useLem();
  const { checked } = useLock();
  const { active, machines } = useInventory();
  const listed = machines.state !== 'loading';
  const [asked, setAsked] = useState(false);
  const { busy, failed, outcome, run } = useAttempt();
  const looking = useRef(false);
  // Passkeys may have been removed since: a machine is asked before the press, so that the touch is
  // not spent on a pass that none would take, and the press need not wait for the network.
  useEffect(() => {
    if (checked || !listed || looking.current) return;
    looking.current = true;
    lock.look(active).then(
      () => setAsked(true),
      () => setAsked(true),
    );
  }, [lock, checked, listed, active]);
  const ready = checked || asked;
  const { armed, guard, say } = useArming(text, !ready || busy);

  if (failed !== null) return <UnlockCard last={{ failed, outcome }} onLost={onLost} className={className} />;

  // Where no machine answered, the card says so and no touch is spent.
  const unlock = () =>
    void run((signal) => (checked ? lock.unlock(passkeys(signal)) : Promise.resolve('no-machine' as const)));
  return (
    <Alert icon={null} className="px-3 py-2">
      <div className="flex items-center justify-between gap-2">
        <p className="whitespace-nowrap text-[13px]">{text}</p>
        <Button
          size="xs"
          data-arm="unlock-again"
          aria-disabled={!armed}
          onClick={guard('unlock-again', unlock)}
        >
          {say('unlock-again', 'Unlock')}
        </Button>
      </div>
    </Alert>
  );
}
