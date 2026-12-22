// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useEffect, useRef } from 'react';
import { useLem, useLock } from '@/app-context';
import { SettingsSection } from '@/components/pages/SettingsSection';
import { Alert, Skeleton } from '@/components/ui/card';
import { useInventory } from '@/lib/inventory';
import { STOP_TEXT } from '@/lock/keeper';
import { LockMachines } from './LockMachines';
import { useActive, useLockRows } from './MachineNames';
import { PasskeyList } from './PasskeyList';
import { UnlockHere } from './Reminder';
import { lockTitle } from './standing';
import { TurnOff } from './TurnOff';
import { TurnOn } from './TurnOn';
import { AccountCard } from './UnlockCard';

const WHAT =
  "Require your passkey to open your machines: your fingerprint, face or screen lock. People you share with don't need one.";

// Lock in Settings. Where the control plane does not offer it, it is still there in a browser that knows a
// lock: leaving out the offer must not take away the way to unlock, or to turn it off.
export function LockSection() {
  const { lock } = useLem();
  const view = useLock();
  const rows = useLockRows();
  const active = useActive();
  const read = useInventory().machines.state === 'ok';
  const knows = view.kept !== 'none';

  // Once each time Settings is opened: another browser may have changed something since the machines were
  // last heard. Never where no lock is known: with Lock off nobody is asked before a press.
  const asked = useRef(false);
  useEffect(() => {
    if (!knows || !read || asked.current) return;
    asked.current = true;
    lock.look(active).catch(() => {});
  }, [lock, knows, read, active]);

  if (view.account)
    return (
      <SettingsSection title="Lock">
        <AccountCard />
      </SettingsSection>
    );
  if (view.kept === 'loading')
    return (
      <SettingsSection title="Lock">
        <div role="status" aria-label="Loading Lock">
          <Skeleton className="h-16 rounded-xl" />
        </div>
      </SettingsSection>
    );
  if (view.kept === 'unreadable')
    return (
      <SettingsSection title="Lock">
        <Alert variant="destructive">{STOP_TEXT.storage}</Alert>
      </SettingsSection>
    );
  const off = view.state === 'off';
  if (off && !view.offered) return null;
  const open = view.state === 'open';
  return (
    <SettingsSection
      title={open ? lockTitle(rows) : 'Lock'}
      description={off ? WHAT : undefined}
      action={open && <TurnOff />}
    >
      {!off && <UnlockHere className="self-center" />}
      {view.offered && (off || (!open && view.mayRetire)) && (
        <div>
          <TurnOn />
        </div>
      )}
      <PasskeyList />
      <LockMachines />
    </SettingsSection>
  );
}
