// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// ICE restart end to end. Machine c sits behind its router, out of the browser's reach, so its
// terminal is always relayed. `cut c` drops every flow open at that moment between c and coturn
// (new flows pass) and leaves the control channel up; `outage c` lets nothing through.
// A lane of its own: restarts mint relay credentials and allocations that the relay specs'
// accounting must not see.

import { test, expect } from '../lib/fixtures.ts';
import {
  LOGS,
  MACHINES,
  PROVIDERS,
  activateFrame,
  closeTab,
  ask,
  createTerminal,
  log,
  machineId,
  machines,
  open,
  permitRequests,
  reconnectsLeft,
  relayIdle,
  relayOnly,
  resourceFrame,
  signIn,
  tab,
  typeIn,
  tapSignaling,
  watchSignaling,
  D,
  workspace,
  type Res,
  type Signal,
} from '../lib/lem.ts';
import type { Frame, Page } from '@playwright/test';
import { rmSync, writeFileSync } from 'node:fs';

const ENGINE_LOG = 'c-engine.log';

async function onlineC(page: Page): Promise<string> {
  await expect
    .poll(async () => (await machines(page)).some((x) => x.alias === MACHINES.c && x.status === 'active' && x.online), {
      timeout: 120_000,
      message: 'machine c online',
    })
    .toBe(true);
  return machineId(page, 'c');
}

// The page has connections of its own beside its panes', for the sessions of each machine.
const madeFor = new Map<string, string>();
test.beforeEach(({ page }) => {
  madeFor.clear();
  page.on('response', async (r) => {
    if (r.request().method() !== 'POST' || r.url() !== `${D}/v1/connections` || !r.ok()) return;
    const { resource } = r.request().postDataJSON() as { resource: string };
    madeFor.set(((await r.json()) as { cid: string }).cid, resource);
  });
});
const isOf = (s: Signal, t: Res) => s.cid !== undefined && madeFor.get(s.cid) === t.id;

function lastEstablished(sig: Signal[], t: Res): string {
  const m = sig.filter((s) => s.dir === 'in' && s.type === 'connection.established' && isOf(s, t)).at(-1);
  if (m?.cid === undefined) throw new Error('no connection.established yet');
  return m.cid;
}

const after = (sig: Signal[], from: number, cid?: string) => sig.slice(from).filter((s) => cid === undefined || s.cid === cid);

async function signal(sig: Signal[], from: number, dir: Signal['dir'], type: string, cid: string, timeout: number): Promise<number> {
  await expect
    .poll(() => sig.findIndex((s, i) => i >= from && s.dir === dir && s.type === type && s.cid === cid), {
      timeout,
      message: `${dir === 'in' ? 'the page got' : 'the page sent'} ${type} for ${cid}`,
    })
    .toBeGreaterThanOrEqual(0);
  return sig.findIndex((s, i) => i >= from && s.dir === dir && s.type === type && s.cid === cid);
}

const engineSince = (at: number) => log(ENGINE_LOG).slice(at);

async function terminalOnC(page: Page, relay: boolean, path: 'relay' | 'direct' = 'relay'): Promise<{ t: Res; f: Frame; mark: string; pid: string }> {
  const m = await onlineC(page);
  let t: Res;
  if (relay) {
    t = await createTerminal(page, m, undefined, { wait: false });
    await relayOnly(page, t);
    await expect(tab(page, t)).toHaveAttribute('data-status', 'open', { timeout: 45_000 });
  } else {
    t = await createTerminal(page, m);
  }
  await expect(tab(page, t)).toHaveAttribute('data-path', path);
  const f = await resourceFrame(page, t);
  const mark = `cut${Date.now() % 1000000}`;
  await typeIn(page, f, `export CUT=${mark}-$$; echo pid-$CUT\r`, new RegExp(`pid-${mark}-\\d+`));
  const pid = new RegExp(`pid-${mark}-(\\d+)`).exec(await f.locator('.lem-test-rows').innerText())?.[1];
  if (pid === undefined) throw new Error('the shell printed no PID');
  return { t, f, mark, pid };
}

async function keys(page: Page, f: Frame, text: string): Promise<void> {
  await activateFrame(page, f);
  await expect
    .poll(
      async () => {
        await f.locator('.xterm').click();
        return f.evaluate(() => document.hasFocus() && document.activeElement?.classList.contains('xterm-helper-textarea') === true);
      },
      { timeout: 15_000, intervals: [100, 250, 500], message: 'the terminal frame to take the focus' },
    )
    .toBe(true);
  // One key at a time, so that each is a message of its own on the data
  // channel: their order on arrival is the order of the messages.
  await page.keyboard.type(text, { delay: 25 });
}

const rows = (f: Frame) => f.locator('.lem-test-rows').innerText();

let evidence: Signal[] = [];

async function watch(page: Page): Promise<Signal[]> {
  evidence = await watchSignaling(page);
  return evidence;
}

// Runs even when a timeout abandoned a `finally`, so the next test or retry starts with c's
// path whole.
test.afterEach(async ({ page }, testInfo) => {
  if (testInfo.status !== testInfo.expectedStatus) {
    await ask('dump control meter').catch(() => {});
    for (const name of [ENGINE_LOG, 'b-engine.log', 'coturn.log', 'control-meter.log']) {
      await testInfo.attach(name, { body: log(name), contentType: 'text/plain' });
    }
    const lines = evidence.map((s) => `${new Date(s.at).toISOString()} ${s.dir} ${s.type} ${s.cid ?? ''} ${s.candidate ?? ''}`);
    await testInfo.attach('signaling.txt', { body: lines.join('\n'), contentType: 'text/plain' });
    console.log(
      `EVIDENCE ${testInfo.title} (repeat ${testInfo.repeatEachIndex}): signaling, engine, coturn, control plane and meter logs attached; the page was at ${page.url()}`,
    );
  }
  evidence = [];
  await ask('uncut c');
  await ask('nodirect c');
});

for (const relay of [false, true]) {
  const mode = relay ? 'relay only' : "'auto'";
  test(`the path to a machine behind NAT is cut both ways (${mode}): the same connection comes back by an ICE restart, with the keys typed during the cut, in order`, async ({
    page,
  }) => {
    test.setTimeout(240_000);
    const sig = await watch(page);
    await signIn(page);
    await relayIdle(page);
    const { t, f, mark, pid } = await terminalOnC(page, relay);
    const cid = lastEstablished(sig, t);
    // Relay only from the connection dialog was a reconnect already.
    const left = await reconnectsLeft(page, t);
    const permits = permitRequests(page, [t]);
    const from = sig.length;
    const at = log(ENGINE_LOG).length;

    await ask('cut c');
    const cutAt = Date.now();
    try {
      const seq = 'seq-0123456789abcdefghij';
      await keys(page, f, `echo ${seq}-$CUT\r`);
      expect(await rows(f), 'precondition: the cut leaves no path').not.toContain(`${seq}-${mark}-${pid}`);
      await expect
        .poll(() => engineSince(at), { timeout: 20_000, message: "the engine's ICE to go disconnected" })
        .toContain(`connection ${cid}: ice disconnected`);
      const seenAt = Date.now();
      const asked = await signal(sig, from, 'out', 'connection.restart', cid, 20_000);
      const taken = await signal(sig, asked, 'in', 'connection.restarting', cid, 10_000);
      const done = await signal(sig, taken, 'in', 'connection.established', cid, 20_000);
      console.log(
        `MEASURE cut (${mode}): engine ICE disconnected ${seenAt - cutAt} ms after the cut; restart asked +${(sig[asked]?.at ?? 0) - cutAt} ms, ` +
          `taken +${(sig[taken]?.at ?? 0) - cutAt} ms, established +${(sig[done]?.at ?? 0) - cutAt} ms`,
      );
      await expect(f.locator('.lem-test-rows')).toContainText(`${seq}-${mark}-${pid}`, { timeout: 20_000 });
      await typeIn(page, f, 'echo after-$CUT\r', `after-${mark}-${pid}`);
      expect(await rows(f), 'the screen from before the cut is still there').toContain(`pid-${mark}-${pid}`);
      await expect(tab(page, t)).toHaveAttribute('data-status', 'open');
      await expect(tab(page, t)).toHaveAttribute('data-path', 'relay');

      expect(permits, 'no permit was asked for').toEqual([]);
      expect(
        after(sig, from).filter((s) => s.dir === 'out' && s.type === 'connection.open' && isOf(s, t)),
        'no new connection was opened',
      ).toEqual([]);
      expect(lastEstablished(sig, t), 'the connection established is the one from before the cut').toBe(cid);
      const engine = engineSince(at);
      expect(engine).toContain(`connection ${cid}: restart done`);
      expect(engine, 'the engine ended nothing').not.toContain(`connection ${cid}: ended`);
      expect(await reconnectsLeft(page, t), 'no reconnect spent').toBe(left);

      if (relay) {
        // An empty candidate marks the end of candidates.
        const round = after(sig, taken, cid).filter((s) => s.type === 'connection.ice' && s.candidate !== undefined && s.candidate !== '');
        const fromEngine = round.filter((s) => s.dir === 'in');
        const fromPage = round.filter((s) => s.dir === 'out');
        expect(fromEngine.length, "precondition: the engine's restart sent candidates").toBeGreaterThan(0);
        for (const s of round) {
          expect(s.candidate, `a relay-only restart's candidate (${s.dir}) is not a relay candidate`).toMatch(/ typ relay( |$)/);
        }
        console.log(`MEASURE cut (relay only): the restart's candidates, ${fromEngine.length} from the engine and ${fromPage.length} from the page, all relay`);
        expect(engine, 'the restarted pair is not relayed on the engine').toMatch(
          new RegExp(`connection ${cid}: restart done: pair relay/relay`),
        );
      }
    } finally {
      await ask('uncut c');
    }
  });
}

// The cut leaves the control channel up, so the control plane can still end the connection on
// the engine.
test('the session ends during a cut: the connection ends on the engine, no restart takes it back, nothing typed in the cut reaches the shell', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const sig = await watch(page);
  await signIn(page);
  await relayIdle(page);
  const { t, f, mark, pid } = await terminalOnC(page, false);
  const cid = lastEstablished(sig, t);
  const permits = permitRequests(page, [t]);
  const from = sig.length;
  const at = log(ENGINE_LOG).length;

  await ask('cut c');
  try {
    const lost = 'lost-in-the-cut';
    await keys(page, f, `echo ${lost}-$CUT\r`);
    expect(await page.evaluate(async () => (await fetch('/auth/logout', { method: 'POST' })).status)).toBe(204);
    await expect
      .poll(() => engineSince(at), { timeout: 20_000, message: 'the engine kept the connection after the session ended' })
      .toContain(`connection ${cid}: ended (revoked)`);
    const signInLink = page.getByRole('link', { name: PROVIDERS.idp });
    await expect(signInLink, 'the page went to the sign-in screen').toBeVisible({ timeout: 20_000 });
    const opened = page.locator('[data-testid^="tab-"][data-status="open"]');
    for (const until = Date.now() + 5000; Date.now() < until; ) {
      expect(await opened.count(), 'a terminal is open after the session ended').toBe(0);
      expect(await signInLink.isVisible(), 'the page left the sign-in screen').toBe(true);
      // wait-ok: one look could fall between two states.
      await page.waitForTimeout(100);
    }
    // wait-ok: the assertion is that no restart is taken; 15 s is long enough for ICE to go
    // disconnected and a restart to be asked and done.
    await page.waitForTimeout(15_000);
    expect(
      after(sig, from, cid).filter((s) => s.dir === 'in' && (s.type === 'connection.restarting' || s.type === 'connection.established')),
      'a restart was taken after the session ended',
    ).toEqual([]);
    expect(engineSince(at), 'the engine restarted a connection whose session ended').not.toContain(`connection ${cid}: restart begun`);
    expect(permits, 'a permit was asked for after the session ended').toEqual([]);
  } finally {
    await ask('uncut c');
  }

  await signIn(page);
  await open(page, t);
  const g = await resourceFrame(page, t);
  await typeIn(page, g, 'echo back-$CUT\r', `back-${mark}-${pid}`);
  // Positive control: the reattached screen shows the old output, so the absence below is read
  // where the keys would show.
  expect(await rows(g), 'the reattached screen shows the output from before the cut').toContain(`pid-${mark}-${pid}`);
  expect(await rows(g), 'keys typed during the cut reached the shell after the session ended').not.toContain('lost-in-the-cut');
});

// A restart must be established within 10 s of its acceptance; an outage outlasts that.
test('an outage no restart can bridge: the page falls back to a new connection to the same shell', async ({ page }) => {
  test.setTimeout(300_000);
  const sig = await watch(page);
  await signIn(page);
  await relayIdle(page);
  const { t, mark, pid } = await terminalOnC(page, true);
  const cid = lastEstablished(sig, t);
  const left = await reconnectsLeft(page, t);
  const permits = permitRequests(page, [t]);
  const from = sig.length;
  const at = log(ENGINE_LOG).length;

  await ask('outage c');
  const cutAt = Date.now();
  try {
    const asked = await signal(sig, from, 'out', 'connection.restart', cid, 20_000);
    await expect.poll(() => permits.length, { timeout: 30_000, message: 'the page fell back to a new connection' }).toBeGreaterThanOrEqual(1);
    console.log(`MEASURE outage: restart asked +${(sig[asked]?.at ?? 0) - cutAt} ms, the fallback's permit +${(permits[0] ?? 0) - cutAt} ms`);
  } finally {
    await ask('uncut c');
  }
  await expect(tab(page, t)).toHaveAttribute('data-status', 'open', { timeout: 90_000 });
  const now = lastEstablished(sig, t);
  expect(now, 'a new connection').not.toBe(cid);
  await typeIn(page, await resourceFrame(page, t), 'echo after-$CUT\r', `after-${mark}-${pid}`);
  // The permit count is not fixed: an attempt that began gathering inside the outage can fail
  // and be retried. The dashboard caps them; what matters is that one reconnect was spent.
  console.log(`MEASURE outage: ${permits.length} permit(s) for the fallback`);
  expect(await reconnectsLeft(page, t), 'the fallback spent a reconnect').toBeLessThan(left);
  expect(engineSince(at), 'the old connection ended on the engine').toMatch(new RegExp(`connection ${cid}: (ended|restart refused)`));
});


async function terminalOnB(page: Page, m: string, tag: string): Promise<{ t: Res; f: Frame; mark: string; pid: string }> {
  await expect
    .poll(async () => (await machines(page)).some((x) => x.machine_id === m && x.online), { timeout: 120_000, message: 'machine b online' })
    .toBe(true);
  const t = await createTerminal(page, m);
  const f = await resourceFrame(page, t);
  const mark = `${tag}${Date.now() % 1000000}`;
  await typeIn(page, f, `export OLD=${mark}-$$; echo pid-$OLD\r`, new RegExp(`pid-${mark}-\\d+`));
  const pid = new RegExp(`pid-${mark}-(\\d+)`).exec(await rows(f))?.[1];
  if (pid === undefined) throw new Error('the shell printed no PID');
  return { t, f, mark, pid };
}

// After the machine's engine restarts, the pane comes back to the same terminal: on its own, or
// asked again as a person would when it gave up while the machine was away.
async function openAgain(page: Page, t: Res): Promise<void> {
  const again = workspace(page).getByRole('button', { name: 'Try again', exact: true });
  await expect
    .poll(
      async () => {
        if (await again.isVisible()) await again.click();
        return tab(page, t).getAttribute('data-status');
      },
      { timeout: 120_000, message: 'the terminal open again' },
    )
    .toBe('open');
}

// Puts machine b on another engine for the duration of `body`, then back on this checkout's.
async function onEngineB(page: Page, m: string, name: string, line: string, body: () => Promise<void>): Promise<void> {
  const flag = `${LOGS}/b-engine-${name}`;
  const at = log('b-engine.log').length;
  writeFileSync(flag, '');
  await ask('restart b-engine');
  try {
    await expect.poll(() => log('b-engine.log').slice(at), { timeout: 60_000, message: `machine b on ${line}` }).toContain(line);
    await expect
      .poll(async () => (await machines(page)).some((x) => x.machine_id === m && x.online), { timeout: 120_000, message: 'machine b online again' })
      .toBe(true);
    await body();
  } finally {
    rmSync(flag, { force: true });
    await ask('restart b-engine');
  }
}

async function blip(page: Page, tap: { drop(): void; release(): void }): Promise<void> {
  tap.drop();
  // wait-ok: the cut itself: signaling stays down for a second, as a network blip does.
  await page.waitForTimeout(1000);
  tap.release();
}

// lem-proto3 offers control versions 1 to 3. The first block is the control: the same blip on
// version 5 restarts, so the engine's version is the only difference.
test('an engine below the restart version (lem-proto3): the restart is refused and the page reconnects to the same shell', async ({ page }) => {
  test.setTimeout(300_000);
  const tap = await tapSignaling(page);
  evidence = tap.seen;
  const sig = tap.seen;
  await signIn(page);
  const m = await machineId(page, 'b');

  {
    const { t } = await terminalOnB(page, m, 'v5');
    const cid = lastEstablished(sig, t);
    const permits = permitRequests(page, [t]);
    const from = sig.length;
    await blip(page, tap);
    const asked = await signal(sig, from, 'out', 'connection.restart', cid, 30_000);
    const taken = await signal(sig, asked, 'in', 'connection.restarting', cid, 10_000);
    await signal(sig, taken, 'in', 'connection.established', cid, 20_000);
    expect(permits, 'precondition: on version 5 the blip is bridged by a restart').toEqual([]);
    await closeTab(page, t);
  }

  // Made on this checkout's engine: one below the sealed version runs no operation a page seals.
  // Its shell lives in the terminal holder, which outlives the engine.
  const { t, mark, pid } = await terminalOnB(page, m, 'v3');
  await onEngineB(page, m, 'proto3', 'lem-proto3 (control versions 1 to 3)', async () => {
    await openAgain(page, t);
    await typeIn(page, await resourceFrame(page, t), 'echo again-$OLD\r', `again-${mark}-${pid}`);
    const cid = lastEstablished(sig, t);
    const left = await reconnectsLeft(page, t);
    const permits = permitRequests(page, [t]);
    const from = sig.length;
    const at = log('b-engine.log').length;

    await blip(page, tap);
    const asked = await signal(sig, from, 'out', 'connection.restart', cid, 30_000);
    await signal(sig, asked, 'in', 'connection.error', cid, 10_000);
    expect(
      after(sig, asked, cid).filter((s) => s.dir === 'in' && s.type === 'connection.restarting'),
      'an engine below version 5 got a restart',
    ).toEqual([]);
    await expect.poll(() => permits.length, { timeout: 30_000, message: 'the page fell back to a new connection' }).toBeGreaterThanOrEqual(1);
    await expect(tab(page, t)).toHaveAttribute('data-status', 'open', { timeout: 60_000 });
    expect(lastEstablished(sig, t), 'a new connection').not.toBe(cid);
    await typeIn(page, await resourceFrame(page, t), 'echo after-$OLD\r', `after-${mark}-${pid}`);
    expect(permits, 'one new connection').toHaveLength(1);
    expect(await reconnectsLeft(page, t), 'the fallback spent one reconnect').toBe(left - 1);
    expect(log('b-engine.log').slice(at), 'lem-proto3 was never sent a restart').not.toContain(`connection ${cid}: restart`);
  });
});

// v0.2.3, the release machines ran before operations were sealed (control versions 1 to 7), built
// from its published source. Signing in is all a browser needs to reach it: it admits the
// connection on the control plane's permit, as it always did. The dashboard offers it Update,
// and the request reaches the engine's own update rule in the clear: past its permit check, it
// answers as a build by hand does, which is the proof the request was its to judge.
test('a machine on v0.2.3: its terminal opens after sign-in alone, and Update reaches its update rule', async ({ page }) => {
  test.setTimeout(300_000);
  const tap = await tapSignaling(page);
  evidence = tap.seen;
  const sig = tap.seen;
  await signIn(page);
  const m = await machineId(page, 'b');
  const { t, mark, pid } = await terminalOnB(page, m, 'v023');
  await onEngineB(page, m, 'v023', 'lem v0.2.3 (control versions 1 to 7)', async () => {
    const from = sig.length;
    await openAgain(page, t);
    expect(after(sig, from).some((s) => s.dir === 'in' && s.type === 'connection.established'), 'connected to v0.2.3').toBe(true);
    await typeIn(page, await resourceFrame(page, t), 'echo on-v023-$OLD\r', `on-v023-${mark}-${pid}`);

    await expect
      .poll(async () => (await machines(page)).find((x) => x.machine_id === m)?.engine_version, { timeout: 60_000 })
      .toBe('lem-0.2.3');
    // A fresh load: the page's list of machines is read when it loads, not on each hello.
    await page.goto(`${D}/machines/${m}`);
    const ops: number[] = [];
    page.on('response', (r) => {
      if (r.request().method() === 'POST' && new URL(r.url()).pathname === '/v1/operations') ops.push(r.status());
    });
    await page.getByRole('button', { name: 'Update', exact: true }).first().click();
    const dialog = page.getByRole('dialog', { name: /^Update / });
    await dialog.getByRole('button', { name: /^Update to v?0\.3\.0$/ }).click();
    await expect(page.getByText(/Update to v?0\.3\.0 failed: This engine is a development build, which updates only by hand\./)).toBeVisible({
      timeout: 60_000,
    });
    expect(ops.at(-1), 'the control plane relayed the update').toBe(202);
  });
});

async function bridged(page: Page, sig: Signal[], t: Res, f: Frame, mark: string, pid: string, cid: string, how: string, label: string): Promise<{ from: number; taken: number }> {
  const from = sig.length;
  await ask(how);
  const cutAt = Date.now();
  const seq = 'seq-0123456789abcdefghij';
  await keys(page, f, `echo ${seq}-$CUT\r`);
  expect(await rows(f), 'precondition: no path is left').not.toContain(`${seq}-${mark}-${pid}`);
  const asked = await signal(sig, from, 'out', 'connection.restart', cid, 30_000);
  const taken = await signal(sig, asked, 'in', 'connection.restarting', cid, 10_000);
  const done = await signal(sig, taken, 'in', 'connection.established', cid, 30_000);
  console.log(
    `MEASURE ${label}: restart asked +${(sig[asked]?.at ?? 0) - cutAt} ms, taken +${(sig[taken]?.at ?? 0) - cutAt} ms, established +${(sig[done]?.at ?? 0) - cutAt} ms`,
  );
  await expect(f.locator('.lem-test-rows')).toContainText(`${seq}-${mark}-${pid}`, { timeout: 20_000 });
  await typeIn(page, f, 'echo after-$CUT\r', `after-${mark}-${pid}`);
  expect(lastEstablished(sig, t), 'the connection established is the one from before').toBe(cid);
  expect(
    after(sig, from).filter((s) => s.dir === 'out' && s.type === 'connection.open' && isOf(s, t)),
    'no new connection was opened',
  ).toEqual([]);
  return { from, taken };
}

// `direct c` lets c's router pass a peer-to-peer path, so 'auto' runs on a direct pair. The
// restart's new sockets are new flows, which the cut lets through.
test("a direct path to a machine is cut ('auto'): the same connection comes back by an ICE restart, with the keys in order", async ({ page }) => {
  test.setTimeout(240_000);
  const sig = await watch(page);
  await signIn(page);
  // No relayIdle: nothing here counts allocations.
  await ask('direct c');
  try {
    const { t, f, mark, pid } = await terminalOnC(page, false, 'direct');
    const cid = lastEstablished(sig, t);
    expect(log(ENGINE_LOG), 'precondition: the engine runs it on a pair without a relay').toMatch(
      new RegExp(`connection ${cid}: established: pair (host|srflx|prflx)/(host|srflx|prflx)\\n`),
    );
    const left = await reconnectsLeft(page, t);
    const permits = permitRequests(page, [t]);
    const at = log(ENGINE_LOG).length;
    await bridged(page, sig, t, f, mark, pid, cid, 'cut c', 'direct cut');
    expect(permits, 'no permit was asked for').toEqual([]);
    expect(await reconnectsLeft(page, t), 'no reconnect spent').toBe(left);
    const done = new RegExp(`connection ${cid}: restart done: (.*)`).exec(engineSince(at))?.[1];
    console.log(`MEASURE direct cut: after the restart the page says ${await tab(page, t).getAttribute('data-path')}, the engine ${done}`);
    // pion's relay acceptance wait holds back only relayed pairs, so a direct pair is nominated at
    // once.
    expect(done, 'the engine restarted the connection on a pair without a relay').toMatch(/^pair (host|srflx|prflx)\/(host|srflx|prflx)$/);
    await expect(tab(page, t)).toHaveAttribute('data-path', 'direct');
  } finally {
    await ask('uncut c');
    await ask('nodirect c');
  }
});

// Restarting coturn drops every allocation; the restart's fresh credentials allocate anew. The
// relay meter restarts with it, so no relay accounting runs in this lane.
test('coturn restarts under a relay-only terminal: the same connection comes back by an ICE restart, relay only still', async ({ page }) => {
  test.setTimeout(240_000);
  const sig = await watch(page);
  await signIn(page);
  await relayIdle(page);
  const { t, f, mark, pid } = await terminalOnC(page, true);
  const cid = lastEstablished(sig, t);
  const left = await reconnectsLeft(page, t);
  const permits = permitRequests(page, [t]);
  const at = log(ENGINE_LOG).length;
  const { taken } = await bridged(page, sig, t, f, mark, pid, cid, 'restart coturn', 'coturn restart');
  expect(permits, 'no permit was asked for').toEqual([]);
  expect(await reconnectsLeft(page, t), 'no reconnect spent').toBe(left);
  await expect(tab(page, t)).toHaveAttribute('data-path', 'relay');
  const round = after(sig, taken, cid).filter((s) => s.type === 'connection.ice' && s.candidate !== undefined && s.candidate !== '');
  expect(round.filter((s) => s.dir === 'in').length, "precondition: the engine's restart sent candidates").toBeGreaterThan(0);
  for (const s of round) {
    expect(s.candidate, `a relay-only restart's candidate (${s.dir}) is not a relay candidate`).toMatch(/ typ relay( |$)/);
  }
  expect(engineSince(at), 'the restarted pair is not relayed on the engine').toMatch(new RegExp(`connection ${cid}: restart done: pair relay/relay`));
});
