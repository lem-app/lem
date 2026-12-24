// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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
  return () => {
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', onVisible);
  };
}
