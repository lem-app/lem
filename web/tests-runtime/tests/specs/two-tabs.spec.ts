// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Two tabs on one app share its origin's one worker, which hands each request to a tab's connection
// frame: a request carried by the other tab's connection ends when that tab closes.

import type { BrowserContext, Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, contentFrame, open, pressChrome, reconnect, resourceFrame, signIn, tab } from '../lib/rt.ts';

type Carries = { carried: string[] };

/** Every connection frame keeps the paths the worker handed it. */
async function watch(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    if (location.pathname !== '/__bb/start') return;
    const w = window as unknown as Carries;
    w.carried = [];
    navigator.serviceWorker.addEventListener('message', (e: MessageEvent<{ type?: string; url?: string }>) => {
      const u = new URL(e.data.url ?? location.href);
      if (e.data.type === 'proxy_request') w.carried.push(u.pathname + u.search);
    });
  });
}
const carried = async (p: Page) => (await resourceFrame(p, RES.a1)).evaluate(() => (window as unknown as Carries).carried);

async function openTab(context: BrowserContext): Promise<Page> {
  const p = await context.newPage();
  await signIn(p);
  await open(p, RES.a1);
  await contentFrame(p, RES.a1);
  return p;
}
async function content(p: Page): Promise<Frame> {
  const f = (await resourceFrame(p, RES.a1)).childFrames()[0];
  if (!f) throw new Error('no content frame');
  return f;
}
/** Runs act in the tab's page, and waits for the document it goes to. */
async function leave(p: Page, act: () => void): Promise<void> {
  await (await content(p)).evaluate(() => Object.assign(window, { left: true }));
  await (await content(p)).evaluate(act).catch(() => {});
  await expect
    .poll(async () => (await content(p)).evaluate(() => !('left' in window) && location.href !== 'about:blank' && document.readyState === 'complete').catch(() => false))
    .toBe(true);
}
const link = (p: Page) => leave(p, () => document.getElementById('self')?.click());
const back = (p: Page) => leave(p, () => history.back());

async function nested(p: Page): Promise<Frame> {
  const f = await content(p);
  await f.evaluate(
    () =>
      new Promise((r) => {
        const i = document.createElement('iframe');
        i.onload = r;
        i.src = '/landed?nested';
        document.body.append(i);
      }),
  );
  const n = f.childFrames()[0];
  if (!n) throw new Error('no nested frame');
  return n;
}

/** The tab's connection frame is the one focused last, as a tab just switched to. Playwright keeps
 * every page focused, so the other tab's reads as focused too. */
const focus = async (p: Page) => {
  await p.bringToFront();
  await (await resourceFrame(p, RES.a1)).evaluate(() => window.focus());
};

/** A request of `from`, still unanswered when the other tab closes, is answered in full. */
async function outlives(from: Frame, t1: Page, t2: Page): Promise<void> {
  const answer = from.evaluate(() =>
    fetch('/burst/slow/1?t1').then(
      async (r) => `${r.status} ${await r.text()}`,
      (e: Error) => `failed: ${e.message}`,
    ),
  );
  await expect.poll(async () => [...(await carried(t1)), ...(await carried(t2))]).toContain('/burst/slow/1?t1');
  await t2.close();
  expect(await answer, "tab 1's request, its answer due after tab 2 closed").toBe('200 1');
}

test.beforeEach(({ context }) => watch(context));

const ways: Record<string, (t1: Page) => Promise<Frame>> = {
  'its first document': content,
  'a link': async (t) => (await link(t), content(t)),
  'a reload': async (t) => (await leave(t, () => location.reload()), content(t)),
  'back to the first document': async (t) => (await link(t), await back(t), content(t)),
  'back and forward': async (t) => (await link(t), await back(t), await leave(t, () => history.forward()), content(t)),
  'a page with a strict CSP': async (t) => (await leave(t, () => location.assign('/csp-self')), content(t)),
  'a nested frame': nested,
};
for (const [name, go] of Object.entries(ways)) {
  test(`two tabs on one app, both focused: a request after ${name} outlives the other tab`, async ({ context }) => {
    const t1 = await openTab(context);
    const t2 = await openTab(context);
    const from = await go(t1);
    await focus(t2);
    await outlives(from, t1, t2);
  });
}

test('two tabs on one app that load at once: a request of the one outlives the other', async ({ context }) => {
  const t1 = await context.newPage();
  const t2 = await context.newPage();
  await signIn(t1);
  await signIn(t2);
  await Promise.all([open(t1, RES.a1), open(t2, RES.a1)]);
  await contentFrame(t1, RES.a1);
  await contentFrame(t2, RES.a1);
  // Whichever tab the focus speaks for, the other's request shows a choice by it.
  for (const [t, n] of [[t1, 1], [t2, 2]] as const) await (await content(t)).evaluate(async (n) => void (await fetch(`/whoami?${n}`)), n);
  const asked = async (t: Page) => (await carried(t)).filter((p) => p.startsWith('/whoami'));
  expect([await asked(t1), await asked(t2)]).toEqual([['/whoami?1'], ['/whoami?2']]);
  await focus(t2);
  await outlives(await content(t1), t1, t2);
});

test('two tabs on one app, both focused: a request outlives the other tab after the browser stopped the idle worker', async ({ context, browserName }) => {
  test.skip(browserName !== 'chromium', 'Only Chromium lets a test stop the worker');
  const t1 = await openTab(context);
  const t2 = await openTab(context);
  await focus(t2);
  const cdp = await context.newCDPSession(t1);
  await cdp.send('ServiceWorker.enable');
  await cdp.send('ServiceWorker.stopAllWorkers');
  await outlives(await content(t1), t1, t2);
});

// A slow machine, or a page busy with its own script: past 300 ms the worker stops waiting for the
// frame's word on its connection.
type Late = { late: number };
const answerLate = async (t: Page) =>
  (await resourceFrame(t, RES.a1)).evaluate(() => {
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const post = MessagePort.prototype.postMessage as (this: MessagePort, m: unknown) => void;
    const w = window as unknown as Late;
    w.late = 0;
    MessagePort.prototype.postMessage = function (this: MessagePort, m: { type?: string }) {
      if (m.type !== 'connection_state') return post.call(this, m);
      w.late++;
      setTimeout(() => {
        post.call(this, m);
        w.late--;
      }, 1000);
    };
  });
test('two tabs on one app: a request of a tab whose frame answers the worker late outlives the other', async ({ context }) => {
  const t1 = await openTab(context);
  const t2 = await openTab(context);
  // Tab 1 alone has the focus: only its late answer speaks against it.
  await pressChrome(t2);
  await t1.bringToFront();
  await answerLate(t1);
  // No answer in time has named this document: only the word its preamble had the frame send. The
  // answer to the question its own navigation raised, from before it was there, comes after that.
  await link(t1);
  await expect.poll(async () => (await resourceFrame(t1, RES.a1)).evaluate(() => (window as unknown as Late).late)).toBe(0);
  await outlives(await content(t1), t1, t2);
});

test('two tabs on one app: a page opened in a busy tab while the other still starts is not lost', async ({ context }) => {
  const t1 = await openTab(context);
  const t2 = await context.newPage();
  await t2.addInitScript(() => {
    if (location.pathname === '/__bb/start') window.addEventListener('message', (e) => e.stopImmediatePropagation());
  });
  await signIn(t2);
  await open(t2, RES.a1, { expectOpen: false });
  await focus(t2);
  await answerLate(t1);
  await link(t1);
});

test('two tabs on one app: a tab that reconnects does not wait for one frozen in the background', async ({ context }) => {
  const t1 = await openTab(context);
  // Not openTab: a second sign-in would leave tab 1 one of the session before, with no way to reconnect.
  const t2 = await context.newPage();
  await t2.goto(D);
  await open(t2, RES.a1);
  await contentFrame(t2, RES.a1);
  await (await resourceFrame(t2, RES.a1)).evaluate(() => {
    MessagePort.prototype.postMessage = () => {};
  });
  await t1.bringToFront();
  const page = await content(t1);
  type Asking = { asking: boolean };
  const waits = page.evaluate(async () => {
    const w = window as unknown as Asking;
    const asked: Promise<number>[] = [];
    for (w.asking = true; w.asking; await new Promise((r) => setTimeout(r, 50))) {
      const at = performance.now();
      const wait = () => Math.round(performance.now() - at);
      asked.push(fetch('/whoami').then(wait, wait));
    }
    return Promise.all(asked);
  });
  const status = tab(t1, RES.a1);
  await reconnect(t1, RES.a1);
  await expect(status).not.toHaveAttribute('data-status', 'open');
  await expect(status).toHaveAttribute('data-status', 'open');
  await page.evaluate(() => Object.assign(window, { asking: false }));
  expect((await waits).filter((ms) => ms > 8000), 'requests that waited, in ms').toEqual([]);
});

test('two tabs on one app: a request of a busy tab outlives the other after the browser stopped the idle worker', async ({ context, browserName }) => {
  test.skip(browserName !== 'chromium', 'Only Chromium lets a test stop the worker');
  const t1 = await openTab(context);
  const t2 = await openTab(context);
  await focus(t2);
  await answerLate(t1);
  const cdp = await context.newCDPSession(t1);
  await cdp.send('ServiceWorker.enable');
  await cdp.send('ServiceWorker.stopAllWorkers');
  await outlives(await content(t1), t1, t2);
});

// Going to a page while another tab still loads must not tie the page to that tab.
for (const [name, go] of [
  ['reloads', (t: Page) => leave(t, () => location.reload())],
  ['goes back to its first document', back],
] as const) {
  test(`two tabs on one app: one ${name} while the other loads, and its request outlives the other`, async ({ context }) => {
    const t1 = await openTab(context);
    if (go === back) await link(t1);
    const t2 = await context.newPage();
    type Held = { held: [unknown, MessagePort[]][] | null };
    await t2.addInitScript(() => {
      if (location.pathname !== '/__bb/start') return;
      const w = window as unknown as Held;
      w.held = [];
      navigator.serviceWorker.addEventListener('message', (e: MessageEvent<{ type?: string }>) => {
        if (e.data.type !== 'proxy_request' || w.held === null) return;
        e.stopImmediatePropagation();
        w.held.push([e.data, [...e.ports]]);
      });
    });
    await signIn(t2);
    await open(t2, RES.a1);
    const c2 = await resourceFrame(t2, RES.a1);
    const held = () => c2.evaluate(() => (window as unknown as Held).held?.length);
    await expect.poll(held).toBe(1);
    await pressChrome(t2);
    await t1.bringToFront();
    const gone = go(t1);
    // Tab 1's own navigation may go over tab 2's connection too: released once it went either way.
    const n1 = (await carried(t1)).length;
    await expect.poll(async () => (await carried(t1)).length > n1 || (await held()) === 2 || (await content(t1)).evaluate(() => !('left' in window)).catch(() => false)).toBe(true);
    await c2.evaluate(() => {
      const w = window as unknown as Held;
      const held = w.held ?? [];
      w.held = null;
      for (const [data, ports] of held) navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data, ports }));
    });
    await gone;
    await contentFrame(t2, RES.a1);
    await pressChrome(t2);
    await t1.bringToFront();
    await outlives(await content(t1), t1, t2);
  });
}

// The browser asks for what a page's head names before the page's scripts run.
test('two tabs on one app, both focused: what a page loads first goes over its own connection', async ({ context }) => {
  const t1 = await openTab(context);
  const t2 = await openTab(context);
  await focus(t2);
  for (const n of [1, 2, 3]) {
    await (await content(t1)).evaluate((n) => Object.assign(window, { early: n }), n);
    await leave(t1, () => {
      location.href = `/early?${(window as unknown as { early: number }).early}`;
    });
    await (await content(t1)).waitForFunction(() => (window as unknown as { loaded?: number }).loaded === 3);
  }
  const early = (l: string[]) => l.filter((p) => p.startsWith('/burst/m/'));
  expect(early(await carried(t2)), "tab 2's connection").toEqual([]);
  expect(early(await carried(t1)).length, "tab 1's connection").toBeGreaterThanOrEqual(3);
});
