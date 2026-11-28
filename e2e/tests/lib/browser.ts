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

// Browser-side helpers: open a device, find its frames, read the selected
// ICE path.
//
// The runtime is three frames deep: the top page on lem.test, a connection
// frame on the label origin (at /__bb/start) holding the RTCPeerConnection,
// and a content frame showing the device. Tests act as app script by
// evaluating in the content frame.
//
// To read connection statistics without relying on runtime internals, an
// init script (installed in every frame by Playwright, outside the page's
// CSP) records each RTCPeerConnection the page creates in a private symbol
// on its window. It changes nothing else.

import type { BrowserContext, Frame, Page } from '@playwright/test';
import { LABEL_ORIGIN_RE, deviceURL, type Listener } from './topology.ts';

const PEER_HOOK = `(() => {
  const Orig = window.RTCPeerConnection;
  if (!Orig || window[Symbol.for('lem.e2e.peers')]) return;
  const peers = [];
  Object.defineProperty(window, Symbol.for('lem.e2e.peers'), { value: peers });
  window.RTCPeerConnection = new Proxy(Orig, {
    construct(target, args, newTarget) {
      const pc = Reflect.construct(target, args, newTarget);
      peers.push(pc);
      return pc;
    },
  });
})();`;

export async function installPeerHook(context: BrowserContext): Promise<void> {
  await context.addInitScript({ content: PEER_HOOK });
}

function isLabelFrame(f: Frame): boolean {
  try {
    return LABEL_ORIGIN_RE.test(new URL(f.url()).origin);
  } catch {
    return false;
  }
}

export function connectionFrame(page: Page): Frame | null {
  return page.frames().find((f) => isLabelFrame(f) && new URL(f.url()).pathname.startsWith('/__bb/')) ?? null;
}

export function contentFrame(page: Page): Frame | null {
  return page.frames().find((f) => isLabelFrame(f) && !new URL(f.url()).pathname.startsWith('/__bb/')) ?? null;
}

/**
 * Waits for the content frame to exist and, if `ready` is given, for it to
 * return true when evaluated there.
 */
export async function waitForContent(page: Page, ready: string | null, timeoutMs = 60_000): Promise<Frame> {
  const deadline = Date.now() + timeoutMs;
  let lastErr = '';
  while (Date.now() < deadline) {
    const f = contentFrame(page);
    if (f !== null) {
      try {
        const ok = await f.evaluate((sel: string | null) => {
          if (document.readyState === 'loading') return false;
          return sel === null || document.querySelector(sel) !== null;
        }, ready);
        if (ok) return f;
      } catch (e) {
        lastErr = String(e);
      }
    }
    await page.waitForTimeout(250);
  }
  const frames = page.frames().map((f) => f.url());
  throw new Error(`content frame not ready after ${timeoutMs} ms (${lastErr}); frames: ${frames.join(', ')}`);
}

/** Opens a proxied app and waits until the test app's page is in the content frame. */
export async function openApp(page: Page, l: Listener, opts: { relay?: boolean; path?: string } = {}): Promise<Frame> {
  await page.goto(deviceURL(l, opts), { waitUntil: 'load' });
  return waitForContent(page, '#app');
}

/** Opens a shell listener and waits for its content frame. */
export async function openShell(page: Page, l: Listener, opts: { relay?: boolean } = {}): Promise<Frame> {
  await page.goto(deviceURL(l, opts), { waitUntil: 'load' });
  return waitForContent(page, null);
}

export interface SelectedPath {
  localType: string | null;
  remoteType: string | null;
  localAddress: string | null;
  protocol: string | null;
}

/** The candidate pair the page's peer connection selected, from getStats(). */
export async function selectedPath(page: Page, timeoutMs = 15_000): Promise<SelectedPath> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    for (const f of page.frames()) {
      let r: SelectedPath | null = null;
      try {
        r = await f.evaluate(async () => {
          const peers = (window as unknown as Record<symbol, RTCPeerConnection[] | undefined>)[
            Symbol.for('lem.e2e.peers')
          ];
          for (const pc of peers ?? []) {
            if (pc.connectionState !== 'connected') continue;
            const stats = await pc.getStats();
            const byId = new Map<string, Record<string, unknown>>();
            stats.forEach((s: Record<string, unknown>) => byId.set(String(s.id), s));
            let pair: Record<string, unknown> | undefined;
            for (const s of byId.values()) {
              if (s.type === 'transport' && typeof s.selectedCandidatePairId === 'string') {
                pair = byId.get(s.selectedCandidatePairId);
              }
            }
            if (pair === undefined) {
              for (const s of byId.values()) {
                if (
                  s.type === 'candidate-pair' &&
                  s.state === 'succeeded' &&
                  (s.nominated === true || s.selected === true)
                ) {
                  pair = s;
                }
              }
            }
            if (pair === undefined) continue;
            const lc = byId.get(String(pair.localCandidateId));
            const rc = byId.get(String(pair.remoteCandidateId));
            const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
            return {
              localType: str(lc?.candidateType),
              remoteType: str(rc?.candidateType),
              localAddress: str(lc?.address) ?? str(lc?.ip),
              protocol: str(lc?.protocol),
            };
          }
          return null;
        });
      } catch {
        // frame navigating, or not ours
      }
      if (r !== null) return r;
    }
    if (Date.now() > deadline) throw new Error('no connected peer connection with a selected candidate pair');
    await page.waitForTimeout(250);
  }
}
