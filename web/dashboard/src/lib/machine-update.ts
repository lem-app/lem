// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The machine decides: the dashboard asks it to update to the release the control plane offers,
// and learns the result from the version the machine reports once its engine is back. A
// machine whose installer fails rolls back and comes back on its old version, which the
// dashboard cannot tell from one still updating until the wait runs out.

import { useCallback, useSyncExternalStore } from 'react';
import type { Api } from '@/api/client';
import { machineUpdate, runOperation, TURN_MS, type Operator } from '@/api/operations';
import type { Signaling } from '@/api/signaling';
import { engineHas } from '@/lib/engine-features';
import { compareVersions, engineStanding, parseVersion } from '@/lib/engine-version';
import type { MachineSummary } from '@/api/types';

export type UpdateState =
  | { phase: 'starting'; to: string }
  | { phase: 'updating'; to: string }
  | { phase: 'done'; to: string }
  | { phase: 'failed'; to: string; message: string };

export interface UpdateTiming {
  pollMs: number;
  // Downloading, verifying, restarting and the installer's health check, with room.
  timeoutMs: number;
}

export const UPDATE_TIMING: UpdateTiming = { pollMs: 5_000, timeoutMs: 5 * 60_000 };

// Whether the dashboard can ask this machine to update to latest: its engine takes
// machine.update, and latest is newer than what it runs.
export function canUpdate(m: MachineSummary, latest: string | undefined): boolean {
  return (
    m.status === 'active' &&
    engineHas('selfUpdate', m.engine_version) &&
    engineStanding(m.engine_version, latest) === 'behind'
  );
}

function reached(engine: string | undefined, to: string): boolean {
  const a = parseVersion(engine);
  const b = parseVersion(to);
  return a !== null && b !== null && compareVersions(a, b) >= 0;
}

export interface UpdateDeps {
  api: Pick<Api, 'machines' | 'createOperation' | 'createSecret'>;
  signaling: Signaling;
  operator: Operator;
  // Read once the machine reports the new version, so every view shows it.
  reload: () => Promise<void>;
  timing?: UpdateTiming;
}

const failText = (alias: string) => `Run lem update on ${alias} to see why.`;

export class UpdateStore {
  private map = new Map<string, UpdateState>();
  private readonly listeners = new Set<() => void>();

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  get = (machineId: string): UpdateState | undefined => this.map.get(machineId);

  private set(machineId: string, s: UpdateState | null): void {
    const next = new Map(this.map);
    if (s === null) next.delete(machineId);
    else next.set(machineId, s);
    this.map = next;
    for (const fn of this.listeners) fn();
  }

  clear(machineId: string): void {
    this.set(machineId, null);
  }

  async start(deps: UpdateDeps, m: MachineSummary, to: string): Promise<void> {
    const id = m.machine_id;
    const busy = this.map.get(id);
    if (busy !== undefined && (busy.phase === 'starting' || busy.phase === 'updating')) return;
    const timing = deps.timing ?? UPDATE_TIMING;
    this.set(id, { phase: 'starting', to });
    try {
      const out = await runOperation(
        deps.api as Api,
        deps.signaling,
        deps.operator,
        id,
        machineUpdate(id, to),
        undefined,
        { turnMs: TURN_MS },
      );
      if (!out.ok) {
        // The engine's own words; where it could not start the update, the machine can say more.
        const more = out.error.code === 'unavailable' || out.error.code === 'internal';
        this.set(id, {
          phase: 'failed',
          to,
          message: more ? `${out.error.message} ${failText(m.alias)}` : out.error.message,
        });
        return;
      }
    } catch (e) {
      this.set(id, {
        phase: 'failed',
        to,
        message:
          e instanceof Error && e.message !== ''
            ? `${capital(e.message.replace(/\.$/, ''))}.`
            : 'The update did not start.',
      });
      return;
    }
    this.set(id, { phase: 'updating', to });
    const deadline = Date.now() + timing.timeoutMs;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, timing.pollMs));
      let now: MachineSummary | undefined;
      try {
        now = (await deps.api.machines()).machines.find((x) => x.machine_id === id);
      } catch {
        continue; // a blip: read again
      }
      if (now !== undefined && now.online && reached(now.engine_version, to)) {
        this.set(id, { phase: 'done', to });
        void deps.reload();
        return;
      }
    }
    this.set(id, {
      phase: 'failed',
      to,
      message: `The update to ${to} did not finish. ${failText(m.alias)}`,
    });
    void deps.reload();
  }
}

function capital(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export const updates = new UpdateStore();

export function useMachineUpdate(machineId: string): UpdateState | undefined {
  return useSyncExternalStore(
    updates.subscribe,
    useCallback(() => updates.get(machineId), [machineId]),
  );
}
