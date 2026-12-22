// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The live agent sessions of every machine, gathered for the dashboard: which connections it takes,
// what goes over them, and that none of it goes to the control plane. What the pages show of it is
// another spec's.

import type { BrowserContext, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, cpSaw, cpState, cpWire, dropSignaling, hostLog, hostSessions, hostSessionsOpen, needle, open, originOf, setHooks, signIn, signOut, tab, type HostSession } from '../lib/rt.ts';
import { openAsViewer } from '../lib/viewer.ts';

const row = (over: Partial<HostSession> = {}): HostSession => ({ terminal: RES.termA.id, title: 'Fix the login', folder: '/home/u/shop', state: 'working', since: 1_700_000_000_000, ...over });

test.afterEach(async () => {
  for (const r of [RES.termA, RES.termB]) await hostSessions(r, 'refuse');
});

const made = async (t0: number) => (await cpState()).connections.filter((c) => c.at >= t0).map((c) => c.resource).sort();
const hidden = (page: Page) => page.frames().filter((f) => f.url().endsWith('/__bb/machine')).length;
const asked = async (t0: number) => (await hostLog('syn')).filter((l) => l.at >= t0 && l['type'] === 'sessions').map((l) => String(l['machine'])).sort();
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

test('with it on, each machine is asked once, over a pane where one is open and else over one hidden connection', async ({ page }) => {
  for (const r of [RES.termA, RES.termB]) await hostSessions(r, [row({ terminal: r.id })]);
  const t0 = await home(page, true);
  await expect.poll(async () => (await hostSessionsOpen()).sort(), { timeout: 30_000 }).toEqual(both);
  await settled(page);
  expect(await made(t0)).toEqual([RES.termA.id, RES.termB.id].sort());
  expect(hidden(page)).toBe(2);
  // No terminal is attached to, and nothing else is opened.
  expect([...new Set((await hostLog('syn')).filter((l) => l.at >= t0).map((l) => l['type']))]).toEqual(['sessions']);

  await open(page, RES.termA);
  await expect.poll(() => hidden(page)).toBe(1);
  await expect.poll(async () => (await hostSessionsOpen()).sort()).toEqual(both);
  await settled(page);
  expect(await made(t0)).toEqual([RES.termA.id, RES.termA.id, RES.termB.id].sort());
  // A page that restores the pane lets it go first, and makes none of its own to that machine.
  const t1 = Date.now();
  await page.reload();
  await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  await expect.poll(async () => (await hostSessionsOpen()).sort(), { timeout: 30_000 }).toEqual(both);
  await settled(page);
  expect(await made(t1)).toEqual([RES.termA.id, RES.termB.id].sort());
  expect(hidden(page)).toBe(1);
});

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
  const quiet = Date.now();
  // wait-ok: what the page says by itself in a while in which nothing happens
  await page.waitForTimeout(6_000);
  const still = await cpWire(quiet);
  const t1 = Date.now();
  for (let i = 0; i < 12; i++) {
    await hostSessions(RES.termA, [row({ title: `${words[2]} ${i}`, state: i % 2 === 0 ? 'blocked' : 'working', since: Date.now() })]);
    await page.waitForTimeout(500);
  }
  const busy = (await cpWire(t1)).filter((w) => w.at < t1 + 6_000);
  expect(busy.map((w) => `${w.kind} ${w.text}`), 'a session that changes makes the page speak to the control plane').toEqual(still.map((w) => `${w.kind} ${w.text}`));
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

type Pcs = { rtPcs?: RTCPeerConnection[] };

/** Before a page loads: every frame keeps its peer connections. blocked: the network lets nothing
 * through but the relay. */
async function keepPcs(context: BrowserContext, blocked = false): Promise<void> {
  await context.addInitScript((blocked) => {
    const w = window as unknown as Pcs & { RTCPeerConnection: typeof RTCPeerConnection };
    const pcs: RTCPeerConnection[] = (w.rtPcs = []);
    w.RTCPeerConnection = class extends w.RTCPeerConnection {
      constructor(c?: RTCConfiguration) {
        super(blocked ? { ...c, iceTransportPolicy: 'relay' } : c);
        pcs.push(this);
      }
    };
  }, blocked);
}

/** Of each connection of the page's frames at path: the servers it has, and what its ICE knows. */
async function icesOf(page: Page, path: string): Promise<{ urls: string[]; secrets: number; relay: number; pairs: number }[]> {
  const all = await Promise.all(
    page.frames().filter((f) => f.url().endsWith(path)).map((f) =>
      f.evaluate(async () => {
        const out = [];
        for (const pc of (window as unknown as Pcs).rtPcs ?? []) {
          if (pc.connectionState === 'closed') continue; // the frame's probe for its certificate
          const servers = pc.getConfiguration().iceServers ?? [];
          const stats = [...((await pc.getStats()) as unknown as Map<string, { type: string; candidateType?: string; state?: string }>).values()];
          out.push({
            urls: servers.flatMap((s) => s.urls),
            secrets: servers.filter((s) => s.username || s.credential).length,
            relay: stats.filter((s) => s.candidateType === 'relay').length,
            pairs: stats.filter((s) => s.type === 'candidate-pair' && s.state === 'succeeded').length,
          });
        }
        return out;
      }),
    ),
  );
  return all.flat();
}
const relayed = async (t0: number) => (await hostLog('relay')).filter((l) => l.at >= t0).length;

// The relay sees when a packet passes and how large it is, and has only so many places for a user.
for (const lies of [false, true])
  test(`a connection nobody asked for has no relay to use, at its start or after a restart${lies ? ', though the control plane hands it one' : ''}`, async ({ page, context }) => {
    await keepPcs(context);
    for (const r of [RES.termA, RES.termB]) await hostSessions(r, [row({ terminal: r.id })]);
    await signIn(page);
    await setHooks(page, ['agent-view', ...(lies ? ['relay-anyway'] : [])]);
    const t0 = Date.now();
    await page.goto(D);
    const beside = await context.newPage();
    await beside.goto(D);
    const four = [...both, ...both].sort();
    await expect.poll(async () => (await hostSessionsOpen()).sort(), { timeout: 60_000 }).toEqual(four);
    const none = async (what: string) => {
      for (const p of [page, beside]) {
        const ices = await icesOf(p, '/__bb/machine');
        expect(ices.length, what).toBe(2);
        for (const i of ices) {
          expect(i, what).toMatchObject({ secrets: 0, relay: 0 });
          expect(i.pairs, what).toBeGreaterThan(0);
          expect(i.urls.filter((u) => !u.startsWith('stun:')), what).toEqual([]);
          expect(i.urls.length, what).toBe(1);
        }
      }
      expect(await relayed(t0), `${what}: places taken at the relay`).toBe(0);
    };
    await none('at the start');
    expect((await cpState()).connections.filter((c) => c.at >= t0).map((c) => c.direct)).toEqual([true, true, true, true]);

    const t1 = Date.now();
    await dropSignaling();
    const again = async () => (await cpState()).restarts.filter((r) => r.at >= t1 && r.outcome === 'restarting').length;
    // One of the two machines restarts what each page has; the other's engine is older and gets a
    // new connection.
    await expect.poll(again, { timeout: 30_000 }).toBe(2);
    await settled(page);
    await expect.poll(async () => (await hostSessionsOpen()).sort(), { timeout: 30_000 }).toEqual(four);
    await none('after a restart');
    expect((await cpState()).connections.filter((c) => c.at >= t1).map((c) => c.direct)).toEqual([true, true]);
    const t2 = Date.now();

    // A pane that was asked for has the relay as ever, which also shows that the count counts.
    await open(page, RES.termA);
    const [pane] = await icesOf(page, '/__bb/term');
    expect(pane?.urls.filter((u) => u.startsWith('turn:')).length).toBe(1);
    await expect.poll(() => relayed(t0)).toBeGreaterThan(0);
    expect((await cpState()).connections.filter((c) => c.at >= t2).map((c) => c.direct)).toEqual([false]);
  });

test('with no direct path nothing is made by the relay for the list, which comes over a pane that is', async ({ page, context }) => {
  test.setTimeout(150_000);
  await keepPcs(context, true);
  await hostSessions(RES.termA, [row()]);
  const t0 = await home(page, true);
  await expect.poll(() => made(t0), { timeout: 30_000 }).toEqual([RES.termA.id, RES.termB.id].sort());
  await expect.poll(() => hidden(page), { timeout: 90_000 }).toBe(0);
  await settled(page);
  expect(await made(t0), 'made again at once, or by the relay').toEqual([RES.termA.id, RES.termB.id].sort());
  expect(await relayed(t0)).toBe(0);
  expect(await asked(t0)).toEqual([]);
  await open(page, RES.termA);
  await expect(tab(page, RES.termA)).toHaveAttribute('data-path', 'relay');
  await expect.poll(hostSessionsOpen).toEqual([RES.termA.machine]);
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
  expect(await asked(t0), 'a machine that refused was asked again').toEqual(both);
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
