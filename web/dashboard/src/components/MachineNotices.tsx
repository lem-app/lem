// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The after-the-fact defence against someone holding the account who approves their own machine:
// there is no email channel, so this banner is where the owner learns of it.

import { useCallback, useContext, useState, useSyncExternalStore } from 'react';
import { CircleNotchIcon, ShieldWarningIcon } from '@phosphor-icons/react';
import { Button } from '@lem/design-system/react/button';
import { Alert, AlertRow } from '@lem/design-system/react/card';
import type { MachineNotice } from '@/api/types';
import { useLem } from '@/app-context';
import { useDialogs } from '@/components/dialogs/controller';
import { Text } from '@/components/sharing/bits';
import { InventoryContext, useInventory } from '@/lib/inventory';
import { useNotices } from '@/lib/notices';
import { navigate } from '@/lib/router';
import { settingsPath } from '@/lib/settings-pages';
import { problemCode, tabStorage } from '@/lib/sharing';
import { stepUp } from '@/session/step-up';

const when = (ms: number): string =>
  new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

const verb = (n: MachineNotice): string => (n.kind === 'added' ? 'approved' : 're-keyed');

// Named as it was when added: a rename since must not make it read as another machine.
function named(n: MachineNotice, current?: string): string {
  const now = current ?? n.current_alias;
  return now !== undefined && now !== n.alias ? `${n.alias} (now ${now})` : n.alias;
}

export function useCurrentNames(): (machineId: string) => string | undefined {
  const store = useContext(InventoryContext);
  const subscribe = useCallback((fn: () => void) => store?.subscribe(fn) ?? (() => {}), [store]);
  const snap = useSyncExternalStore(subscribe, () => store?.getSnapshot());
  return useCallback(
    (machineId: string) =>
      snap?.machines.state === 'ok'
        ? snap.machines.value.find((m) => m.machine_id === machineId)?.alias
        : undefined,
    [snap],
  );
}

export function noticeText(n: MachineNotice, current?: string): string {
  const from = n.network !== undefined ? ` from ${n.network}` : '';
  return `Machine ${named(n, current)} ${verb(n)} ${when(n.at)}${from}.`;
}

export function noticeSummary(
  notices: MachineNotice[],
  more = false,
  current: (machineId: string) => string | undefined = () => undefined,
): string {
  const [only] = notices;
  if (notices.length === 1 && only !== undefined && !more) return noticeText(only, current(only.machine_id));
  const names = notices.slice(0, 3).map((n) => `${named(n, current(n.machine_id))} ${verb(n)}`);
  const rest = more ? ', and more' : notices.length > 3 ? `, and ${notices.length - 3} more` : '';
  return `${notices.length}${more ? '+' : ''} machine changes: ${names.join(', ')}${rest}.`;
}

export function MachineNotices() {
  const { notices, more, dismiss } = useNotices();
  const current = useCurrentNames();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  if (notices.length === 0) return null;

  const onDismiss = () => {
    setBusy(true);
    setFailed(false);
    dismiss()
      .catch(() => setFailed(true))
      .finally(() => setBusy(false));
  };

  return (
    <Alert
      variant="warning"
      icon={ShieldWarningIcon}
      className="mb-4 py-2"
      data-testid="machine-notices"
      aria-label="Recent machine changes"
    >
      <AlertRow
        actions={
          <>
            <Button size="xs" variant="outline" onClick={() => navigate(settingsPath('security'))}>
              Review
            </Button>
            <Button size="xs" variant="ghost" disabled={busy} onClick={onDismiss}>
              {busy && <CircleNotchIcon className="animate-spin" aria-hidden="true" />}
              Dismiss
            </Button>
          </>
        }
      >
        {noticeSummary(notices, more, current)} <span className="font-medium">Not you?</span>
        {failed && <span className="text-amber-900"> Could not dismiss; try again.</span>}
      </AlertRow>
    </Alert>
  );
}

// Each came back with an older copy's state, and is let reach none of the other machines until its owner answers,
// with Lock on or off.
export function CopiedMachines() {
  const { api } = useLem();
  const { active, reload } = useInventory();
  const dialogs = useDialogs();
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

  const itWasMe = async (id: string) => {
    setBusy(id);
    setFailed(null);
    try {
      await api.copySeen(id);
      await reload();
    } catch (e) {
      if (problemCode(e) === 'reauth_required') stepUp(tabStorage(), location.pathname);
      else setFailed(id);
    } finally {
      setBusy(null);
    }
  };
  if (active.length < 2) return null;
  return active
    .filter((m) => m.held === true)
    .map(({ machine_id: id, alias }) => (
      <Alert
        key={id}
        variant="warning"
        icon={ShieldWarningIcon}
        className="mb-4 py-2"
        role="region"
        aria-label={`${alias}: an older copy`}
      >
        <AlertRow
          actions={
            <>
              <Button size="xs" variant="outline" disabled={busy !== null} onClick={() => void itWasMe(id)}>
                {busy === id && <CircleNotchIcon className="animate-spin" aria-hidden="true" />}
                It was me
              </Button>
              <Button
                size="xs"
                variant="destructive-outline"
                onClick={() => dialogs.open({ kind: 'remove-machine', machineId: id })}
              >
                Remove machine
              </Button>
            </>
          }
        >
          <Text value={alias} className="block font-medium" />
          This machine connected from an older copy.
          {failed === id && <span role="alert"> Not saved. Try again.</span>}
        </AlertRow>
      </Alert>
    ));
}
