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
 * The banner on every page of every session for 14 days after a machine is
 * added to the account or re-keyed (ADR-0007 §3.4): the after-the-fact
 * defence against someone holding the account who approves their own
 * machine or replaces one of the owner's. There is no email channel, so
 * this is where the owner learns of it. It cannot be dismissed.
 */

import type { MachineNotice } from '@/api/types';
import { ShieldAlert } from 'lucide-react';
import { Alert } from '@/components/ui/card';

const when = (ms: number): string =>
  new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export function noticeText(n: MachineNotice): string {
  const what = n.kind === 'added' ? 'approved' : 're-keyed';
  const from = n.network !== undefined ? ` from ${n.network}` : '';
  return `Machine ${n.alias} ${what} ${when(n.at)}${from}.`;
}

export function MachineNotices({ notices }: { notices: MachineNotice[] }) {
  if (notices.length === 0) return null;
  return (
    <Alert variant="warning" icon={ShieldAlert} className="mb-6" data-testid="machine-notices">
      <p className="font-medium">Recent changes to your machines</p>
      <ul className="mt-1 flex flex-col gap-0.5" aria-label="Recent machine changes">
        {notices.map((n) => (
          <li key={`${n.machine_id}-${n.at}`}>{noticeText(n)}</li>
        ))}
      </ul>
      <p className="mt-2 text-xs text-amber-900">
        Not you? Remove the machine, sign out everywhere, and secure your sign-in provider account.
      </p>
    </Alert>
  );
}
