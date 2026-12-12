// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

// A connection survives a network change (ADR-0017, ICE restart), end to
// end: the real control plane, engine, coturn and Chromium. Machine c is
// behind its router (config/nat.sh), out of the browser's reach, so its
// terminal is always relayed: on 'auto' between its server-reflexive
// address and the browser's relay, relay only between two relays. The
// harness cuts its media path at the router both ways (`cut c`: every flow
// between it and coturn open at that moment is dropped from then on, new
// flows pass, as when a network goes away and another comes), leaving its
// control channel up. The engine's ICE goes disconnected (about 5 s), the
// engine says so, the dashboard asks for a restart, and the same peer
// connection carries on over a new path: the same connection, no permit,
// the keys typed during the cut arriving in order. `outage c` lets nothing
// through, so no restart can bring the path back, and the page falls back
// to a new connection as before ADR-0017.
//
// A lane of its own (scripts/e2e.sh, lane cut): restarts mint relay
// credentials and allocations, which the relay specs' accounting elsewhere
// must not see.

import { test, expect, SECURE } from '../lib/fixtures.ts';
import {
  LOGS,
  MACHINES,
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
  type Res,
  type Signal,
} from '../lib/lem.ts';
import type { Frame, Page } from '@playwright/test';
import { rmSync, writeFileSync } from 'node:fs';

const ENGINE_LOG = 'c-engine.log';

/** Machine c's ID, once it is listed online. */
async function onlineC(page: Page): Promise<string> {
  await expect
    .poll(async () => (await machines(page)).some((x) => x.alias === MACHINES.c && x.status === 'active' && x.online), {
      timeout: 120_000,
      message: 'machine c online',
    })
    .toBe(true);
  return machineId(page, 'c');
}

/** The cid of the page's last connection the CP said was established. */
function lastEstablished(sig: Signal[]): string {
  const m = sig.filter((s) => s.dir === 'in' && s.type === 'connection.established').at(-1);
  if (m?.cid === undefined) throw new Error('no connection.established yet');
  return m.cid;
}

/** The signals of cid from index `from` on. */
const after = (sig: Signal[], from: number, cid?: string) => sig.slice(from).filter((s) => cid === undefined || s.cid === cid);

/** Waits for the signal (dir, type) of cid at or after index `from`; its index. */
async function signal(sig: Signal[], from: number, dir: Signal['dir'], type: string, cid: string, timeout: number): Promise<number> {
  await expect
    .poll(() => sig.findIndex((s, i) => i >= from && s.dir === dir && s.type === type && s.cid === cid), {
      timeout,
      message: `${dir === 'in' ? 'the page got' : 'the page sent'} ${type} for ${cid}`,
    })
    .toBeGreaterThanOrEqual(0);
  return sig.findIndex((s, i) => i >= from && s.dir === dir && s.type === type && s.cid === cid);
}

/** The engine's log of machine c from offset on. */
const engineSince = (at: number) => log(ENGINE_LOG).slice(at);

/** A terminal on machine c, open, with its shell's PID and a marker on
 * screen; relay only when asked; over the relay unless a direct path was
 * given (`direct c`). */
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

/** Keys into the terminal with nothing awaited on screen (during a cut). */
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

/** The running test's signaling messages, kept as its evidence. */
let evidence: Signal[] = [];

/** watchSignaling, its messages kept as the test's evidence. */
async function watch(page: Page): Promise<Signal[]> {
  evidence = await watchSignaling(page);
  return evidence;
}

// Whatever ended a test (its timeout abandons a `finally` still awaiting),
// the next one, or its retry, starts with machine c's path whole.
// A failed test keeps its evidence: machine c's engine log, coturn's, and
// the control plane's and relay meter's as they were then.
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
    const cid = lastEstablished(sig);
    // Relay only from the connection dialog was a reconnect already.
    const left = await reconnectsLeft(page, t);
    const permits = permitRequests(page);
    const from = sig.length;
    const at = log(ENGINE_LOG).length;

    await ask('cut c');
    const cutAt = Date.now();
    try {
      // Typed at once, while no path exists: nothing comes back.
      const seq = 'seq-0123456789abcdefghij';
      await keys(page, f, `echo ${seq}-$CUT\r`);
      expect(await rows(f), 'precondition: the cut leaves no path').not.toContain(`${seq}-${mark}-${pid}`);
      // The engine's ICE hears nothing from the browser now.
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
      // The keys typed while no path existed arrive, in order, in the same
      // shell (the output names its PID).
      await expect(f.locator('.lem-test-rows')).toContainText(`${seq}-${mark}-${pid}`, { timeout: 20_000 });
      await typeIn(page, f, 'echo after-$CUT\r', `after-${mark}-${pid}`);
      expect(await rows(f), 'the screen from before the cut is still there').toContain(`pid-${mark}-${pid}`);
      await expect(tab(page, t)).toHaveAttribute('data-status', 'open');
      await expect(tab(page, t)).toHaveAttribute('data-path', 'relay');

      // The same connection: no permit, no new connection, no reconnect.
      expect(permits, 'no permit was asked for').toEqual([]);
      expect(
        after(sig, from).filter((s) => s.dir === 'out' && s.type === 'connection.open'),
        'no new connection was opened',
      ).toEqual([]);
      expect(lastEstablished(sig), 'the connection established is the one from before the cut').toBe(cid);
      const engine = engineSince(at);
      expect(engine).toContain(`connection ${cid}: restart done`);
      expect(engine, 'the engine ended nothing').not.toContain(`connection ${cid}: ended`);
      expect(await reconnectsLeft(page, t), 'no reconnect spent').toBe(left);

      if (relay) {
        // R8 end to end: after the restart, relay candidates only, both ways
        // (an empty candidate is the end of candidates).
        const round = after(sig, taken, cid).filter((s) => s.type === 'connection.ice' && s.candidate !== undefined && s.candidate !== '');
        const fromEngine = round.filter((s) => s.dir === 'in');
        const fromPage = round.filter((s) => s.dir === 'out');
        expect(fromEngine.length, "precondition: the engine's restart sent candidates").toBeGreaterThan(0);
        for (const s of round) {
          expect(s.candidate, `${SECURE} a relay-only restart's candidate (${s.dir}) is not a relay candidate`).toMatch(/ typ relay( |$)/);
        }
        console.log(`MEASURE cut (relay only): the restart's candidates, ${fromEngine.length} from the engine and ${fromPage.length} from the page, all relay`);
        expect(engine, `${SECURE} the restarted pair is not relayed on the engine`).toMatch(
          new RegExp(`connection ${cid}: restart done: pair relay/relay`),
        );
      }
    } finally {
      await ask('uncut c');
    }
  });
}

// Access ends during the cut: the session ends elsewhere while the page
// cannot reach the engine. The control plane ends the connection on the
// engine over its control channel, which the cut leaves up, and closes the
// page's socket (signed out): no restart brings the connection back, and
// nothing typed during the cut reaches the shell.
test('the session ends during a cut: the connection ends on the engine, no restart takes it back, nothing typed in the cut reaches the shell', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const sig = await watch(page);
  await signIn(page);
  await relayIdle(page);
  const { t, f, mark, pid } = await terminalOnC(page, false);
  const cid = lastEstablished(sig);
  const permits = permitRequests(page);
  const from = sig.length;
  const at = log(ENGINE_LOG).length;

  await ask('cut c');
  try {
    const lost = 'lost-in-the-cut';
    await keys(page, f, `echo ${lost}-$CUT\r`);
    expect(await page.evaluate(async () => (await fetch('/auth/logout', { method: 'POST' })).status)).toBe(204);
    await expect
      .poll(() => engineSince(at), { timeout: 20_000, message: `${SECURE} the engine kept the connection after the session ended` })
      .toContain(`connection ${cid}: ended (revoked)`);
    await expect(tab(page, t), `${SECURE} the terminal outlived the session`).not.toHaveAttribute('data-status', 'open', { timeout: 20_000 });
    // Past when the engine's ICE would have gone disconnected and a restart
    // been asked and done.
    await page.waitForTimeout(15_000);
    expect(
      after(sig, from, cid).filter((s) => s.dir === 'in' && (s.type === 'connection.restarting' || s.type === 'connection.established')),
      `${SECURE} a restart was taken after the session ended`,
    ).toEqual([]);
    expect(engineSince(at), `${SECURE} the engine restarted a connection whose session ended`).not.toContain(`connection ${cid}: restart begun`);
    expect(permits, `${SECURE} a permit was asked for after the session ended`).toEqual([]);
  } finally {
    await ask('uncut c');
  }

  // Signed in again: the same shell, and nothing of what was typed in the cut.
  await signIn(page);
  await open(page, t);
  const g = await resourceFrame(page, t);
  await typeIn(page, g, 'echo back-$CUT\r', `back-${mark}-${pid}`);
  // The positive control: the screen reattached holds what was there before
  // the cut, so the absence below is read where the keys would show.
  expect(await rows(g), 'the reattached screen shows the output from before the cut').toContain(`pid-${mark}-${pid}`);
  expect(await rows(g), `${SECURE} keys typed during the cut reached the shell after the session ended`).not.toContain('lost-in-the-cut');
});

// An outage longer than a restart can bridge (ADR-0017 §2: established
// again within 10 s of the restart's acceptance): the restart fails, and
// the page falls back to a new connection to the same shell, as before the
// ICE restart, once a path exists again.
test('an outage no restart can bridge: the page falls back to a new connection to the same shell', async ({ page }) => {
  test.setTimeout(300_000);
  const sig = await watch(page);
  await signIn(page);
  await relayIdle(page);
  const { t, mark, pid } = await terminalOnC(page, true);
  const cid = lastEstablished(sig);
  const left = await reconnectsLeft(page, t);
  const permits = permitRequests(page);
  const from = sig.length;
  const at = log(ENGINE_LOG).length;

  await ask('outage c');
  const cutAt = Date.now();
  try {
    const asked = await signal(sig, from, 'out', 'connection.restart', cid, 20_000);
    // The restart is taken, and finds no path within its deadline: the
    // page gives up the connection and asks for a new one.
    await expect.poll(() => permits.length, { timeout: 30_000, message: 'the page fell back to a new connection' }).toBeGreaterThanOrEqual(1);
    console.log(`MEASURE outage: restart asked +${(sig[asked]?.at ?? 0) - cutAt} ms, the fallback's permit +${(permits[0] ?? 0) - cutAt} ms`);
  } finally {
    await ask('uncut c');
  }
  await expect(tab(page, t)).toHaveAttribute('data-status', 'open', { timeout: 90_000 });
  const now = lastEstablished(sig);
  expect(now, 'a new connection').not.toBe(cid);
  await typeIn(page, await resourceFrame(page, t), 'echo after-$CUT\r', `after-${mark}-${pid}`);
  // How many permits the fallback took is not fixed: the outage ends only
  // after its first permit, and an attempt that began gathering inside it
  // can fail and be tried again (a relay-only refusal once more, then a
  // reconnect). The dashboard's own cap bounds them; what this checks is
  // that the fallback was a full reconnect, which spends one.
  console.log(`MEASURE outage: ${permits.length} permit(s) for the fallback`);
  expect(await reconnectsLeft(page, t), 'the fallback spent a reconnect').toBeLessThan(left);
  expect(engineSince(at), 'the old connection ended on the engine').toMatch(new RegExp(`connection ${cid}: (ended|restart refused)`));
});


/** A terminal on machine b, open, with its shell's PID on screen. */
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

/** The page's signaling socket drops and comes back after a second. */
async function blip(page: Page, tap: { drop(): void; release(): void }): Promise<void> {
  tap.drop();
  await page.waitForTimeout(1000);
  tap.release();
}

// The fallback against an engine below the restart's version (ADR-0017
// §5): machine b on lem-proto3 (this checkout's engine offering control
// versions 1 to 3, e2e/README.md "Machines"). The page's signaling socket
// drops and comes back, so the page asks for a restart of its terminal on
// b (trigger a). The control, first: on b's own engine (version 5) the same
// blip is answered with connection.restarting and the same connection comes
// back. Then on lem-proto3 the control plane refuses it (the uniform
// connection.error, the engine session below v5), and the page falls back to
// a new connection to the same shell, spending one reconnect: what differs
// between the two is the engine's version alone.
test('an engine below the restart version (lem-proto3): the restart is refused and the page reconnects to the same shell', async ({ page }) => {
  test.setTimeout(300_000);
  const tap = await tapSignaling(page);
  evidence = tap.seen;
  const sig = tap.seen;
  await signIn(page);
  const m = await machineId(page, 'b');

  // The control: the same blip on version 5 restarts the same connection.
  {
    const { t } = await terminalOnB(page, m, 'v5');
    const cid = lastEstablished(sig);
    const permits = permitRequests(page);
    const from = sig.length;
    await blip(page, tap);
    const asked = await signal(sig, from, 'out', 'connection.restart', cid, 30_000);
    const taken = await signal(sig, asked, 'in', 'connection.restarting', cid, 10_000);
    await signal(sig, taken, 'in', 'connection.established', cid, 20_000);
    expect(permits, 'precondition: on version 5 the blip is bridged by a restart').toEqual([]);
    await closeTab(page, t);
  }

  const flag = `${LOGS}/b-engine-proto3`;
  const at = log('b-engine.log').length;
  writeFileSync(flag, '');
  await ask('restart b-engine');
  try {
    await expect
      .poll(() => log('b-engine.log').slice(at), { timeout: 60_000, message: 'machine b on lem-proto3' })
      .toContain('lem-proto3 (control versions 1 to 3)');
    const { t, mark, pid } = await terminalOnB(page, m, 'v3');
    const cid = lastEstablished(sig);
    const left = await reconnectsLeft(page, t);
    const permits = permitRequests(page);
    const from = sig.length;

    await blip(page, tap);
    const asked = await signal(sig, from, 'out', 'connection.restart', cid, 30_000);
    await signal(sig, asked, 'in', 'connection.error', cid, 10_000);
    expect(
      after(sig, asked, cid).filter((s) => s.dir === 'in' && s.type === 'connection.restarting'),
      'an engine below version 5 got a restart',
    ).toEqual([]);
    await expect.poll(() => permits.length, { timeout: 30_000, message: 'the page fell back to a new connection' }).toBeGreaterThanOrEqual(1);
    await expect(tab(page, t)).toHaveAttribute('data-status', 'open', { timeout: 60_000 });
    expect(lastEstablished(sig), 'a new connection').not.toBe(cid);
    await typeIn(page, await resourceFrame(page, t), 'echo after-$OLD\r', `after-${mark}-${pid}`);
    expect(permits, 'one new connection').toHaveLength(1);
    expect(await reconnectsLeft(page, t), 'the fallback spent one reconnect').toBe(left - 1);
    expect(log('b-engine.log').slice(at), 'lem-proto3 was never sent a restart').not.toContain(`connection ${cid}: restart`);
  } finally {
    rmSync(flag, { force: true });
    await ask('restart b-engine');
  }
});

/** Cut, keys typed while no path exists, and the same connection back by a
 * restart: what every bridged cut asserts. */
async function bridged(page: Page, sig: Signal[], f: Frame, mark: string, pid: string, cid: string, how: string, label: string): Promise<{ from: number; taken: number }> {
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
  expect(lastEstablished(sig), 'the connection established is the one from before').toBe(cid);
  expect(
    after(sig, from).filter((s) => s.dir === 'out' && s.type === 'connection.open'),
    'no new connection was opened',
  ).toEqual([]);
  return { from, taken };
}

// A direct path (ADR-0017 §5's direct-path cut): machine c's router lets a
// path through to the browser (`direct c`, as a home router that allows
// peer-to-peer), so an 'auto' terminal runs on a direct pair, no relay.
// The cut drops that flow both ways; the restart brings the same
// connection back, on a path of its own choosing (direct again: the
// restart's new sockets are new flows).
test("a direct path to a machine is cut ('auto'): the same connection comes back by an ICE restart, with the keys in order", async ({ page }) => {
  test.setTimeout(240_000);
  const sig = await watch(page);
  await signIn(page);
  // No relayIdle: nothing here counts allocations.
  await ask('direct c');
  try {
    const { t, f, mark, pid } = await terminalOnC(page, false, 'direct');
    const cid = lastEstablished(sig);
    expect(log(ENGINE_LOG), 'precondition: the engine runs it on a pair without a relay').toMatch(
      new RegExp(`connection ${cid}: established: pair (host|srflx|prflx)/(host|srflx|prflx)\\n`),
    );
    const left = await reconnectsLeft(page, t);
    const permits = permitRequests(page);
    const at = log(ENGINE_LOG).length;
    await bridged(page, sig, f, mark, pid, cid, 'cut c', 'direct cut');
    expect(permits, 'no permit was asked for').toEqual([]);
    expect(await reconnectsLeft(page, t), 'no reconnect spent').toBe(left);
    const done = new RegExp(`connection ${cid}: restart done: (.*)`).exec(engineSince(at))?.[1];
    console.log(`MEASURE direct cut: after the restart the page says ${await tab(page, t).getAttribute('data-path')}, the engine ${done}`);
    // Direct again: on 'auto' a pair without a relay is nominated at once
    // (pion's relay acceptance wait holds back only relayed ones), over the
    // restart's new flows, which the cut lets through.
    expect(done, 'the engine restarted the connection on a pair without a relay').toMatch(/^pair (host|srflx|prflx)\/(host|srflx|prflx)$/);
    await expect(tab(page, t)).toHaveAttribute('data-path', 'direct');
  } finally {
    await ask('uncut c');
    await ask('nodirect c');
  }
});

// coturn restarted (ADR-0017 §5): every allocation of both ends is gone
// with it. A relay-only terminal loses its path; the engine's ICE goes
// disconnected, the page asks, and the restart's fresh credentials make new
// allocations on the coturn that is back: the same connection, relay only
// still. The relay meter, in coturn's network namespace, is restarted with
// it (the cut lane only: no relay accounting runs here).
test('coturn restarts under a relay-only terminal: the same connection comes back by an ICE restart, relay only still', async ({ page }) => {
  test.setTimeout(240_000);
  const sig = await watch(page);
  await signIn(page);
  await relayIdle(page);
  const { t, f, mark, pid } = await terminalOnC(page, true);
  const cid = lastEstablished(sig);
  const left = await reconnectsLeft(page, t);
  const permits = permitRequests(page);
  const at = log(ENGINE_LOG).length;
  const { taken } = await bridged(page, sig, f, mark, pid, cid, 'restart coturn', 'coturn restart');
  expect(permits, 'no permit was asked for').toEqual([]);
  expect(await reconnectsLeft(page, t), 'no reconnect spent').toBe(left);
  await expect(tab(page, t)).toHaveAttribute('data-path', 'relay');
  const round = after(sig, taken, cid).filter((s) => s.type === 'connection.ice' && s.candidate !== undefined && s.candidate !== '');
  expect(round.filter((s) => s.dir === 'in').length, "precondition: the engine's restart sent candidates").toBeGreaterThan(0);
  for (const s of round) {
    expect(s.candidate, `${SECURE} a relay-only restart's candidate (${s.dir}) is not a relay candidate`).toMatch(/ typ relay( |$)/);
  }
  expect(engineSince(at), `${SECURE} the restarted pair is not relayed on the engine`).toMatch(new RegExp(`connection ${cid}: restart done: pair relay/relay`));
});
