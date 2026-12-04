// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

/**
 * The banner on every page of every session after a machine is added to the
 * account or re-keyed (ADR-0007 §3.4): the after-the-fact defence against
 * someone holding the account who approves their own machine or replaces
 * one of the owner's. There is no email channel, so this is where the owner
 * learns of it.
 *
 * One line, so it costs the workspace little: what changed, "Review"
 * (Settings & security, which keeps the whole history and says what to do)
 * and "Dismiss". The notices, their dismissal and their re-reading on focus
 * live in lib/notices.ts, shared with the top bar's Security activity dot.
 * The CP gives at most the newest 20; "20+" says there were more, and
 * dismissing covers them too (Settings & security lists them).
 *
 * A notice names the machine as it was called when it was added: a rename
 * since must not make it read as another (ADR-0002 implementation notes).
 * When it is called something else now, that is said beside it, from the
 * machines list when the page has read it, else from the notice's
 * current_alias.
 */

import { useCallback, useContext, useState, useSyncExternalStore } from 'react';
import { CircleNotchIcon, ShieldWarningIcon } from '@phosphor-icons/react';
import type { MachineNotice } from '@/api/types';
import { Button } from '@/components/ui/button';
import { Alert } from '@/components/ui/card';
import { InventoryContext } from '@/lib/inventory';
import { useNotices } from '@/lib/notices';
import { navigate } from '@/lib/router';

const when = (ms: number): string =>
  new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

const verb = (n: MachineNotice): string => (n.kind === 'added' ? 'approved' : 're-keyed');

/** The machine's name then, and now when that is another: "studio (now
 * workstation)". */
function named(n: MachineNotice, current?: string): string {
  const now = current ?? n.current_alias;
  return now !== undefined && now !== n.alias ? `${n.alias} (now ${now})` : n.alias;
}

/** What each machine is called now, by the machines list the page has read
 * (undefined: not read, or not there); none outside the signed-in shell. */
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

/**
 * The banner's one line: the notice itself, or a count and the first names;
 * "20+" when the CP said there were more than it gave.
 */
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
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <p className="min-w-0 flex-1">
          {noticeSummary(notices, more, current)} <span className="font-medium">Not you?</span>
          {failed && <span className="text-amber-900"> Could not dismiss; try again.</span>}
        </p>
        <div className="flex shrink-0 gap-1.5">
          <Button size="xs" variant="outline" onClick={() => navigate('/settings')}>
            Review
          </Button>
          <Button size="xs" variant="ghost" disabled={busy} onClick={onDismiss}>
            {busy && <CircleNotchIcon className="animate-spin" aria-hidden="true" />}
            Dismiss
          </Button>
        </div>
      </div>
    </Alert>
  );
}
