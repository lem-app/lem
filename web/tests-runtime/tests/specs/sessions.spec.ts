// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The live agent sessions of every machine, gathered for the dashboard: which connections it takes,
// what goes over them, and that none of it goes to the control plane. What the pages show of it is
// another spec's.

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, cpSaw, cpState, cpWire, hostLog, hostSessions, hostSessionsOpen, needle, open, originOf, setHooks, signIn, signOut, tab, type HostSession } from '../lib/rt.ts';
import { openAsViewer } from '../lib/viewer.ts';

const row = (over: Partial<HostSession> = {}): HostSession => ({ terminal: RES.termA.id, title: 'Fix the login', folder: '/home/u/shop', state: 'working', since: 1_700_000_000_000, ...over });

test.afterEach(async () => {
  for (const r of [RES.termA, RES.termB]) await hostSessions(r, 'refuse');
});

/** The connections made, but for the one more try by the relay that each may have where it found no direct path. */
async function made(t0: number): Promise<string[]> {
  const since = (await cpState()).connections.filter((c) => c.at >= t0);
  const direct = new Set(since.filter((c) => c.transport !== 'relay').map((c) => c.cid));
  return since.filter((c) => !(c.transport === 'relay' && c.replaces !== null && direct.delete(c.replaces))).map((c) => c.resource).sort();
}
/** The list let go, and asked for again, for a pane that only the relay could carry. */
const again = async (t0: number) => ((await cpState()).connections.some((c) => c.at >= t0 && c.resource === RES.termA.id && c.transport === 'relay') ? [RES.termB.machine] : []);
const hidden = (page: Page) => page.frames().filter((f) => f.url().endsWith('/__bb/machine')).length;
// The engine here does not know `panes`: every ask comes with it first, is refused, and comes again without.
const asks = async (t0: number, panes?: 'every') => (await hostLog('syn')).filter((l) => l.at >= t0 && l['type'] === 'sessions' && l['panes'] === panes);
const asked = async (t0: number, panes?: 'every') => (await asks(t0, panes)).map((l) => String(l['machine'])).sort();
const both = [RES.termA.machine, RES.termB.machine].sort();

/** Signed in with the Agent view on or off, on Home, from a fresh page load. */
async function home(page: Page, on: boolean): Promise<number> {
  await signIn(page);
  await setHooks(page, on ? ['agent-view'] : []);
  const t0 = Date.now();
  await page.goto(D);
  return t0;
}

// Long enough for what a page does by itself after its start, and for a second round of it.
async function settled(page: Page): Promise<void> {
  await page.waitForTimeout(8_000); // wait-ok: that nothing more is made or asked has no event to wait for
}

test('with the Agent view off a page makes the connections of its panes and no other', async ({ page }) => {
  for (const r of [RES.termA, RES.termB]) await hostSessions(r, [row({ terminal: r.id })]);
  const t0 = await home(page, false);
  await settled(page);
  expect(await made(t0)).toEqual([]);
  await open(page, RES.termA);
  const t1 = Date.now();
  await page.reload();
  await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  await settled(page);
  expect(await made(t1)).toEqual([RES.termA.id]);
  expect(hidden(page)).toBe(0);
  expect(await asked(t0)).toEqual([]);
});

test('with it on, each machine is asked once, over one hidden connection', async ({ page }) => {
  for (const r of [RES.termA, RES.termB]) await hostSessions(r, [row({ terminal: r.id })]);
  const t0 = await home(page, true);
  await expect.poll(async () => (await hostSessionsOpen()).sort(), { timeout: 30_000 }).toEqual(both);
  await settled(page);
  expect(await made(t0)).toEqual(both);
  expect(await asked(t0)).toEqual(both);
  expect(hidden(page)).toBe(2);
  // No terminal is attached to, and nothing else is opened.
  expect([...new Set((await hostLog('syn')).filter((l) => l.at >= t0).map((l) => l['type']))]).toEqual(['sessions']);
});

test('a pane that opens carries the list of its machine from then on', async ({ page }) => {
  for (const r of [RES.termA, RES.termB]) await hostSessions(r, [row({ terminal: r.id })]);
  const t0 = await home(page, true);
  await expect.poll(async () => (await hostSessionsOpen()).sort(), { timeout: 30_000 }).toEqual(both);
  await open(page, RES.termA);
  await expect.poll(() => hidden(page)).toBe(1);
  await expect.poll(async () => (await hostSessionsOpen()).sort(), { timeout: 30_000 }).toEqual(both);
  await settled(page);
  const all = [...both, ...(await again(t0))];
  expect(await made(t0)).toEqual([RES.termA.id, ...all].sort());
  expect(await asked(t0)).toEqual([RES.termA.machine, ...all].sort());
});

test('a page that restores a pane makes no other connection to its machine', async ({ page }) => {
  for (const r of [RES.termA, RES.termB]) await hostSessions(r, [row({ terminal: r.id })]);
  await home(page, false);
  await open(page, RES.termA);
  await setHooks(page, ['agent-view']);
  const t0 = Date.now();
  await page.reload();
  await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  await expect.poll(async () => (await hostSessionsOpen()).sort(), { timeout: 30_000 }).toEqual(both);
  await settled(page);
  expect(await made(t0)).toEqual([RES.termA.id, RES.termB.machine, ...(await again(t0))].sort());
  const over = (await asks(t0)).map((l) => String(l['cid']));
  expect(over, 'a connection was asked twice').toEqual([...new Set(over)]);
  expect([...new Set(await asked(t0))]).toEqual(both);
  expect(hidden(page)).toBe(1);
});

test('a machine with an older engine is listed once a pane of it is open, and is asked for nothing before', async ({ page }) => {
  for (const r of [RES.termA, RES.termB]) await hostSessions(r, [row({ terminal: r.id, title: `On ${r.machine}` })]);
  await signIn(page);
  await setHooks(page, ['agent-view', `engine:${RES.termA.machine}:lem-0.3.1`]);
  const t0 = Date.now();
  await page.goto(D);
  const sidebar = page.getByRole('complementary');
  await expect(sidebar.getByText(`On ${RES.termB.machine}`)).toBeVisible({ timeout: 30_000 });
  await settled(page);
  expect(await made(t0)).toEqual([RES.termB.machine]);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await open(page, RES.termA);
  await expect(sidebar.getByText(`On ${RES.termA.machine}`)).toBeVisible();
});

// Planted: the first connection lost as soon as it is made, as Chromium loses one at times.
test('a machine whose first connection is lost is listed seconds later', async ({ page }) => {
  for (const r of [RES.termA, RES.termB]) await hostSessions(r, [row({ terminal: r.id, title: `On ${r.machine}` })]);
  await signIn(page);
  await setHooks(page, ['agent-view']);
  let lost: string | null = null;
  await page.routeWebSocket(/\/v1\/signaling(\?user=[^&]*)?$/, (ws) => {
    const cp = ws.connectToServer();
    cp.onMessage((raw) => {
      const m = JSON.parse(String(raw)) as { type: string; cid?: string };
      ws.send(raw);
      if (m.type !== 'connection.established' || m.cid === undefined || lost !== null) return;
      lost = m.cid;
      ws.send(JSON.stringify({ ...m, type: 'connection.closed', reason: 'peer' }));
    });
  });
  const t0 = Date.now();
  await page.goto(D);
  const sidebar = page.getByRole('complementary');
  await expect.poll(() => lost, { timeout: 30_000 }).not.toBeNull();
  await expect.poll(async () => (await made(t0)).length, { timeout: 15_000 }).toBe(3);
  await expect.poll(async () => (await hostSessionsOpen()).sort(), { timeout: 15_000 }).toEqual(both);
  for (const r of [RES.termA, RES.termB]) await expect(sidebar.getByText(`On ${r.machine}`)).toBeVisible();
});

// Planted: no list is ever given, as past the control plane's limits, by an older engine, for a machine
// that is gone, and by a control plane that does not answer.
for (const [status, code, wait] of [
  [429, 'rate_limited', '60'],
  [429, 'rate_limited', undefined],
  [409, 'engine_outdated', undefined],
  [404, 'not_found', undefined],
  [0, 'no answer', undefined],
] as const)
  test(`lists refused (${code}${wait === undefined ? '' : `, for ${wait} s`}) hold up no pane, are not asked for again, and alert nobody`, async ({ page }) => {
    const lists: string[] = [];
    const panes: { at: number; resource: string }[] = [];
    await page.route(`${D}/v1/connections`, (route) => {
      const body = route.request().postDataJSON() as { machine_id: string; resource?: string; sessions?: true };
      if (body.resource !== undefined) {
        panes.push({ at: Date.now(), resource: body.resource });
        return route.fallback();
      }
      lists.push(body.machine_id);
      if (status === 0) return;
      const headers: Record<string, string> = wait === undefined ? {} : { 'Retry-After': wait };
      return route.fulfill({ status, headers, contentType: 'application/problem+json', body: JSON.stringify({ type: 'about:blank', title: code, status, code }) });
    });
    await home(page, true);
    await expect.poll(() => [...lists].sort(), { timeout: 30_000 }).toEqual(both);
    expect(panes, 'a list was asked for as a terminal').toEqual([]);
    const pressed = Date.now();
    await open(page, RES.termA);
    await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
    expect(panes.map((p) => p.resource)).toEqual([RES.termA.id]);
    // Less than the queue's wait after a refusal, which a pane's own refusal still earns.
    expect((panes[0]?.at ?? Infinity) - pressed).toBeLessThan(5_000);
    await settled(page);
    expect(lists).toHaveLength(2);
    await expect(page.getByRole('alert')).toHaveCount(0);
  });

/** What the browser told the control plane from t1 on, but for the heartbeat its signaling sends every
 * 25 s from its start, which is after t0: one that comes sooner than that is not the clock's. */
async function saidUnprompted(t0: number, t1: number): Promise<string[]> {
  const told = (await cpWire(t0)).filter((w) => w.kind !== 'host');
  const beat = (w: { kind: string; text: string }) => w.kind === 'ws' && /^\{"v":1,"id":"[0-9A-Z]{26}","type":"heartbeat","ts":\d+\}$/.test(w.text);
  let last = Infinity;
  const said: string[] = [];
  for (const w of told) {
    const due = beat(w) && w.at - last > 24_000;
    if (w.at >= t1 && !due) said.push(`${w.kind} ${w.text}`);
    if (beat(w) || (w.kind === 'upgrade' && w.text.includes('/v1/signaling'))) last = w.at;
  }
  return said;
}

// Planted: titles and folders that no other traffic carries by chance, and a session that changes
// all the time.
test('nothing of a session, nor that one changed, reaches the control plane or stays in the browser', async ({ page }) => {
  const words = [needle(), needle(), needle()];
  await page.addInitScript(() => {
    const w = window as Window & { rtSaid?: string[] };
    w.rtSaid = [];
    if (window === window.top) window.addEventListener('message', (e) => w.rtSaid?.push(JSON.stringify(e.data)));
  });
  const t0 = await home(page, true);
  await hostSessions(RES.termA, [row({ title: words[0] ?? '', folder: `/${words[1]}` })]);
  await page.goto(D);
  await expect.poll(async () => (await hostSessionsOpen()).length, { timeout: 30_000 }).toBeGreaterThan(0);
  await settled(page);
  const t1 = Date.now();
  for (let i = 0; i < 12; i++) {
    await hostSessions(RES.termA, [row({ title: `${words[2]} ${i}`, state: i % 2 === 0 ? 'blocked' : 'working', since: Date.now() })]);
    await page.waitForTimeout(500);
  }
  expect(await saidUnprompted(t0, t1), 'a session that changes makes the page speak to the control plane').toEqual([]);
  const said = await page.evaluate(() => (window as Window & { rtSaid?: string[] }).rtSaid?.join('\n') ?? '');
  for (const w of words) expect(said, 'precondition: the dashboard was told of it').toContain(w);
  expect(await cpSaw(t0, words)).toEqual([]);
  const kept = await page.evaluate(async () => {
    const all = [location.href, document.title, JSON.stringify({ ...localStorage }), JSON.stringify({ ...sessionStorage }), JSON.stringify(history.state)];
    for (const { name } of await indexedDB.databases()) {
      const db = await new Promise<IDBDatabase>((ok, no) => {
        const r = indexedDB.open(name ?? '');
        r.onsuccess = () => ok(r.result);
        r.onerror = () => no(r.error);
      });
      for (const s of db.objectStoreNames)
        all.push(await new Promise<string>((ok) => {
          const r = db.transaction(s).objectStore(s).getAll();
          r.onsuccess = () => ok(JSON.stringify(r.result));
          r.onerror = () => ok('');
        }));
      db.close();
    }
    return all.join('\n');
  });
  for (const w of words) expect(kept).not.toContain(w);
});

test('a machine with no direct path is listed with nothing of it open', async ({ page, context }) => {
  // The network lets nothing through but the relay.
  await context.addInitScript(() => {
    const w = window as unknown as { RTCPeerConnection: typeof RTCPeerConnection };
    w.RTCPeerConnection = class extends w.RTCPeerConnection {
      constructor(c?: RTCConfiguration) {
        super({ ...c, iceTransportPolicy: 'relay' });
      }
    };
  });
  for (const r of [RES.termA, RES.termB]) await hostSessions(r, [row({ terminal: r.id })]);
  await home(page, true);
  await expect.poll(async () => (await hostSessionsOpen()).sort(), { timeout: 60_000 }).toEqual(both);
  expect(hidden(page)).toBe(2);
});

test('a machine that gives no list, or stops, is let go of alone', async ({ page }) => {
  await hostSessions(RES.termA, [row()]);
  await hostSessions(RES.termB, [row({ terminal: RES.termB.id })]);
  const t0 = await home(page, true);
  await expect.poll(async () => (await hostSessionsOpen()).sort(), { timeout: 30_000 }).toEqual(both);
  await hostSessions(RES.termA, 'refuse');
  await expect.poll(() => hidden(page)).toBe(1);
  await settled(page);
  expect(await hostSessionsOpen()).toEqual([RES.termB.machine]);
  for (const panes of [undefined, 'every'] as const) expect(await asked(t0, panes), 'a machine that refused was asked again').toEqual(both);
});

// Planted: an engine that sends what is no list.
test('a machine that sends what is no list is let go of, and the page goes on', async ({ page }) => {
  await hostSessions(RES.termA, { raw: `{"sessions":[{"terminal":"${RES.termA.id}"` });
  await hostSessions(RES.termB, { raw: '<script>alert(1)</script>\n' });
  await home(page, true);
  await expect.poll(async () => (await asked(0)).length, { timeout: 30_000 }).toBeGreaterThan(1);
  await expect.poll(() => hidden(page)).toBe(1);
  await open(page, RES.termB);
});

// Planted: the question put to a viewer's frame all the same, past the dashboard's own rule.
test("a viewer's frame asks its machine nothing", async ({ page }) => {
  await hostSessions(RES.termA, [row()]);
  const t0 = Date.now();
  await openAsViewer(page);
  const origin = await originOf(RES.termA);
  await page.evaluate((to) => {
    for (const f of document.querySelectorAll('iframe')) f.contentWindow?.postMessage({ v: 1, t: 'sessions_ask', on: true }, to);
  }, origin);
  await settled(page);
  expect((await hostLog('syn')).filter((l) => l.at >= t0 && l['type'] === 'terminal').length, 'precondition: the viewer has the terminal').toBeGreaterThan(0);
  expect(await asked(t0)).toEqual([]);
});

test('sign-out takes every connection down', async ({ page }) => {
  for (const r of [RES.termA, RES.termB]) await hostSessions(r, [row({ terminal: r.id })]);
  await home(page, true);
  await expect.poll(async () => (await hostSessionsOpen()).sort(), { timeout: 30_000 }).toEqual(both);
  await signOut(page);
  await expect.poll(() => hidden(page)).toBe(0);
  await expect.poll(hostSessionsOpen, { timeout: 30_000 }).toEqual([]);
});
