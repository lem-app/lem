// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// WebKit sometimes never commits a navigation whose answer sends COOP, as every page of Lem's does,
// and says nothing (bugs.webkit.org 325840 and 327297, playwright#42957): the page before stays, and no
// script of the next one has run. The test's own navigation is asked for again, as a person would press
// reload, but only where the control plane has answered it: one that got no answer is Lem's to explain.
// The run's record of retried tests lists each (retry-reporter.ts).
// Kept identical in e2e/tests/lib and web/tests-runtime/tests/lib.

import { test, type BrowserContext, type Page, type Request, type Response } from '@playwright/test';
import { cpAnswered } from './answered.ts';
import { ASKED_AGAIN } from './retry-reporter.ts';

const COMMIT_MS = 10_000;
const ASKS = 3;

type Until = NonNullable<Parameters<Page['goto']>[1]>['waitUntil'];

export async function committed(p: Page, ask: (o: { waitUntil: 'commit'; timeout: number }) => Promise<Response | null>, until: Until = 'load'): Promise<Response | null> {
  // Of a navigation that was redirected, the address it stands at.
  let at = '';
  const seen = (r: Request) => {
    if (r.isNavigationRequest() && r.frame() === p.mainFrame()) at = r.url().replace(/#.*/, '');
  };
  p.on('request', seen);
  try {
    for (let i = 1; ; i++) {
      const since = Date.now();
      at = '';
      try {
        const r = await ask({ waitUntil: 'commit', timeout: COMMIT_MS });
        if (until !== 'commit') await p.waitForLoadState(until);
        return r;
      } catch (e) {
        if (i === ASKS || !(e instanceof Error) || e.name !== 'TimeoutError' || !e.message.includes(`Timeout ${COMMIT_MS}ms`)) throw e;
        if (!(await cpAnswered(since)).includes(at)) throw e;
        // Still under way, it would cancel the next: going back, that one's end is taken for its own.
        await p.evaluate(() => stop());
        test.info().annotations.push({ type: ASKED_AGAIN, description: `answered, never committed, asked for again: ${at}` });
      }
    }
  } finally {
    p.off('request', seen);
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
