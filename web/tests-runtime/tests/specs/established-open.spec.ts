// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A connection the control plane says is established whose frame never
// says open: its data channel never reaches the frame, the frame's getStats
// never answers, or its "open" never reaches the dashboard. Each is planted
// on the first attempt only; the dashboard's relay fallback (connection.ts,
// 11) replaces it and the tab opens.

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, cpState, open, signIn } from '../lib/rt.ts';

const T = RES.termA;

type Stall = 'no-datachannel' | 'getstats-hangs' | 'open-dropped';

async function plant(page: Page, stall: Stall): Promise<void> {
  await page.context().addInitScript((s: Stall) => {
    if (s === 'open-dropped') {
      if (window !== window.top) return;
      let dropped = false;
      addEventListener('message', (e: MessageEvent) => {
        const d = e.data as { t?: unknown; s?: unknown } | null;
        if (!dropped && d !== null && typeof d === 'object' && d.t === 'state' && d.s === 'open') {
          dropped = true;
          e.stopImmediatePropagation();
        }
      }, true);
      return;
    }
    if (window === window.top) return;
    const P = window.RTCPeerConnection;
    let first = true;
    window.RTCPeerConnection = class extends P {
      constructor(c?: RTCConfiguration) {
        super(c);
        // The connection's own, not the throwaway that reads the fingerprint.
        if (!first || c?.iceServers === undefined) return;
        first = false;
        if (s === 'no-datachannel') Object.defineProperty(this, 'ondatachannel', { set() {}, get: () => null });
        else {
          // A browser whose stats alone name the path.
          Object.defineProperty(this, 'sctp', { get: () => null });
          this.getStats = () => new Promise<RTCStatsReport>(() => {});
        }
      }
    };
  }, stall);
}

for (const stall of ['no-datachannel', 'getstats-hangs', 'open-dropped'] as const) {
  test(`established but never open (${stall}): the relay replaces it and the tab opens`, async ({ page }) => {
    const t0 = Date.now();
    await plant(page, stall);
    await signIn(page);
    await open(page, T);
    const made = (await cpState()).connections.filter((c) => c.at >= t0 && c.resource === T.id);
    expect(made.map((c) => c.transport), 'the first attempt, then its relay fallback').toEqual(['auto', 'relay']);
  });
}
