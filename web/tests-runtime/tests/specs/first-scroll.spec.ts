// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A page loaded again leaves its panes without the keys, under the focus guard's cover. A finger
// there scrolls the terminal or the conversation at once, and is no press: the keys stay where
// they are and nothing is typed.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { SESSION, agent, layoutButton, result, says, tool, units, view } from '../lib/agent.ts';
import { HOST_API, RES, activateFrame, hostLog, hostPrint, open, resourceFrame, signIn, splitOpen, workspace, type Res } from '../lib/rt.ts';
import { Finger, grid, pageDrag, type Pt } from '../lib/touch.ts';

const PHONE = { width: 390, height: 844 };
const TABLET = { width: 1180, height: 820 };

test.use({
  viewport: PHONE,
  hasTouch: true,
  // Firefox has no isMobile; hasTouch alone gives it touch events.
  isMobile: async ({ browserName }, use) => use(browserName !== 'firefox'),
});

const snapshots = async (on: boolean) => {
  expect((await fetch(`${HOST_API}/snapshot?do=${on ? 'on' : 'off'}`)).status).toBe(200);
};
test.beforeEach(() => snapshots(true));
test.afterEach(() => snapshots(false));

/** Rows up from the live screen, in whichever holds the history: xterm.js, or the rows' view. */
const up = (f: Frame) =>
  f.evaluate(() => {
    const hv = document.querySelector<HTMLElement>('.lem-history');
    if (hv !== null && !hv.hidden) {
      const row = parseFloat(hv.style.lineHeight);
      return Math.round((hv.scrollHeight - hv.clientHeight - hv.scrollTop) / row);
    }
    const b = (window as unknown as { __lemT: { term: { buffer: { active: { viewportY: number; baseY: number } } } } }).__lemT.term.buffer.active;
    return b.baseY - b.viewportY;
  });

const typedInto = async (r: Res, t0: number) =>
  (await hostLog('stdin')).filter((l) => l.at >= t0 && l.terminal === r.id).map((l) => String(l['data'])).join('');

/** r's frame after a reload, with 400 lines in its history. */
async function reloaded(page: Page, r: Res): Promise<Frame> {
  await page.reload();
  await expect(workspace(page)).toBeVisible();
  const f = await resourceFrame(page, r);
  await expect(f.locator('.lem-test-rows')).toContainText('live after the snapshot');
  await hostPrint(r, Array.from({ length: 400 }, (_, i) => `line ${i}\r\n`).join(''));
  await expect(f.locator('.lem-test-rows')).toContainText('line 399');
  await expect(workspace(page).getByTestId('panes')).not.toHaveAttribute('data-settling', 'true');
  return f;
}

/** The middle of r's cover. */
async function middle(page: Page, r: Res): Promise<Pt> {
  const b = await page.getByTestId(`cover-${r.id}`).boundingBox();
  if (b === null) throw new Error('no cover');
  return { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) };
}

async function noKeys(page: Page, f: Frame, r: Res, t0: number): Promise<void> {
  await expect(page.getByTestId(`cover-${r.id}`)).toHaveCount(1);
  await expect(page.getByTestId(`slot-${r.id}`)).not.toHaveAttribute('data-keys', 'true');
  expect(await f.evaluate(() => document.hasFocus()), 'the scroll gave the frame the keys').toBe(false);
  expect(await typedInto(r, t0), 'the scroll typed into the program').toBe('');
}

test('a terminal scrolls under the first finger after a load, as far as the finger goes, and a flick coasts', async ({ page, browserName }) => {
  await signIn(page);
  await open(page, RES.termA);
  const f = await reloaded(page, RES.termA);
  const t0 = Date.now();
  const at = await middle(page, RES.termA);
  const g = await grid(f);
  const rows = Math.floor(200 / (g.height / g.rows));
  await pageDrag(page, browserName, { x: at.x, y: at.y - 100 }, { x: at.x, y: at.y + 100 });
  await expect.poll(async () => Math.abs((await up(f)) - rows), { message: 'it did not follow the finger' }).toBeLessThanOrEqual(1);
  await noKeys(page, f, RES.termA, t0);

  await pageDrag(page, browserName, { x: at.x, y: at.y - 100 }, { x: at.x, y: at.y + 100 }, { steps: 6, pauseMs: 0 });
  await expect.poll(() => up(f), { message: 'the flick did not coast' }).toBeGreaterThan(2 * rows + 3);
  await noKeys(page, f, RES.termA, t0);
});

test('the conversation scrolls under the first finger after a load', async ({ page, browserName }) => {
  // The fake host has the agent's stream on its plain terminals alone.
  await snapshots(false);
  await agent.on();
  try {
    await agent.session();
    await agent.say(...Array.from({ length: 80 }, (_, i) => says(`m${i}`, `message ${i}\n`.repeat(3))));
    await signIn(page);
    await open(page, RES.termA);
    const first = await resourceFrame(page, RES.termA);
    await activateFrame(page, first, { tap: true });
    await layoutButton(first, 'Agent').click();
    await expect(view(first)).toBeVisible();
    await page.reload();
    const f = await resourceFrame(page, RES.termA);
    await expect(view(f)).toContainText('message 79');
    await expect(workspace(page).getByTestId('panes')).not.toHaveAttribute('data-settling', 'true');
    const t0 = Date.now();
    const top = () => f.locator('.lem-agent-scroll').evaluate((s) => Math.round(s.scrollTop));
    await expect(units(f).last()).toBeInViewport();
    const before = await top();
    const at = await middle(page, RES.termA);
    await pageDrag(page, browserName, { x: at.x, y: at.y - 100 }, { x: at.x, y: at.y + 100 });
    await expect.poll(async () => Math.abs(before - (await top()) - 200), { message: 'it did not follow the finger' }).toBeLessThanOrEqual(2);
    await noKeys(page, f, RES.termA, t0);
  } finally {
    await agent.off();
  }
});

test.describe('two panes', () => {
  test.use({ viewport: TABLET });

  test('a finger scrolls the pane it is on, and typing stays in the other', async ({ page, browserName }) => {
    await signIn(page);
    await open(page, RES.termB);
    await splitOpen(page, RES.termB, RES.termA);
    const f = await reloaded(page, RES.termA);
    const other = await resourceFrame(page, RES.termB);
    await expect(other.locator('.lem-test-rows')).toContainText('live after the snapshot');
    await activateFrame(page, other, { tap: true });
    const t0 = Date.now();
    const at = await middle(page, RES.termA);
    await pageDrag(page, browserName, { x: at.x, y: at.y - 100 }, { x: at.x, y: at.y + 100 });
    await expect.poll(() => up(f), { message: 'it did not scroll' }).toBeGreaterThan(0);
    expect(await up(other)).toBe(0);
    await page.keyboard.type('k');
    await expect.poll(() => typedInto(RES.termB, t0)).toBe('k');
    await noKeys(page, f, RES.termA, t0);
  });

  test('a finger on the panel of the Agent view scrolls the panel, not the conversation behind it', async ({ page, browserName }) => {
    await snapshots(false);
    await agent.on();
    try {
      await agent.session();
      const lines = Array.from({ length: 200 }, (_, i) => `+line ${i}`);
      await agent.say(
        tool('e1', 'Edit', { file_path: `${SESSION.cwd}/a.ts`, old_string: '', new_string: 'b' }),
        result('e1', 'ok', { patch: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: lines.length, lines }] }),
        ...Array.from({ length: 40 }, (_, i) => says(`m${i}`, `message ${i}\n`.repeat(3))),
      );
      await signIn(page);
      await open(page, RES.termB);
      await splitOpen(page, RES.termB, RES.termA);
      const f = await resourceFrame(page, RES.termA);
      await activateFrame(page, f, { tap: true });
      await layoutButton(f, 'Agent').click();
      await expect(view(f)).toContainText('message 39');
      await page.keyboard.press('Control+Shift+E');
      await expect(f.locator('.lem-agent-panel-body')).toContainText('line 60');
      await activateFrame(page, await resourceFrame(page, RES.termB), { tap: true });
      const tops = () => f.evaluate(() => ['.lem-agent-panel-body', '.lem-agent-scroll'].map((s) => Math.round(document.querySelector(s)?.scrollTop ?? NaN)));
      const t0 = Date.now();
      const at = await middle(page, RES.termA);
      const drag = (by: number) => pageDrag(page, browserName, { x: at.x, y: at.y - by }, { x: at.x, y: at.y + by });
      await drag(-100);
      await expect.poll(tops, { message: 'the panel did not follow the finger' }).toEqual([200, 0]);
      await drag(50);
      await expect.poll(tops, { message: 'the panel did not follow the finger back' }).toEqual([100, 0]);
      await noKeys(page, f, RES.termA, t0);
    } finally {
      await agent.off();
    }
  });
});

test('a program that takes the mouse is told what the same drag tells it after a tap: the wheel, no press', async ({ page, browserName }) => {
  await signIn(page);
  await open(page, RES.termA);
  const f = await reloaded(page, RES.termA);
  await hostPrint(RES.termA, '\x1b[?1049h\x1b[?1002h\x1b[?1006hfull screen');
  await expect(f.locator('.lem-test-rows')).toContainText('full screen');
  const buttons = async (t0: number) => [...(await typedInto(RES.termA, t0)).matchAll(/\[<(\d+);\d+;\d+([Mm])/g)].map((m) => `${m[1]}${m[2]}`);
  const at = await middle(page, RES.termA);
  const [from, to] = [{ x: at.x, y: at.y - 100 }, { x: at.x, y: at.y + 100 }];
  const t0 = Date.now();
  await pageDrag(page, browserName, from, to);
  await expect.poll(async () => (await buttons(t0)).length, { message: 'no wheel report' }).toBeGreaterThan(0);
  await page.waitForTimeout(300); // wait-ok: no event marks a report that was never sent
  const covered = await buttons(t0);
  expect(new Set(covered)).toEqual(new Set(['64M']));

  await activateFrame(page, f, { tap: true });
  const box = await (await f.frameElement()).boundingBox();
  if (box === null) throw new Error('no frame box');
  const t1 = Date.now();
  const finger = await Finger.on(page, f, browserName);
  await finger.drag({ x: from.x - box.x, y: from.y - box.y }, { x: to.x - box.x, y: to.y - box.y });
  await expect.poll(() => buttons(t1)).toEqual(covered);
});
