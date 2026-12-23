// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import type { Signaling } from '@/api/signaling';

const HOUR = 60 * 60_000;
// Past the end by this computer's clock, which may be ahead of the server's.
export const LATE_MS = 30_000;
const SIGNED_OUT = 4001;

// Asks whether a short session is still there when it may not be: at its end, as the page is shown
// again, and as the server closes its socket. A timer stands still while a computer sleeps.
export function watchEnd(
  endsAt: number,
  look: () => void,
  signaling: Pick<Signaling, 'onClose'>,
): () => void {
  let timer: ReturnType<typeof setTimeout>;
  const wait = () => {
    const left = endsAt - Date.now();
    timer = setTimeout(
      () => {
        if (Date.now() >= endsAt) look();
        wait();
      },
      left > 0 ? Math.min(left + 1000, HOUR) : LATE_MS,
    );
  };
  const onVisible = () => {
    if (document.visibilityState === 'visible') look();
  };
  wait();
  document.addEventListener('visibilitychange', onVisible);
  const off = signaling.onClose((code) => {
    if (code === SIGNED_OUT) look();
  });
  return () => {
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', onVisible);
    off();
  };
}
