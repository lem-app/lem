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

// What the tests know about the topology in e2e/compose.yaml: names,
// addresses, and the listeners the agents start. A listener's URL is read
// from its log in the shared /logs volume.

import { readFileSync } from 'node:fs';

export const CONTROL_HOST = 'lem.test';
export const CONTROL = `https://${CONTROL_HOST}`;
export const TURN_SECRET = 'e2e-turn-secret';

/** Container addresses, as fixed in compose.yaml. */
export const IP = {
  dns: '172.30.231.2',
  nginx: '172.30.231.10',
  control: '172.30.231.11',
  coturn: '172.30.231.12',
  testapp: '172.30.231.13',
  agentA: '172.30.231.21',
  agentB: '172.30.231.22',
  agentUntrusted: '172.30.231.23',
  connector: '172.30.231.24',
  playwright: '172.30.231.30',
} as const;

/** Every name the topology's DNS answers. Anything else is outside it. */
export function isTopologyName(name: string): boolean {
  const n = name.toLowerCase().replace(/\.$/, '');
  return (
    n === CONTROL_HOST ||
    n.endsWith('.' + CONTROL_HOST) ||
    n === 'evil.test' ||
    n === 'turn.test' ||
    n === 'app.local' ||
    n === 'secret.local'
  );
}

/** A label origin: the 16-character base32 label the runtime derives, under lem.test. */
export const LABEL_ORIGIN_RE = /^https:\/\/[a-z2-7]{16}\.lem\.test$/;

export type ListenerName =
  | 'agent-a-shell'
  | 'agent-a-app'
  | 'agent-b-shell'
  | 'agent-b-app'
  | 'agent-b-multi'
  | 'agent-b-victim'
  | 'agent-untrusted-shell';

/** Listeners that must be registered before any test runs. */
export const TRUSTED_LISTENERS: readonly ListenerName[] = [
  'agent-a-shell',
  'agent-a-app',
  'agent-b-shell',
  'agent-b-app',
  'agent-b-multi',
  'agent-b-victim',
];

export interface Listener {
  name: ListenerName;
  /** The URL the listener printed: https://lem.test/<uid>#<code>[!flags] */
  url: string;
  uid: string;
  code: string;
  log: string;
}

export function listenerLog(name: ListenerName): string {
  try {
    return readFileSync(`/logs/${name}.log`, 'utf8');
  } catch {
    return '';
  }
}

export function parseListener(name: ListenerName, log: string): Listener | null {
  const m = /^URL: (https:\/\/[^/\s]+\/([A-Za-z0-9_-]+)#([A-Za-z0-9_-]+)\S*)$/m.exec(log);
  if (m === null || m[1] === undefined || m[2] === undefined || m[3] === undefined) return null;
  return { name, url: m[1], uid: m[2], code: m[3], log };
}

/**
 * Whether the listener has registered: the agent prints "Ready" on stderr
 * after the server acknowledges its registration (signaling/client.go).
 */
export function listenerReady(name: ListenerName): boolean {
  const log = listenerLog(name);
  return parseListener(name, log) !== null && /^Ready$/m.test(log);
}

export function listener(name: ListenerName): Listener {
  const l = parseListener(name, listenerLog(name));
  if (l === null) throw new Error(`listener ${name}: no URL in /logs/${name}.log`);
  return l;
}

/**
 * The URL to open a listener in the browser: its device URL, optionally with
 * relay forced (the runtime's `!relay` flag) and a device path.
 */
export function deviceURL(l: Listener, opts: { relay?: boolean; path?: string } = {}): string {
  let u = `${CONTROL}/${l.uid}#${l.code}`;
  if (opts.relay === true) u += '!relay';
  if (opts.path !== undefined) u += opts.path;
  return u;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
