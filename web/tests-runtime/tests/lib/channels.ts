// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import type { Page } from '@playwright/test';
import { originOf, type Res } from './rt.ts';

/**
 * How many channels the browser has lost under a resource since the next load of the page.
 * Chromium at times takes an open channel back to connecting for good: nothing can be sent on it,
 * so the frame ends that connection and the pane asks for another.
 */
export async function lostChannels(page: Page): Promise<(r: Res) => Promise<number>> {
  const lost: string[] = [];
  await page.exposeBinding('__lostChannel', ({ frame }) => void lost.push(new URL(frame.url()).origin));
  await page.addInitScript(() => {
    if (window === top) return;
    const close = RTCDataChannel.prototype.close;
    RTCDataChannel.prototype.close = function () {
      if (this.readyState === 'connecting') void (window as unknown as { __lostChannel: () => Promise<void> }).__lostChannel();
      close.call(this);
    };
  });
  return async (r) => {
    const origin = await originOf(r);
    return lost.filter((o) => o === origin).length;
  };
}
