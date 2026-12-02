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

const GB = 1_000_000_000;

/** Bytes as GB with one decimal, or none when whole: "3.2", "20". */
export function gb(n: number): string {
  const v = Math.floor((n / GB) * 10) / 10;
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
}

/** The UTC day a month starts: "1 December". */
function day(ms: number): string {
  return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' }).format(ms);
}

/** The line about the user's relay allowance (ADR-0006 Appendix C). */
export function relayUsageText(u: RelayUsageResponse): { text: string; exhausted: boolean } {
  if (u.used >= u.allowance)
    return {
      text: `Direct only: relay allowance used up. It resets ${day(u.resets_at)}.`,
      exhausted: true,
    };
  return {
    text: `Relay this month: ${gb(u.used)} of ${gb(u.allowance)} GB, resets ${day(u.resets_at)}`,
    exhausted: false,
  };
}

/** This month's relay usage; nothing when the deployment sets no
 * allowance, or the usage cannot be read. */
export function RelayUsage() {
  const { api } = useLem();
  const [u] = useLoad(() => api.relayUsage(), 'relay-usage');
  if (u.state !== 'ok' || u.value === null) return null;
  const { text, exhausted } = relayUsageText(u.value);
  if (exhausted) return <Alert variant="warning">{text}</Alert>;
  return (
    <p className="text-xs text-muted-foreground" aria-label="Relay usage">
      {text}
    </p>
  );
}
