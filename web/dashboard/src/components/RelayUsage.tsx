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

import type { RelayPoolUsage, RelayUsageResponse } from '@/api/types';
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

/** A relay pool (ADR-0015 §8.4): each has its own allowance, so what is
 * shared with the user never spends what their own machines need. */
export type RelayPool = 'own' | 'shared';

export const POOL_LABEL: Record<RelayPool, string> = {
  own: 'Your machines',
  shared: 'Shared with you',
};

/** A pool with its two numbers. The decoder already refuses anything
 * else; this keeps "NaN of NaN GB" off the screen whatever arrives. */
function isPool(p: unknown): p is RelayPoolUsage {
  if (typeof p !== 'object' || p === null) return false;
  const { used, allowance } = p as { used?: unknown; allowance?: unknown };
  return (
    typeof used === 'number' &&
    Number.isFinite(used) &&
    typeof allowance === 'number' &&
    Number.isFinite(allowance)
  );
}

/** The pools the response holds, own first; none for any other shape
 * (another release's, across a deploy: nothing shows until a reload). */
export function relayPools(u: RelayUsageResponse): [RelayPool, RelayPoolUsage][] {
  const out: [RelayPool, RelayPoolUsage][] = [];
  if (isPool(u.own)) out.push(['own', u.own]);
  if (isPool(u.shared)) out.push(['shared', u.shared]);
  return out;
}

export function usedUp(p: RelayPoolUsage): boolean {
  return p.used >= p.allowance;
}

/** The line about one pool's relay allowance (ADR-0006 Appendix C). */
export function relayUsageText(
  pool: RelayPool,
  p: RelayPoolUsage,
  resetsAt: number,
): { text: string; exhausted: boolean } {
  if (usedUp(p))
    return {
      text: `${POOL_LABEL[pool]}: relay allowance used up. Direct only until ${resetDay(resetsAt)}.`,
      exhausted: true,
    };
  return { text: `${POOL_LABEL[pool]}: ${gb(p.used)} of ${gb(p.allowance)} GB`, exhausted: false };
}

/** This month's relay usage, or null when the deployment sets no
 * allowance, or while it loads, or when it cannot be read: also when it
 * holds no pool (a control plane of another release, refused by the
 * decoder or not), so nothing shows rather than a wrong figure. */
export function useRelayUsage(): RelayUsageResponse | null {
  const { api } = useLem();
  const [u] = useLoad(() => api.relayUsage(), 'relay-usage');
  return u.state === 'ok' && u.value !== null && relayPools(u.value).length > 0 ? u.value : null;
}

/** The used part of a pool's allowance as a bar, read out as "3.2 of 20 GB". */
export function RelayBar({
  pool,
  usage,
  className,
}: {
  pool: RelayPool;
  usage: RelayPoolUsage;
  className?: string;
}) {
  return (
    <Progress
      value={usage.used}
      max={usage.allowance}
      tone={usedUp(usage) ? 'warning' : 'default'}
      aria-label={`Relay used: ${POOL_LABEL[pool].toLowerCase()}`}
      aria-valuetext={`${gb(usage.used)} of ${gb(usage.allowance)} GB`}
      className={className}
    />
  );
}

/** Each pool's allowance as a sentence and a bar (Settings & security); a
 * warning for a pool used up. */
export function RelayUsage({ usage }: { usage: RelayUsageResponse }) {
  return (
    <div className="flex flex-col gap-4">
      {relayPools(usage).map(([pool, p]) => {
        const { text, exhausted } = relayUsageText(pool, p, usage.resets_at);
        return (
          <div key={pool} className="flex flex-col gap-2" data-testid={`relay-usage-${pool}`}>
            {exhausted ? (
              <Alert variant="warning">{text}</Alert>
            ) : (
              <p className="text-sm text-secondary-foreground">{text}.</p>
            )}
            <RelayBar pool={pool} usage={p} />
          </div>
        );
      })}
      <p className="text-xs text-muted-foreground" data-testid="relay-resets">
        Resets {resetDay(usage.resets_at)}.
      </p>
    </div>
  );
}
