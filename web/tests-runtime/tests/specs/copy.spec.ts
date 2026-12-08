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

// Program copy (OSC 52; term.js, runtime/program-copy.ts, ADR-0003 §9.1):
// herdr's copy on select, neovim's "+y. A write reaches the clipboard only
// with the machine allowed in the dashboard's own chrome, right after the
// user's own input in that terminal, with the frame focused; each one says
// so; a read is never answered. The fake shell's copy commands print the
// sequences (fakehost/testapp.go, copyOutput). Every engine: what the
// browser itself does with the write (Chromium writes; Firefox and WebKit
// may refuse it outside a gesture, and the frame then offers a Copy
// button) is recorded, and the frame's own rules are checked in each.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, SECURE, activateFrame, go, hostLog, open, resourceFrame, signIn } from '../lib/rt.ts';

interface Spy {
  writes: { text: string; ok: boolean | null }[];
  copies: string[];
  reads: number;
}

/** Records, in every frame from its first script, each writeText (and
 * whether the browser took it), each copy event's setData, each read. */
async function spy(page: Page): Promise<void> {
  await page.context().addInitScript(() => {
    const w = window as unknown as { __spy: Spy };
    w.__spy = { writes: [], copies: [], reads: 0 };
    const set = DataTransfer.prototype.setData;
    DataTransfer.prototype.setData = function (this: DataTransfer, type: string, data: string) {
      w.__spy.copies.push(data);
      set.call(this, type, data);
    };
    const clip = navigator.clipboard as Clipboard | undefined;
    if (clip === undefined) return;
    const write = clip.writeText.bind(clip);
    clip.writeText = (t: string) => {
      const rec: { text: string; ok: boolean | null } = { text: t, ok: null };
      w.__spy.writes.push(rec);
      return write(t).then(
        () => {
          rec.ok = true;
        },
        (e: unknown) => {
          rec.ok = false;
          throw e;
        },
      );
    };
    for (const name of ['readText', 'read'] as const) {
      const orig = (clip[name] as (...a: unknown[]) => Promise<unknown>).bind(clip);
      (clip as unknown as Record<string, unknown>)[name] = (...a: unknown[]) => {
        w.__spy.reads++;
        return orig(...a);
      };
    }
  });
}

const spied = (f: Frame) => f.evaluate(() => (window as unknown as { __spy: Spy }).__spy);

async function typedSince(t0: number): Promise<string> {
  return (await hostLog('stdin')).filter((l) => l.at >= t0 && l.terminal === RES.termA.id).map((l) => String(l.data)).join('');
}

/** termA open, its grid focused. */
async function shell(page: Page): Promise<Frame> {
  await open(page, RES.termA);
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  await activateFrame(page, f);
  await f.locator('.xterm').click();
  return f;
}

async function run(page: Page, f: Frame, cmd: string, done: string): Promise<void> {
  await page.keyboard.type(`${cmd}\r`);
  await expect(f.locator('.lem-test-rows')).toContainText(done);
}

const ask = (page: Page) => page.getByTestId('copy-ask');
const note = (f: Frame) => f.locator('.lem-note');
const COPIED = 'Copied by a program in this terminal';

/** The decisions this browser keeps: only 'allow' grants. */
const allows = (page: Page) =>
  page.evaluate(() => Object.entries(localStorage).filter(([k, v]) => k.startsWith('lem.workspace.copy') && v === 'allow'));

/** Opens the terminal; a program in it asks once (Not now), so the machine's
 * page shows the setting; allows the machine there; back to the terminal. */
async function allowed(page: Page): Promise<Frame> {
  await signIn(page);
  const f = await shell(page);
  await run(page, f, 'copy', 'copy done');
  await ask(page).getByRole('button', { name: 'Not now' }).click();
  await expect(ask(page)).toBeHidden();
  await go(page, `/machines/${RES.termA.machine}`);
  const setting = page.getByRole('region', { name: 'Program copy' });
  await expect(setting).toContainText("Programs can copy to this device's clipboard: Ask");
  await setting.getByRole('button', { name: 'Allowed', exact: true }).click();
  await expect(setting).toContainText("Programs can copy to this device's clipboard: Allowed");
  await go(page, '/workspace');
  await expect(f.locator('.lem-test-rows')).toContainText('copy done');
  // The keys go to the terminal again (a click as the workspace comes back
  // can land before it takes focus).
  await expect
    .poll(async () => {
      await activateFrame(page, f);
      await f.locator('.xterm').click();
      return f.evaluate(() => document.hasFocus() && document.activeElement?.classList.contains('xterm-helper-textarea') === true);
    })
    .toBe(true);
  return f;
}

/** What this browser did with one honoured write: written (and the note
 * says so), or refused outside a gesture and offered (the tap writes it). */
async function landed(f: Frame, text: string, browserName: string): Promise<void> {
  await expect.poll(async () => (await spied(f)).writes.find((w) => w.text === text)?.ok ?? null).not.toBeNull();
  const ok = (await spied(f)).writes.find((w) => w.text === text)?.ok;
  test.info().annotations.push({ type: `program-copy-${browserName}`, description: ok ? 'written' : 'refused by the browser: offered' });
  if (ok) {
    await expect(note(f), `${SECURE} a program wrote the clipboard without a word`).toHaveText(COPIED);
    return;
  }
  const offer = f.locator('.lem-copy-offer');
  await expect(offer).toBeVisible();
  await offer.getByRole('button', { name: 'Copy' }).click();
  await expect.poll(async () => (await spied(f)).copies.at(-1)).toBe(text);
  await expect(note(f)).toHaveText(COPIED);
}

test.beforeEach(({ page, browserName, context }) =>
  Promise.all([
    spy(page),
    browserName === 'chromium' ? context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: D }) : null,
  ]),
);

test('[secure] without the machine allowed a program writes nothing, and the dashboard asks; Not now drops it and asks no more', async ({ page, browserName }) => {
  await signIn(page);
  const f = await shell(page);
  await run(page, f, 'copy', 'copy done');
  await expect(ask(page), `${SECURE} the dashboard did not ask (the machine allowed itself)`).toContainText('A program in this terminal wants to copy to your clipboard.');
  if (browserName === 'chromium') await ask(page).screenshot({ path: './results/screens/program-copy-ask.png' });
  expect((await spied(f)).writes, `${SECURE} a program wrote without the machine allowed`).toEqual([]);
  await ask(page).getByRole('button', { name: 'Not now' }).click();
  await expect(ask(page)).toBeHidden();
  await activateFrame(page, f);
  await f.locator('.xterm').click();
  await run(page, f, 'copy', 'copy done');
  await page.waitForTimeout(500);
  await expect(ask(page)).toBeHidden();
  expect((await spied(f)).writes).toEqual([]);
  expect(await allows(page)).toEqual([]);
});

test("the machine page shows the program-copy setting once the machine's engine says it carries copies, not before", async ({ page }) => {
  await signIn(page);
  await go(page, `/machines/${RES.termA.machine}`);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Program copy' }), 'a setting that promises nothing').toHaveCount(0);
  // m_alpha's engine replies "copy":true: no copy needed for the setting.
  await shell(page);
  await go(page, `/machines/${RES.termA.machine}`);
  await expect(page.getByRole('region', { name: 'Program copy' })).toContainText("Programs can copy to this device's clipboard: Ask first");
  // m_beta's engine says nothing of copies (as v0.1.4): no setting there.
  await open(page, RES.termB);
  await expect((await resourceFrame(page, RES.termB)).locator('.lem-test-rows')).toContainText('$');
  await go(page, `/machines/${RES.termB.machine}`);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Program copy' }), 'a setting for an engine without program copy').toHaveCount(0);
});

/** The last terminal SYN termA's host received since t0. */
async function lastSyn(t0: number): Promise<Record<string, unknown> | undefined> {
  return (await hostLog('syn')).filter((l) => l.at >= t0 && l.type === 'terminal' && l.resource === RES.termA.id).at(-1);
}

test('[secure] program copy Off: the terminal SYN declines copies, so the engine watches nothing for this browser; Ask first takes them again', async ({ page }) => {
  await signIn(page);
  let t0 = Date.now();
  await shell(page);
  const first = await lastSyn(t0);
  expect(first, 'no terminal SYN').toBeDefined();
  expect(first, `${SECURE} Ask first declined copies: the first copy could never ask`).not.toHaveProperty('copy');
  await go(page, `/machines/${RES.termA.machine}`);
  const setting = page.getByRole('region', { name: 'Program copy' });
  await setting.getByRole('button', { name: 'Off', exact: true }).click();
  await expect(setting).toContainText("Programs can copy to this device's clipboard: Off");
  t0 = Date.now();
  await page.reload();
  await open(page, RES.termA);
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  await expect.poll(async () => (await lastSyn(t0))?.copy, { message: `${SECURE} the SYN after Off did not decline copies` }).toBe(false);
  // An engine that ignored it (v0.1.4) and sent a copy anyway: no question, no write.
  await activateFrame(page, f);
  await f.locator('.xterm').click();
  await run(page, f, 'copy', 'copy done');
  await expect(ask(page), `${SECURE} Off still asked`).toBeHidden();
  expect((await spied(f)).writes, `${SECURE} Off still wrote`).toEqual([]);
  await go(page, `/machines/${RES.termA.machine}`);
  await page.getByRole('region', { name: 'Program copy' }).getByRole('button', { name: 'Ask first' }).click();
  t0 = Date.now();
  await page.reload();
  await open(page, RES.termA);
  await expect((await resourceFrame(page, RES.termA)).locator('.lem-test-rows')).toContainText('$');
  await expect.poll(async () => lastSyn(t0)).toBeDefined();
  expect(await lastSyn(t0), 'Ask first again still declined copies').not.toHaveProperty('copy');
});

test('Allow for this machine writes the copy that asked; later copies write at once, and each says so', async ({ page, browserName }) => {
  await signIn(page);
  const f = await shell(page);
  await run(page, f, 'copy', 'copy done');
  await ask(page).getByRole('button', { name: 'Allow for this machine' }).click();
  await expect(ask(page)).toBeHidden();
  await landed(f, 'copied by a program', browserName);
  if (browserName === 'chromium') {
    await page.locator('header').click({ position: { x: 600, y: 5 } });
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('copied by a program');
  }
  // Typed into the terminal: the program's next copies go at once.
  await activateFrame(page, f);
  await f.locator('.xterm').click();
  const n = (await spied(f)).writes.length;
  // Past the 250 ms between writes, so the first goes at once and the second
  // after it (the burst test checks the limit itself).
  await page.waitForTimeout(300);
  await run(page, f, 'copy2', 'copy2 done');
  await expect.poll(async () => (await spied(f)).writes.slice(n).map((w) => w.text)).toEqual(['first copy', 'second copy']);
  await landed(f, 'second copy', browserName);
  // The decision is the machine's: the question does not come back.
  await expect(ask(page)).toBeHidden();
});

test('[secure] the note shows for every write a program makes', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'the writes land without a tap on Chromium only');
  const f = await allowed(page);
  for (let i = 0; i < 2; i++) {
    await run(page, f, 'copy', 'copy done');
    await expect.poll(async () => (await spied(f)).writes.length).toBe(i + 1);
    await expect(note(f), `${SECURE} write ${i + 1} said nothing`).toHaveText(COPIED);
    await f.evaluate(() => {
      (document.querySelector('.lem-note') as HTMLElement).hidden = true;
    });
  }
});

test('[secure] allowed, but long after the user\'s last input there: a later write is dropped, whatever scripts dispatch', async ({ page }) => {
  const f = await allowed(page);
  await run(page, f, 'copylater', '$');
  // Script-made input (isTrusted false) is not the user's: it opens no window.
  const fake = setInterval(() => {
    void f
      .evaluate(() => {
        for (const t of ['keydown', 'pointerdown', 'pointerup']) window.dispatchEvent(new Event(t));
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }));
      })
      .catch(() => undefined);
  }, 200);
  try {
    await expect(f.locator('.lem-test-rows')).toContainText('later done', { timeout: 10_000 });
  } finally {
    clearInterval(fake);
  }
  await page.waitForTimeout(300);
  expect((await spied(f)).writes, `${SECURE} a write long after the user's input went through`).toEqual([]);
  await expect(note(f)).toBeHidden();
});

test('[secure] allowed, but the frame no longer focused: dropped', async ({ page }) => {
  const f = await allowed(page);
  await page.keyboard.type('copysoon\r');
  // The keys go elsewhere (the dashboard) before the program's write comes.
  await page.locator('header').click({ position: { x: 600, y: 5 } });
  await expect(f.locator('.lem-test-rows')).toContainText('soon done', { timeout: 5000 });
  await page.waitForTimeout(300);
  expect(await f.evaluate(() => document.hasFocus())).toBe(false);
  expect((await spied(f)).writes, `${SECURE} a write reached the clipboard from an unfocused frame`).toEqual([]);
});

test('[secure] a query (a read) is never answered, and the frame reads nothing', async ({ page }) => {
  const f = await allowed(page);
  const t0 = Date.now();
  await run(page, f, 'copyquery', 'query done');
  await page.waitForTimeout(500);
  expect(await typedSince(t0), `${SECURE} the frame answered an OSC 52 query`).toBe('copyquery\r');
  expect((await spied(f)).reads, `${SECURE} the frame read the clipboard`).toBe(0);
  expect((await spied(f)).writes).toEqual([]);
});

test('[secure] malformed and oversize writes are dropped (oversize with a word); escapes are removed', async ({ page, browserName }) => {
  const f = await allowed(page);
  await run(page, f, 'copybad', 'bad done');
  await run(page, f, 'copybig', 'big done');
  await expect(note(f), `${SECURE} an oversize write was not refused with a word`).toHaveText('A program tried to copy more than 100 KB: nothing was copied.');
  expect((await spied(f)).writes, `${SECURE} a malformed or oversize write went through`).toEqual([]);
  await run(page, f, 'copyesc', 'esc done');
  // ESC, BEL, the 8-bit CSI and a bidi override gone; CR as LF.
  const clean = 'echo hi[201~; rm -rf ~\n';
  await expect
    .poll(async () => (await spied(f)).writes.map((w) => w.text), { message: `${SECURE} a write kept a control or a bidi override` })
    .toEqual([clean]);
  if (browserName === 'chromium') await landed(f, clean, browserName);
});

test('[secure] allowed, but the frame hidden (focused still): dropped', async ({ page }) => {
  const f = await allowed(page);
  // As a backgrounded tab reads, while the focus stays (what a script cannot
  // otherwise arrange): the check on its own.
  await f.evaluate(() => Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }));
  await run(page, f, 'copysoon', '$');
  await expect(f.locator('.lem-test-rows')).toContainText('soon done', { timeout: 5000 });
  await page.waitForTimeout(300);
  expect(await f.evaluate(() => document.hasFocus())).toBe(true);
  expect((await spied(f)).writes, `${SECURE} a write reached the clipboard from a hidden frame`).toEqual([]);
});

test('[secure] the question cannot be clicked by timing: its buttons take nothing for a moment after it appears', async ({ page }) => {
  await signIn(page);
  const f = await shell(page);
  await page.keyboard.type('copy\r');
  const allow = ask(page).getByRole('button', { name: 'Allow for this machine' });
  await expect(allow).toBeVisible({ timeout: 5000 });
  // A lure's second click, and a double click, land on Allow as it appears.
  const b = await allow.boundingBox();
  if (b === null) throw new Error('no Allow');
  await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
  await page.mouse.dblclick(b.x + b.width / 2, b.y + b.height / 2);
  await page.waitForTimeout(200);
  await expect(ask(page), `${SECURE} a click on the question as it appeared answered it`).toBeVisible();
  expect(await allows(page), `${SECURE} a timed click allowed the machine`).toEqual([]);
  expect((await spied(f)).writes, `${SECURE} a timed click let the copy through`).toEqual([]);
  // "Keep clicking here": clicks on Allow's place every 300 ms, past the
  // 800 ms from the bar appearing; each starts the wait again.
  for (let i = 0; i < 8; i++) {
    await page.waitForTimeout(300);
    await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
  }
  await page.waitForTimeout(200);
  await expect(ask(page), `${SECURE} a click in a run of clicks answered the question`).toBeVisible();
  expect(await allows(page), `${SECURE} a click in a run of clicks allowed the machine`).toEqual([]);
  expect((await spied(f)).writes, `${SECURE} a click in a run of clicks let the copy through`).toEqual([]);
  // Then, a deliberate click: the answer.
  await page.waitForTimeout(900);
  await allow.click();
  await expect(ask(page)).toBeHidden();
  await expect.poll(async () => (await spied(f)).writes.map((w) => w.text)).toEqual(['copied by a program']);
});

test('[secure] Ask first while a copy waits out the 250 ms between writes: it is not written', async ({ page, browserName }) => {
  test.skip(browserName === 'firefox', 'the dashboard message is made in the frame; Firefox\'s MessageEvent takes no cross-origin parent as its source');
  const f = await allowed(page);
  const origin = new URL(page.url()).origin;
  // The dashboard's Ask first (its copy message, as the frame takes it from
  // its parent) arrives as the first write goes: inside the 250 ms the
  // second then waits.
  await f.evaluate((origin) => {
    const clip = navigator.clipboard;
    const write = clip.writeText.bind(clip);
    clip.writeText = (t: string) => {
      if (t === 'first copy') {
        window.dispatchEvent(new MessageEvent('message', { data: { v: 1, t: 'copy', allow: false }, origin, source: window.parent }));
      }
      return write(t);
    };
  }, origin);
  await page.waitForTimeout(300);
  const n = (await spied(f)).writes.length;
  await run(page, f, 'copy2', 'copy2 done');
  await expect.poll(async () => (await spied(f)).writes.slice(n).map((w) => w.text)).toEqual(['first copy']);
  await page.waitForTimeout(600);
  expect((await spied(f)).writes.slice(n).map((w) => w.text), `${SECURE} a held copy was written after Ask first`).toEqual(['first copy']);
});

test('[secure] Allow writes the copy that asked, never one that came while asking', async ({ page }) => {
  await signIn(page);
  const f = await shell(page);
  await run(page, f, 'copy2', 'copy2 done');
  await expect(ask(page)).toBeVisible();
  await page.waitForTimeout(900);
  await ask(page).getByRole('button', { name: 'Allow for this machine' }).click();
  await expect(ask(page)).toBeHidden();
  await page.waitForTimeout(600);
  expect((await spied(f)).writes, `${SECURE} Allow wrote a copy other than the one that asked`).toEqual([]);
});

test('[secure] Allow long after the ask writes nothing: the held copy has lapsed', async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page);
  const f = await shell(page);
  await run(page, f, 'copy', 'copy done');
  await expect(ask(page)).toBeVisible();
  await page.waitForTimeout(16_000);
  await ask(page).getByRole('button', { name: 'Allow for this machine' }).click();
  await expect(ask(page)).toBeHidden();
  await page.waitForTimeout(600);
  expect((await spied(f)).writes, `${SECURE} Allow wrote a copy held past its time`).toEqual([]);
});

test('[secure] a burst of copies: at most one write every 250 ms, the last one wins', async ({ page }) => {
  const f = await allowed(page);
  await page.waitForTimeout(300);
  await run(page, f, 'copyburst', 'burst done');
  await page.waitForTimeout(800);
  expect((await spied(f)).writes.map((w) => w.text), `${SECURE} every copy of a burst was written`).toEqual(['burst-1', 'burst-5']);
});

test('[secure] the frame cannot allow itself: a copy message from anything but the dashboard is ignored', async ({ page }) => {
  await signIn(page);
  const f = await shell(page);
  // From the frame's own window (as a hostile page in it would), with the
  // dashboard's own message shape.
  await f.evaluate(() => window.postMessage({ v: 1, t: 'copy', allow: true }, '*'));
  await page.waitForTimeout(300);
  await activateFrame(page, f);
  await f.locator('.xterm').click();
  await run(page, f, 'copy', 'copy done');
  await expect(ask(page), `${SECURE} the frame was not asking: it had allowed itself`).toBeVisible();
  expect((await spied(f)).writes, `${SECURE} the frame allowed itself`).toEqual([]);
});

test('the machine page reviews and revokes: Ask first, and the next copy asks again', async ({ page, browserName }) => {
  const f = await allowed(page);
  await run(page, f, 'copy', 'copy done');
  await expect.poll(async () => (await spied(f)).writes.length).toBe(1);
  await go(page, `/machines/${RES.termA.machine}`);
  const setting = page.getByRole('region', { name: 'Program copy' });
  await expect(setting).toContainText('Allowed');
  if (browserName === 'chromium') await setting.screenshot({ path: './results/screens/program-copy-setting.png' });
  await setting.getByRole('button', { name: 'Ask first' }).click();
  await expect(setting).toContainText("Programs can copy to this device's clipboard: Ask");
  await go(page, '/workspace');
  await activateFrame(page, f);
  await f.locator('.xterm').click();
  await run(page, f, 'copy', 'copy done');
  await expect(ask(page)).toBeVisible();
  expect((await spied(f)).writes.length, 'a write after Ask first').toBe(1);
});

// The fallback over a program that tracks the mouse (herdr), on a Mac:
// Option-drag is xterm's selection (macOptionClickForcesSelection), of
// whole lines as a plain drag makes, not a block (xterm 5.5.0's
// shouldColumnSelect is Alt only where Option does not force selection);
// the program gets no report of it; Cmd+C copies it.
test('on a Mac, Option-drag over a program that tracks the mouse selects lines, not a block; the program sees nothing; Cmd+C copies', async ({ page }) => {
  await page.context().addInitScript(() => Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'MacIntel' }));
  await signIn(page);
  const f = await shell(page);
  await run(page, f, 'ruler', 'ruler done');
  await run(page, f, 'mouse', 'mouse on');
  const rows = await f.evaluate(() => [...document.querySelectorAll('.lem-test-rows > div')].map((r) => (r.textContent ?? '').trimEnd()));
  const a = rows.findIndex((r) => r.includes('an 80-column program'));
  expect(a).toBeGreaterThanOrEqual(0);
  const box = await f.locator('.xterm-screen').boundingBox();
  if (box === null) throw new Error('no grid');
  const ch = box.height / rows.length;
  const t0 = Date.now();
  await page.keyboard.down('Alt');
  await page.mouse.move(box.x + 2, box.y + (a + 0.5) * ch);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.1, box.y + (a + 1.5) * ch, { steps: 8 });
  await page.mouse.up();
  await page.keyboard.up('Alt');
  await page.waitForTimeout(300);
  expect(await typedSince(t0), 'the program got the drag').not.toContain('\x1b[<');
  await page.keyboard.press('Meta+C');
  await expect.poll(async () => (await spied(f)).copies.length).toBeGreaterThan(0);
  const selected = (await spied(f)).copies.at(-1) ?? '';
  const lines = selected.split(/\r?\n/);
  expect(lines.length, `selected: ${JSON.stringify(selected)}`).toBe(2);
  expect(lines[0]?.trimEnd(), 'a block, not whole lines').toBe(rows[a]);
});
