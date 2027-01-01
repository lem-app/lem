// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A page that was away while its connection and its signaling socket died: no frame of it says that it
// could not connect, as it is already connecting again. Where nothing will be tried again, it says so.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, activateFrame, closeConnections, contentFrame, cpState, dropSignaling, hostLog, open, resourceFrame, setGlobalHooks, signIn, splitOpen, workspace } from '../lib/rt.ts';
import { agent, layoutButton, says, terminal, units } from '../lib/agent.ts';
import { live, shellAt, tabRt } from '../lib/tab-shell.ts';

test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => {
    const w = window as unknown as { __pcs: RTCPeerConnection[] };
    w.__pcs = [];
    window.RTCPeerConnection = new Proxy(window.RTCPeerConnection, {
      construct(PC, args: [RTCConfiguration?]) {
        const pc = new PC(...args);
        w.__pcs.push(pc);
        return pc;
      },
    });
  });
});

const visibility = (page: Page, v: 'hidden' | 'visible') =>
  page.evaluate((v) => {
    Object.defineProperty(document, 'visibilityState', { value: v, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  }, v);

const network = (page: Page, on: boolean) =>
  page.evaluate((on) => {
    Object.defineProperty(navigator, 'onLine', { value: on, configurable: true });
    window.dispatchEvent(new Event(on ? 'online' : 'offline'));
  }, on);

/** The browser gives the frame's connection up, as it does once a phone is unlocked. */
const pathDied = (f: Frame) =>
  f.evaluate(() => {
    const pc = (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs.find((p) => p.connectionState === 'connected');
    if (pc === undefined) throw new Error('no connection');
    Object.defineProperty(pc, 'connectionState', { value: 'failed' });
    // Firefox gives its handler no event made by a page.
    pc.onconnectionstatechange?.(new Event('connectionstatechange'));
  });

/** What the page says of the connection at each change of it, so in every frame too, also where a busy
 * machine paints none for a while; a run of the same is one. */
async function watch(page: Page): Promise<() => Promise<string[]>> {
  await page.evaluate(() => {
    const w = window as unknown as { __said: string[] };
    w.__said = [];
    const look = () => {
      const card = [...document.querySelectorAll('button')].find((b) => /^(Try again|Reconnect)$/.test(b.textContent?.trim() ?? '') && b.checkVisibility());
      const now = card?.parentElement?.textContent ?? document.querySelector('[data-testid^="tab-"][data-status]')?.getAttribute('data-status') ?? '';
      if (w.__said.at(-1) !== now) w.__said.push(now);
    };
    look();
    new MutationObserver(look).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  });
  return () => page.evaluate(() => (window as unknown as { __said: string[] }).__said);
}

/** Away, and back to a dead socket and a dead path. */
async function comesBack(page: Page, f: Frame, drop: () => Promise<unknown>): Promise<void> {
  const said = await watch(page);
  await visibility(page, 'hidden');
  await drop();
  await pathDied(f);
  await visibility(page, 'visible');
  await expect.poll(said, { timeout: 30_000 }).toEqual(['open', 'connecting', 'open']);
}

for (const [name, r] of [['a terminal', RES.termA], ['an app', RES.a1]] as const)
  test(`${name} in a pane comes back without a word of failure`, async ({ page }) => {
    await signIn(page);
    await open(page, r);
    await comesBack(page, await resourceFrame(page, r), dropSignaling);
  });

test('the Agent view comes back without a word of failure, its conversation still there', async ({ page }) => {
  await agent.on();
  try {
    await agent.session();
    await agent.say(says('a', 'The build is green.'));
    const f = await terminal(page);
    await layoutButton(f, 'Agent').click();
    await expect(units(f)).toHaveText(['The build is green.']);
    await comesBack(page, f, dropSignaling);
    await expect(units(f)).toHaveText(['The build is green.']);
  } finally {
    await agent.off();
  }
});

test('a terminal in a tab of its own comes back without a word of failure', async ({ page, context }) => {
  await setGlobalHooks(['own-tab', 'lem-shell']);
  try {
    await tabRt('reset');
    await signIn(page);
    const p = await shellAt(context, RES.termA);
    await live(p);
    const f = p.frames().find((x) => x.url().endsWith('/__bb/term'));
    if (f === undefined) throw new Error('no frame');
    await comesBack(p, f, () => tabRt('drop-signaling'));
  } finally {
    await setGlobalHooks([]);
  }
});

test('this device is offline: it says so, and connects by itself once it is back', async ({ page }) => {
  await signIn(page);
  await open(page, RES.termA);
  const f = await resourceFrame(page, RES.termA);
  await page.route('**/v1/**', (r) => r.abort());
  await network(page, false);
  await dropSignaling();
  await pathDied(f);
  const card = workspace(page).getByText('This device is offline: it connects once the device is back.');
  await expect(card).toBeVisible();
  await page.unroute('**/v1/**');
  await network(page, true);
  await expect(card).toHaveCount(0);
  await expect(page.locator('[data-testid^="tab-"][data-status]').first()).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
});

test('live connections outlast a list that says their machine is offline: keys arrive, a WebSocket stays open', async ({ page }) => {
  await signIn(page);
  await open(page, RES.a1);
  const c = await contentFrame(page, RES.a1);
  await c.evaluate(async () => {
    const ws = new WebSocket(`wss://${location.host}/ws`, ['chat.v1']);
    (window as unknown as { __ws: WebSocket }).__ws = ws;
    await new Promise((r) => (ws.onopen = r));
  });
  await splitOpen(page, RES.a1, RES.termA);
  const f = await resourceFrame(page, RES.termA);
  let offline = true;
  let told = 0;
  await page.route(/\/v1\/machines(\?|$)/, async (r) => {
    const res = await r.fetch();
    const j = (await res.json()) as { machines: { online: boolean }[] };
    if (offline) for (const m of j.machines) m.online = false;
    await r.fulfill({ response: res, json: j });
    told++;
  });
  const made = (await cpState()).connections.length;
  const kept = async () => (await hostLog('restarts')).filter((l) => l.phase === 'established').length;
  const before = await kept();
  await visibility(page, 'hidden');
  await visibility(page, 'visible');
  await expect.poll(() => told).toBeGreaterThan(0);
  offline = false;
  await activateFrame(page, f);
  const t0 = Date.now();
  // Typed on while the host is asked, and after.
  let typed = '';
  await expect(async () => {
    typed += 'k';
    await page.keyboard.type('k');
    expect(await kept()).toBe(before + 2);
  }).toPass({ timeout: 20_000, intervals: [100] });
  await page.keyboard.type('end');
  const got = async () => (await hostLog('stdin')).filter((l) => l.at >= t0).map((l) => String(l.data)).join('');
  await expect.poll(got).toBe(`${typed}end`);
  expect((await cpState()).connections.length).toBe(made);
  expect(await c.evaluate(() => (window as unknown as { __ws: WebSocket }).__ws.readyState)).toBe(1);
});

test('connecting again fails, and nothing is to be tried after it: it says so, with Try again', async ({ page }) => {
  await signIn(page);
  await open(page, RES.termA);
  await page.route('**/v1/connections', (r) => r.abort());
  await closeConnections(page);
  const card = workspace(page).getByRole('paragraph').filter({ hasText: "Couldn't connect" });
  await expect(card).toBeVisible();
  await page.unroute('**/v1/connections');
  await workspace(page).getByRole('button', { name: 'Try again' }).click();
  await expect(card).toHaveCount(0);
});
