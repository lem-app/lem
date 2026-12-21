// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A terminal's link to its own machine (term.js localLink): the frame says only a port, a path and a
// fragment.
// The dashboard decides the rest: an app of that machine with that port opens; none, and it asks
// before it makes one. The text of a link is a program's, so making an app is never its choice.

import type { AppItem, AppPage, FrameLink } from '@/api/types';
import type { InventoryEntry } from '@/lib/inventory';

export const LINK_RATE_MS = 1000;

// The frame sends a link only right after the user's press in it, and a press there gives it the
// keys: so its iframe is this page's active element and the page has the focus. Anything else is
// not the user's press, and is dropped.
export function linkTaken(f: {
  kind: 'terminal' | 'app';
  guest: boolean;
  el: Element;
  doc: Pick<Document, 'activeElement' | 'hasFocus'>;
}): boolean {
  if (f.guest) return false;
  return linkPressed(f);
}

// The same press, by a guest's frame too: a guest is told where the link leads, and is given nothing.
export function linkPressed(f: {
  kind: 'terminal' | 'app';
  el: Element;
  doc: Pick<Document, 'activeElement' | 'hasFocus'>;
}): boolean {
  if (f.kind !== 'terminal') return false;
  return f.doc.hasFocus() && f.doc.activeElement === f.el;
}

// One a second per frame: every one received counts.
export class LinkRate {
  private last = -Infinity;

  take(now: number): boolean {
    if (now - this.last < LINK_RATE_MS) return false;
    this.last = now;
    return true;
  }
}

export function appOnPort(
  apps: readonly InventoryEntry<AppItem>[],
  machineId: string,
  port: number,
): AppItem | undefined {
  return apps.find((e) => e.machine.machine_id === machineId && e.item.upstream.port === port)?.item;
}

// The page a link names, when it names more than the app's front page: its path (/ when it has
// none) and fragment. Undefined for a bare port, which opens as ever.
export function linkPage(m: Pick<FrameLink, 'path' | 'hash'>): AppPage | undefined {
  if (m.path === undefined && m.hash === undefined) return undefined;
  return { path: m.path ?? '/', ...(m.hash === undefined ? {} : { hash: m.hash }) };
}

// The whole address the app is asked for, as the link named it on the machine.
export function linkAddress(port: number, page: AppPage | undefined): string {
  return `localhost:${port}${page?.path ?? '/'}${page?.hash ?? ''}`;
}

// For one at the machine itself: the link as it was, on this device.
export function hereHref(port: number, page: AppPage | undefined): string {
  return `http://${linkAddress(port, page)}`;
}
