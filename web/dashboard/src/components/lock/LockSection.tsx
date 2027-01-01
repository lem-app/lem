// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useEffect, useState } from 'react';
import { Alert, Card, Skeleton } from '@lem/design-system/react/card';
import { useLem, useLock } from '@/app-context';
import { useDialogs } from '@/components/dialogs/controller';
import { SettingsSection } from '@/components/pages/SettingsSection';
import { useInventory } from '@/lib/inventory';
import { lockShown } from '@/lib/settings-pages';
import { STOP_TEXT } from '@/lock/keeper';
import { useAskAgain } from './ask-again';
import { KeepAccess } from './KeepAccess';
import { LockMachines } from './LockMachines';
import { LockNetwork } from './LockNetwork';
import { useLockRows, useStranded } from './MachineNames';
import { PasskeyList } from './PasskeyList';
import { UnlockHere } from './Reminder';
import { lockTitle } from './standing';
import { SplitNotice } from './SplitNotice';
import { TurnOff } from './TurnOff';
import { TurnOn } from './TurnOn';
import { AccountCard } from './UnlockCard';

const WHAT =
  "Require your passkey to open your machines: your fingerprint, face or screen lock. People you share with don't need one.";

// Lock in Settings. Where the control plane does not offer it, it is still there in a browser that knows a
// lock: leaving out the offer must not take away the way to unlock, or to turn it off.
export function LockSection() {
  const { lock, takePressedFor } = useLem();
  const view = useLock();
  const rows = useLockRows();
  const stranded = useStranded();
  const read = useInventory().machines.state === 'ok';
  const knows = view.kept !== 'none';
  const dialogs = useDialogs();
  const [goesOn, setGoesOn] = useState(takePressedFor);
  const off = view.state === 'off';
  const open = view.state === 'open';
  const offers = view.kept !== 'loading' && view.offered && (off || (!open && view.mayRetire));
  useEffect(() => {
    if (goesOn !== 'lock-on' || !offers) return;
    setGoesOn(null);
    dialogs.open({ kind: 'lock-on' });
  }, [goesOn, offers, dialogs]);

  // Never where no lock is known: with Lock off nobody is asked before a press.
  useAskAgain(knows && read);

  // Not while a passkey is asked for: a phone may load the page again then, and nothing was seen yet.
  const { reviewing } = view;
  const shown = view.kept === 'known' && !view.account && view.state !== 'locked';
  useEffect(() => {
    if (reviewing !== null && shown) void lock.saw(reviewing, true).catch(() => {});
  }, [lock, reviewing, shown]);

  if (view.account)
    return (
      <SettingsSection title="Lock" underPageTitle>
        <AccountCard />
      </SettingsSection>
    );
  if (view.kept === 'loading')
    return (
      <SettingsSection title="Lock" underPageTitle>
        <div role="status" aria-label="Loading Lock">
          <Skeleton className="h-16 rounded-xl" />
        </div>
      </SettingsSection>
    );
  if (view.kept === 'unreadable')
    return (
      <SettingsSection title="Lock" underPageTitle>
        <Alert variant="destructive">{STOP_TEXT[view.unread]}</Alert>
      </SettingsSection>
    );
  if (!lockShown(view)) return null;
  return (
    <SettingsSection
      title={open ? lockTitle(rows) : 'Lock'}
      underPageTitle={!open}
      description={off && view.offered ? WHAT : undefined}
      action={open && !stranded && <TurnOff />}
    >
      <UnlockHere className="self-center" />
      <SplitNotice />
      {offers && (
        <div>
          <TurnOn />
        </div>
      )}
      <PasskeyList goesOn={goesOn === 'add-passkey'} />
      <LockMachines />
      <LockNetwork />
      <Card className="p-5 empty:hidden">
        <KeepAccess />
      </Card>
    </SettingsSection>
  );
}
