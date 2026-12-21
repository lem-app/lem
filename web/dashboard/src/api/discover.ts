// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The machine's listening ports, as app.discover answers: an operation like any other, so the
// control plane relays a sealed list it cannot read. Titles are a local program's text: render as
// text only.

import { ProblemError, type Api } from './client';
import { appDiscover, OPERATION_TEXT, runOperation, type Operator } from './operations';
import type { Signaling } from './signaling';

export interface DiscoveredListener {
  port: number;
  addr: '127.0.0.1' | '::1';
  foreign: boolean;
  uid?: number;
  user?: string;
  process?: string;
  title?: string;
}

export interface AppDiscovery {
  v: 1;
  listeners: DiscoveredListener[];
  truncated: boolean;
}

export type DiscoverOutcome =
  { kind: 'listed'; discovery: AppDiscovery } | { kind: 'unsupported' } | { kind: 'error'; message: string };

const DISCOVER_TIMEOUT_MS = 20_000;

export async function discoverApps(
  api: Api,
  signaling: Signaling,
  operator: Operator,
  machineId: string,
  { signal, timeoutMs = DISCOVER_TIMEOUT_MS }: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<DiscoverOutcome> {
  try {
    const out = await runOperation(api, signaling, operator, machineId, appDiscover(machineId), undefined, {
      signal,
      // One ask: a list is read again by asking again.
      timing: { timeoutMs, resendMs: timeoutMs, minGapMs: 0 },
    });
    if (!out.ok) {
      if (out.error.code === 'not_found' || out.error.code === 'unsupported') return { kind: 'unsupported' };
      return { kind: 'error', message: out.error.message };
    }
    // Checked against the schema with the rest of the answer.
    if (out.discovery === undefined) return { kind: 'error', message: 'The answer was empty.' };
    return { kind: 'listed', discovery: out.discovery as AppDiscovery };
  } catch (e) {
    if (e instanceof ProblemError) {
      if (e.problem.code === 'not_found' || e.problem.code === 'bad_request') return { kind: 'unsupported' };
      return { kind: 'error', message: e.problem.title };
    }
    if (e instanceof Error && e.message === OPERATION_TEXT.outdated) return { kind: 'unsupported' };
    return { kind: 'error', message: e instanceof Error ? e.message : 'The machine could not be asked.' };
  }
}
