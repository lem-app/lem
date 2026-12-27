// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// WebKit sometimes never commits a navigation whose answer sends COOP, as every page of Lem's does,
// and says nothing (bugs.webkit.org 325840, playwright#42957): the page before stays, and no script of
// the next one has run. The test's own navigation is asked for again, as a person would press reload.

import type { BrowserContext, Page, Response } from '@playwright/test';

const COMMIT_MS = 10_000;
const ASKS = 3;

type Until = NonNullable<Parameters<Page['goto']>[1]>['waitUntil'];

export async function committed(p: Page, ask: (o: { waitUntil: 'commit'; timeout: number }) => Promise<Response | null>, until: Until = 'load'): Promise<Response | null> {
  for (let i = 1; ; i++) {
    try {
      const r = await ask({ waitUntil: 'commit', timeout: COMMIT_MS });
      if (until !== 'commit') await p.waitForLoadState(until);
      return r;
    } catch (e) {
      if (i === ASKS || !(e instanceof Error) || e.name !== 'TimeoutError' || !e.message.includes(`Timeout ${COMMIT_MS}ms`)) throw e;
      // Still under way, it would cancel the next: going back, that one's end is taken for its own.
      await p.evaluate(() => stop());
      console.log(`navigation ${i} never committed, asked again: ${p.url()}`);
    }
  }
}

/** Every page of the context goes and goes back so. A call that sets its own time keeps it. */
export function commitsNavigations(c: BrowserContext): void {
  if (c.browser()?.browserType().name() !== 'webkit') return;
  c.on('page', (p) => {
    const goto = p.goto.bind(p);
    const goBack = p.goBack.bind(p);
    p.goto = (url, o = {}) => (o.timeout === undefined ? committed(p, (by) => goto(url, { ...o, ...by }), o.waitUntil) : goto(url, o));
    p.goBack = (o = {}) => (o.timeout === undefined ? committed(p, (by) => goBack({ ...o, ...by }), o.waitUntil) : goBack(o));
  });
}
