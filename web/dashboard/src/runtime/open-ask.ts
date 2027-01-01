// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A web page a program in the user's own terminal asks to have opened (term.js's open stream). No
// press brings it, only the program: so it is held to the address rules again here, whatever the
// frame did, and to a rate, and it always asks. In this page's memory only: an address may hold a
// secret.

import { appHashError, appPathError, openAddress, returnedAddress } from '@lem/runtime/lem-wire.js';
import type { AppPage } from '@/api/types';

export const OPEN_ASKS = Object.freeze({
  // Questions a terminal may put up at once, and then one every so often.
  burst: 3,
  everyMs: 20_000,
  // The questions of all of a machine's terminals.
  machine: 10,
  machineMs: 600_000,
  quietMs: 10_000,
  lastsMs: 600_000,
  // The asks one question may answer: the frame's own bound.
  same: 16,
});

export interface OpenPage {
  // What is shown, and what is opened.
  href: string;
  host: string;
  // The machine's own: an app of it, never this device.
  app?: { port: number; page: AppPage };
  // Where on the machine a sign-in there returns to, which on this device is nothing.
  back?: string;
}

export function openPage(url: string): OpenPage | null {
  const a = openAddress(url);
  if (a === null) return null;
  const u = new URL(a.href);
  if (!a.local) return { href: a.href, host: u.host, ...(a.back === undefined ? {} : { back: a.back }) };
  const port = u.port === '' ? 80 : Number(u.port);
  const path = u.pathname + u.search;
  if (port < 1 || appPathError(path) !== null || (u.hash !== '' && appHashError(u.hash) !== null))
    return null;
  return {
    href: a.href,
    host: u.host,
    app: { port, page: u.hash === '' ? { path } : { path, hash: u.hash } },
  };
}

// host in two, of which the second is never cut short: whose site it is reads from its end. It has room
// for the longest suffix of publicsuffix.org, of seven labels, and the name registered under it.
export function hostEnds(host: string): [start: string, end: string] {
  const labels = host.split('.');
  const end = labels.splice(-8).join('.');
  return [labels.map((l) => `${l}.`).join(''), end];
}

// The address the sign-in ended on, from what the user copied: some browsers leave out the scheme,
// and what follows a # is not for the program. null for one that is not back's.
export function pastedReturn(back: string, text: string): string | null {
  const given = text.trim();
  try {
    const u = new URL(/^https?:\/\//i.test(given) ? given : `http://${given}`);
    u.hash = '';
    return returnedAddress(back, u.href);
  } catch {
    return null;
  }
}

export class OpenRate {
  private readonly terminals = new Map<string, { left: number; at: number; quietTo: number }>();
  private readonly machines = new Map<string, number[]>();

  private of(terminal: string, now: number) {
    const t = this.terminals.get(terminal) ?? { left: OPEN_ASKS.burst, at: now, quietTo: -Infinity };
    const more = Math.floor((now - t.at) / OPEN_ASKS.everyMs);
    const next =
      t.left + more >= OPEN_ASKS.burst
        ? { ...t, left: OPEN_ASKS.burst, at: now }
        : { ...t, left: t.left + more, at: t.at + more * OPEN_ASKS.everyMs };
    this.terminals.set(terminal, next);
    return next;
  }

  // Whether one more question may be put up; counted only when it may.
  take(terminal: string, machine: string, now: number): boolean {
    const t = this.of(terminal, now);
    const shown = (this.machines.get(machine) ?? []).filter((at) => now - at < OPEN_ASKS.machineMs);
    this.machines.set(machine, shown);
    if (now < t.quietTo || t.left < 1 || shown.length >= OPEN_ASKS.machine) return false;
    t.left--;
    shown.push(now);
    return true;
  }

  cancelled(terminal: string, now: number): void {
    this.of(terminal, now).quietTo = now + OPEN_ASKS.quietMs;
  }
}
