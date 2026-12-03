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

import type { RelayUsageResponse } from '@/api/types';
import { useLem, useLoad } from '@/app-context';
import { Alert } from '@/components/ui/card';
import { Progress } from '@/components/ui/progress';

const GB = 1_000_000_000;

/** Bytes as GB with one decimal, or none when whole: "3.2", "20". */
export function gb(n: number): string {
  const v = Math.floor((n / GB) * 10) / 10;
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
}

/** The UTC day a month starts: "1 December". */
export function resetDay(ms: number): string {
  return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' }).format(ms);
}

/** The line about the user's relay allowance (ADR-0006 Appendix C). */
export function relayUsageText(u: RelayUsageResponse): { text: string; exhausted: boolean } {
  if (u.used >= u.allowance)
    return {
      text: `Direct only: relay allowance used up. It resets ${resetDay(u.resets_at)}.`,
      exhausted: true,
    };
  return {
    text: `Relay this month: ${gb(u.used)} of ${gb(u.allowance)} GB, resets ${resetDay(u.resets_at)}`,
    exhausted: false,
  };
}

/** This month's relay usage, or null when the deployment sets no
 * allowance, or while it loads, or when it cannot be read. */
export function useRelayUsage(): RelayUsageResponse | null {
  const { api } = useLem();
  const [u] = useLoad(() => api.relayUsage(), 'relay-usage');
  return u.state === 'ok' ? u.value : null;
}

/** The used part of the allowance as a bar, read out as "3.2 of 20 GB". */
export function RelayBar({ usage, className }: { usage: RelayUsageResponse; className?: string }) {
  return (
    <Progress
      value={usage.used}
      max={usage.allowance}
      tone={usage.used >= usage.allowance ? 'warning' : 'default'}
      aria-label="Relay allowance used"
      aria-valuetext={`${gb(usage.used)} of ${gb(usage.allowance)} GB`}
      className={className}
    />
  );
}

/** The allowance as a sentence and a bar (Settings & security); a warning
 * when it is used up. */
export function RelayUsage({ usage }: { usage: RelayUsageResponse }) {
  const { text, exhausted } = relayUsageText(usage);
  return (
    <div className="flex flex-col gap-3">
      {exhausted ? (
        <Alert variant="warning">{text}</Alert>
      ) : (
        <p className="text-sm text-secondary-foreground" data-testid="relay-usage">
          {text}.
        </p>
      )}
      <RelayBar usage={usage} />
    </div>
  );
}
