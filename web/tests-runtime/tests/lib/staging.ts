// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The dashboard's setting for who draws a terminal, which only a staging deployment has.

import type { Page } from '@playwright/test';
import { D } from './rt.ts';

export const RENDERER_KEY = 'lem.terminal.renderer.v1';

/** The dashboard's page says what a staging deployment's does, before the dashboard reads it. */
export async function asStaging(page: Page) {
  await page.addInitScript((origin) => {
    if (location.origin !== origin) return;
    const seen = new MutationObserver(() => {
      const m = document.querySelector('meta[name="lem-staging"]');
      if (m === null) return;
      seen.disconnect();
      m.setAttribute('content', 'unknown unknown 2026-12-09T10:00:00Z');
    });
    seen.observe(document, { childList: true, subtree: true });
  }, D);
}
