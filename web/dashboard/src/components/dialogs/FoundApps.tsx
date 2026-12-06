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
 * Connect an app's "Found on this machine" (app.discover, ADR-0004 §4.4):
 * the loopback ports the machine could serve now, asked once when the
 * dialog opens on a machine and again only on Refresh: never polled, never
 * on a re-render or focus. Each ask is not read-only: the engine sends one
 * request to each of the owner's own local servers for its page title
 * (ADR-0004 §4.4), so asking is the owner's act alone. Picking one
 * fills the port field; connecting it is app.create, with all its checks
 * (another user's program still asks first). An engine that does not do
 * app.discover shows nothing here: the dialog is as before.
 *
 * A title is text a local program chose, and a process name the engine
 * read: both are rendered as React text only, never as markup or a link.
 */

import { ArrowClockwiseIcon, CircleNotchIcon } from '@phosphor-icons/react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { discoverApps, type AppDiscovery, type DiscoveredListener } from '@/api/discover';
import type { MachineSummary } from '@/api/types';
import { useLem } from '@/app-context';
import { Button } from '@/components/ui/button';
import { newerEngineNeeded } from '@/lib/engine-features';
import { cn } from '@/lib/utils';
import { useCompact } from '@/lib/viewport';

type Found =
  | { state: 'hidden' }
  | { state: 'loading' }
  | { state: 'listed'; discovery: AppDiscovery }
  | { state: 'error'; message: string };

/** The owner's own listeners first, then other users', each by port. */
export function ownFirst(ls: readonly DiscoveredListener[]): DiscoveredListener[] {
  return [...ls].sort((a, b) => Number(a.foreign) - Number(b.foreign) || a.port - b.port);
}

/** "Vite App · 5173 · node", "5173 · node", "11434 · another user: ollama". */
export function listenerLine(l: DiscoveredListener): string {
  if (l.foreign) {
    const who = l.user ?? (l.uid !== undefined ? `UID ${l.uid}` : undefined);
    return `${l.port} · another user${who !== undefined ? `: ${who}` : ''}`;
  }
  return [l.title, String(l.port), l.process].filter((s) => s !== undefined && s !== '').join(' · ');
}

/** A name for the app from what was found: the title, else the process
 * name, as a label may hold it (no '#', at most 64 characters). */
export function suggestedName(l: DiscoveredListener): string {
  const s = (l.title ?? l.process ?? '').replaceAll('#', '').trim();
  return Array.from(s).slice(0, 64).join('').trim();
}

export function FoundApps({
  machine,
  picked,
  disabled,
  onPick,
}: {
  machine: MachineSummary;
  /** The port the field holds, to mark its row. */
  picked: number | null;
  disabled?: boolean;
  onPick: (l: DiscoveredListener) => void;
}) {
  const { api, signaling, workspace } = useLem();
  const compact = useCompact();
  const tooOld = newerEngineNeeded('appDiscovery', machine.engine_version) !== null;
  const [found, setFound] = useState<Found>(tooOld ? { state: 'hidden' } : { state: 'loading' });
  const seq = useRef(0);
  const autoAsked = useRef(false);
  const machineId = machine.machine_id;

  const ask = useCallback(() => {
    const n = ++seq.current;
    setFound({ state: 'loading' });
    void discoverApps(api, signaling, machineId, { signal: workspace.signal }).then((out) => {
      if (seq.current !== n) return; // a later request, or another machine
      if (out.kind === 'unsupported') setFound({ state: 'hidden' });
      else if (out.kind === 'error') setFound({ state: 'error', message: out.message });
      else setFound({ state: 'listed', discovery: out.discovery });
    });
  }, [api, signaling, machineId, workspace]);

  // Asked once per open (the dialog keys this by machine), whatever else
  // re-renders it, then only on Refresh; a later request's answer replaces
  // an earlier one's.
  useEffect(() => {
    if (tooOld) {
      seq.current++;
      setFound({ state: 'hidden' });
      return;
    }
    if (autoAsked.current) return;
    autoAsked.current = true;
    ask();
  }, [ask, tooOld]);

  if (found.state === 'hidden') return null;
  const listeners = found.state === 'listed' ? ownFirst(found.discovery.listeners) : [];
  return (
    <section className="flex flex-col gap-1.5" aria-labelledby="found-apps-heading">
      <div className="flex items-center justify-between gap-2">
        <h3 id="found-apps-heading" className="text-sm font-medium">
          Found on this machine
        </h3>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          disabled={disabled || found.state === 'loading'}
          onClick={ask}
          aria-label="Refresh"
        >
          {found.state === 'loading' ? (
            <CircleNotchIcon className="animate-spin" aria-hidden="true" />
          ) : (
            <ArrowClockwiseIcon aria-hidden="true" />
          )}
          {!compact && (found.state === 'loading' ? 'Looking…' : 'Refresh')}
        </Button>
      </div>
      {found.state === 'error' ? (
        <p className="text-xs text-muted-foreground" role="status">
          {found.message}
        </p>
      ) : found.state === 'listed' && listeners.length === 0 ? (
        <p className="text-xs text-muted-foreground" role="status">
          Nothing else is listening on this machine&apos;s loopback right now.
        </p>
      ) : found.state === 'listed' ? (
        <ul
          aria-label="Found on this machine"
          className={cn(
            'flex flex-col overflow-y-auto rounded-lg border border-input bg-surface',
            compact ? 'max-h-36' : 'max-h-52',
          )}
        >
          {listeners.map((l) => (
            <li key={`${l.port}`} className="border-b border-input last:border-b-0">
              <button
                type="button"
                disabled={disabled}
                aria-pressed={picked === l.port}
                onClick={() => onPick(l)}
                className={cn(
                  'flex w-full min-w-0 items-center gap-2 px-3 text-left text-sm hover:bg-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-45',
                  compact ? 'min-h-11 py-2' : 'py-1.5',
                  picked === l.port && 'bg-muted',
                )}
              >
                <span className="min-w-0 flex-1 truncate">{listenerLine(l)}</span>
                {l.foreign && <span className="shrink-0 text-xs text-muted-foreground">asks first</span>}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {found.state === 'listed' && found.discovery.truncated && (
        <p className="text-xs text-muted-foreground">Only 200 ports are shown, your own first.</p>
      )}
      <p className="text-xs text-muted-foreground">
        Lem sends one request to each of your own local servers to read its page title.
      </p>
    </section>
  );
}
