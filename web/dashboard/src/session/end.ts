// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { SESSION_ENDED } from '@/api/signaling';
import type { MeResponse } from '@/api/types';
import type { PageSignIn } from './page';

const HOUR = 60 * 60_000;
// Past the end by this computer's clock, which may be ahead of the server's.
export const LATE_MS = 30_000;

// Asks whether a short session is still there when it may not be: at its end, and as the page is shown
// again. A timer stands still while a computer sleeps.
export function watchEnd(endsAt: number, look: () => void): () => void {
  let timer: ReturnType<typeof setTimeout>;
  const wait = () => {
    const left = endsAt - Date.now();
    timer = setTimeout(
      () => {
        wait();
        if (Date.now() >= endsAt) look();
      },
      left > 0 ? Math.min(left + 1000, HOUR) : LATE_MS,
    );
  };
  const onVisible = () => {
    if (document.visibilityState === 'visible') look();
  };
  wait();
  document.addEventListener('visibilitychange', onVisible);
  return () => {
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', onVisible);
  };
}

interface Page {
  readonly ended: boolean;
  readonly api: Pick<PageSignIn['api'], 'me' | 'onSignedOut'>;
  readonly signaling: Pick<PageSignIn['signaling'], 'onClose'>;
}

/** Finds out that the sign-in of a page is over. */
export class SignInEnd {
  // In a browser that is not trusted, the time by which it is over at the latest, in Unix milliseconds.
  at: number | null = null;
  private reading = 0;
  private unwatch = () => {};

  constructor(
    private readonly page: Page,
    private readonly signingOut: () => boolean,
    private readonly found: { there: (me: MeResponse) => void; over: () => void },
  ) {
    // A look's own answer is no news.
    page.api.onSignedOut = () => void (this.reading === 0 && this.look());
    page.signaling.onClose((code) => {
      if (code === SESSION_ENDED) void this.look();
    });
  }

  follow(at: number | null): void {
    if (at === this.at) return;
    this.stop();
    this.at = at;
    if (at !== null) this.unwatch = watchEnd(at, () => void this.look());
  }

  stop(): void {
    this.unwatch();
  }

  // A step-up in another tab changes the cookie under a request on its way, which is refused too:
  // GET /v1/me tells that from a session that is over.
  async look(): Promise<void> {
    if (this.page.ended) return this.stop();
    if (this.signingOut()) return;
    this.reading++;
    const me = await this.page.api.me().catch(() => undefined);
    this.reading--;
    if (me === undefined || this.page.ended) return;
    if (me !== null) this.found.there(me);
    else if (!this.signingOut()) this.found.over();
  }
}
