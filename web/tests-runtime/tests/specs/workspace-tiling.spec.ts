// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import type { Frame, Page } from '@playwright/test';
import { expect, framesApart, test } from '../lib/fixtures.ts';
import { openAsViewer, ownToo } from '../lib/viewer.ts';
import { RES, activate, contentFrame, drawn, held, holdable, hostLog, open, resourceFrame, signIn, workspace, type Res, D, phoneMore, phoneShow, splitPane, choosePane, paneItem, nameOn, accountItem, menusSettled, pressChrome, setTheme } from '../lib/rt.ts';
import { STORY, agent } from '../lib/agent.ts';

const SETTLE_MS = 300;

test.use(framesApart);

const head = (page: Page, r: Res) =>
  workspace(page).getByRole('group', { name: new RegExp(`^(Terminal|App): ${r.label} on `) });

const slot = (page: Page, r: Res) => page.getByTestId(`slot-${r.id}`);

async function boxOf(page: Page, l: ReturnType<Page['getByTestId']>) {
  const b = await l.boundingBox();
  if (b === null) throw new Error('not drawn');
  return b;
}

/** The slot's shield lies over its frame, and is painted: Chromium can go on handing the pointer to a
 *  frame in another process under what paints nothing. */
const shielded = (page: Page, r: Res) =>
  slot(page, r).evaluate((e) => {
    const b = e.getBoundingClientRect();
    const over = document.elementsFromPoint(b.x + b.width / 2, b.y + b.height / 2);
    const first = over.find((x) => x.matches('iframe, [data-testid="pointer-shield"]'));
    return first?.tagName === 'DIV' && getComputedStyle(first).backgroundColor !== 'rgba(0, 0, 0, 0)';
  });

async function watchPointer(f: Frame): Promise<void> {
  await f.evaluate(() => {
    const w = window as unknown as { __ptr: string[] };
    w.__ptr = [];
    for (const t of [
      'pointerdown',
      'pointermove',
      'pointerup',
      'pointerover',
      'pointerenter',
      'pointercancel',
      'mousedown',
      'mousemove',
      'mouseup',
      'mouseover',
      'click',
      'touchstart',
      'touchmove',
      'touchend',
    ])
      addEventListener(t, (e) => w.__ptr.push(e.type), true);
  });
}
const seen = (f: Frame) => f.evaluate(() => (window as unknown as { __ptr: string[] }).__ptr.slice());

// a1 is given the keys, so no focus-guard cover sits over it: only the drag's
// cover is between the hostile app and the pointer.
async function setup(page: Page, size = { width: 1440, height: 900 }) {
  await holdable(page);
  await page.setViewportSize(size);
  await signIn(page, 'u1', '/workspaces');
  await open(page, RES.termA);
  await splitPane(page, RES.termA);
  await open(page, RES.a1);
  await expect(workspace(page).getByTestId('pane-head')).toHaveCount(2);
  const term = await resourceFrame(page, RES.termA);
  await expect(term.locator('.lem-test-rows')).toContainText('$');
  const app = await contentFrame(page, RES.a1);
  const conn = await resourceFrame(page, RES.a1);
  // Until the frame has the keys: a new tab's give comes once its frame is
  // up, and one landing mid-drag blurs this window, which ends the drag. By a key: resized, Chromium
  // tells the app again of a pointer that has been over it.
  await workspace(page).getByRole('button', { name: 'Type in app one on alpha' }).press('Enter');
  await expect.poll(() => conn.evaluate(() => document.hasFocus())).toBe(true);
  await expect(page.getByTestId(`cover-${RES.a1.id}`)).toHaveCount(0);
  await page.waitForTimeout(SETTLE_MS + 100);
  await watchPointer(app);
  await watchPointer(conn);
  return { app, conn };
}

async function drag(page: Page, from: { x: number; y: number }, path: { x: number; y: number }[], end: 'up' | 'escape' = 'up') {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  for (const p of path) await page.mouse.move(p.x, p.y, { steps: 6 });
  if (end === 'escape') await page.keyboard.press('Escape');
  await page.mouse.up();
}

test.describe('the cover', () => {
  test('a header dragged over a hostile app: the app sees no pointer event, the drop moves the pane', async ({ page }) => {
    const { app, conn } = await setup(page);
    const h = await boxOf(page, head(page, RES.termA).getByTestId('pane-name'));
    const a = await boxOf(page, slot(page, RES.a1));
    await drag(page, { x: h.x + h.width / 2, y: h.y + h.height / 2 }, [
      { x: a.x + a.width / 2, y: a.y + a.height / 2 },
      { x: a.x + a.width * 0.3, y: a.y + a.height * 0.6 },
      { x: a.x + a.width - 10, y: a.y + a.height / 2 },
    ]);
    // Read before the settle ends: the pointer rests over the app.
    expect(await seen(app), "the app saw the header's drag").toEqual([]);
    expect(await seen(conn), "the app's frame saw the header's drag").toEqual([]);
    await expect
      .poll(async () => (await boxOf(page, slot(page, RES.termA))).x)
      .toBeGreaterThan((await boxOf(page, slot(page, RES.a1))).x);
  });

  test('a divider dragged across a hostile app: the app sees no pointer event', async ({ page }) => {
    const { app, conn } = await setup(page);
    const d = await boxOf(page, workspace(page).getByTestId('divider'));
    const a = await boxOf(page, slot(page, RES.a1));
    await drag(page, { x: d.x + d.width / 2, y: d.y + d.height / 2 }, [
      { x: a.x + a.width * 0.5, y: d.y + d.height / 2 },
      { x: a.x + a.width * 0.2, y: d.y + d.height / 3 },
    ]);
    expect(await seen(app), "the app saw the divider's drag").toEqual([]);
    expect(await seen(conn), "the app's frame saw the divider's drag").toEqual([]);
  });

  test('mid-drag all three parts are there: capture on the handle, the cover on top, no slot taking the pointer', async ({ page }) => {
    await setup(page);
    const h = await boxOf(page, head(page, RES.termA).getByTestId('pane-name'));
    const a = await boxOf(page, slot(page, RES.a1));
    await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
    await page.mouse.down();
    await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2, { steps: 8 });
    const at = { x: a.x + a.width / 2, y: a.y + a.height / 2 };
    expect(
      await head(page, RES.termA).getAttribute('data-captured'),
      'the header did not hold the pointer',
    ).toBe('true');
    expect(
      await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.getAttribute('data-testid') ?? null, at),
      'no cover over the app mid-drag',
    ).toBe('drag-cover');
    for (const r of [RES.a1, RES.termA])
      expect(await shielded(page, r), 'a slot took the pointer mid-drag').toBe(true);
    await page.keyboard.press('Escape');
    await page.mouse.up();
    await expect(page.getByTestId('drag-cover')).toHaveCount(0);
    await expect.poll(() => shielded(page, RES.a1)).toBe(false);
    expect((await boxOf(page, slot(page, RES.termA))).x).toBeLessThan((await boxOf(page, slot(page, RES.a1))).x);
  });

  test('a press on a header, before it moves: no slot takes the pointer', async ({ page }) => {
    await setup(page);
    const h = await boxOf(page, head(page, RES.termA).getByTestId('pane-name'));
    await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
    await page.mouse.down();
    expect(await shielded(page, RES.a1), 'a slot took the pointer during a press on a handle').toBe(true);
    await page.mouse.up();
  });
});

async function pickStyle(page: Page, style: 'Comfortable' | 'Compact') {
  await (await accountItem(page, style)).click();
  await page.keyboard.press('Escape');
  await expect(workspace(page).getByTestId('panes')).toHaveAttribute('data-style', style.toLowerCase());
  await menusSettled(page);
}

test('Compact: one line between two panes, none around them, and a divider wider than the line it draws', async ({ page }) => {
  await setup(page);
  await pickStyle(page, 'Compact');
  await splitPane(page, RES.a1, 'Split down');
  await open(page, RES.a2);
  const panes = workspace(page).getByTestId('panes');
  await expect(panes).not.toHaveAttribute('data-settling', 'true');
  const box = await boxOf(page, panes);
  const beside = await boxOf(page, page.getByTestId('workspace-list-sidebar').locator('xpath=ancestor::aside'));
  const { width, height } = page.viewportSize() ?? { width: 0, height: 0 };
  expect(box, 'the panes are inset from the edges of their area').toEqual({
    x: beside.x + beside.width,
    y: 0,
    width: width - beside.width,
    height,
  });
  const [left, above, below] = [
    await boxOf(page, slot(page, RES.termA).locator('iframe').first()),
    await boxOf(page, slot(page, RES.a1).locator('iframe').first()),
    await boxOf(page, slot(page, RES.a2).locator('iframe').first()),
  ];
  const under = await boxOf(page, head(page, RES.a2));
  expect(left.x, 'a gap at the left edge').toBe(box.x);
  expect(above.x - (left.x + left.width), 'between two frames side by side').toBe(1);
  expect(under.y - (above.y + above.height), 'between a frame and the bar under it').toBe(1);
  expect([above.x + above.width, below.x + below.width], 'a gap at the right edge').toEqual([width, width]);
  expect([left.y + left.height, below.y + below.height], 'a gap at the bottom edge').toEqual([height, height]);
  // What shows through the 1 px is the panes' own colour, the border's.
  expect(
    await panes.evaluate((e) => getComputedStyle(e).backgroundColor === getComputedStyle(e).borderTopColor),
    'the line is not of the border colour',
  ).toBe(true);
  for (const r of [RES.termA, RES.a1, RES.a2])
    for (const part of [head(page, r), slot(page, r)])
      expect(
        await part.evaluate((e) => {
          const s = getComputedStyle(e);
          return [s.borderRadius, s.borderWidth, s.padding];
        }),
        `${r.label} draws an edge of its own`,
      ).toEqual(['0px', '0px', '0px']);
  // The pane with the keys is told by its bar: a ring would be a second line beside the border.
  await expect(head(page, RES.a2)).toHaveAttribute('data-tone', 'active');
  const bar = (r: Res) => head(page, r).evaluate((e) => getComputedStyle(e).backgroundColor);
  expect(await bar(RES.a2), 'its bar is as the others').not.toBe(await bar(RES.a1));
  expect(
    await panes.locator(':scope > *').evaluateAll((els) => els.filter((e) => getComputedStyle(e).boxShadow !== 'none').length),
    'a ring is drawn over a pane',
  ).toBe(0);
  const upright = workspace(page).locator('[data-testid="divider"][aria-orientation="vertical"]');
  const y = left.y + left.height / 2;
  for (const x of [above.x - 4, above.x + 3])
    expect(
      await upright.evaluate((e, at) => e === document.elementFromPoint(at.x, at.y), { x, y }),
      'the divider is no wider than its line',
    ).toBe(true);
  await drag(page, { x: above.x + 2.5, y }, [{ x: above.x - 97.5, y }]);
  await expect.poll(async () => (await boxOf(page, slot(page, RES.a1))).x).toBe(above.x - 100);
});

test('Focus is drawn as Compact is, whatever the style kept under it', async ({ page }) => {
  await setup(page);
  await pickStyle(page, 'Comfortable');
  await (await accountItem(page, 'Focus')).click();
  const panes = workspace(page).getByTestId('panes');
  await expect(panes).toHaveAttribute('data-style', 'focus');
  await expect(panes).not.toHaveAttribute('data-settling', 'true');
  expect(await boxOf(page, panes)).toEqual({ x: 0, y: 0, width: 1440, height: 900 });
  const left = await boxOf(page, slot(page, RES.termA).locator('iframe').first());
  const right = await boxOf(page, slot(page, RES.a1).locator('iframe').first());
  expect([left.x, left.y + left.height, right.x + right.width], 'a gap at an edge').toEqual([0, 900, 1440]);
  expect(right.x - (left.x + left.width), 'between two frames').toBe(1);
});

test("someone else's pane: in Compact its bar's top edge says so, with the keys and without, and no line is drawn round it", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openAsViewer(page);
  await ownToo(page);
  await splitPane(page, RES.termA);
  await open(page, RES.termB);
  // Both are named "shell".
  const bar = (r: Res) => workspace(page).getByTestId('pane-head').filter({ has: page.getByTestId(`tab-${r.id}`) });
  for (const keys of [RES.termB, RES.termA]) {
    await pickStyle(page, 'Compact');
    await activate(page, keys);
    await expect(bar(keys)).toHaveAttribute('data-tone', 'active');
    const edge = await boxOf(page, bar(RES.termA).getByTestId('share-edge'));
    const b = await boxOf(page, bar(RES.termA));
    expect(edge, 'not the top edge of the bar').toEqual({ ...b, height: 2 });
    await expect(bar(RES.termB).getByTestId('share-edge'), "the user's own pane is marked").toHaveCount(0);
    await expect(page.getByTestId('share-ring'), 'a second line beside the border').toHaveCount(0);
    const sky = await bar(RES.termA).getByTestId('share-edge').evaluate((e) => getComputedStyle(e).backgroundColor);
    await pickStyle(page, 'Comfortable');
    await expect(page.getByTestId('share-edge')).toHaveCount(0);
    await pressChrome(page);
    await expect(bar(RES.termA)).toHaveAttribute('data-tone', 'plain');
    await expect.poll(() => bar(RES.termA).evaluate((e) => getComputedStyle(e).borderTopColor), { message: 'Comfortable lost its ring' }).toBe(sky);
  }
});

test('Comfortable: a divider takes the pointer over its whole hit area, and that area overlaps no frame', async ({ page }) => {
  await setup(page);
  await pickStyle(page, 'Comfortable');
  const d = await boxOf(page, workspace(page).getByTestId('divider'));
  expect(d.width, 'the hit area is 8 px on a fine pointer').toBeGreaterThanOrEqual(8);
  for (const r of [RES.termA, RES.a1]) {
    const f = await boxOf(page, slot(page, r).locator('iframe').first());
    const apart = f.x + f.width <= d.x + 0.5 || d.x + d.width <= f.x + 0.5;
    expect(apart, `the divider's hit area overlaps ${r.label}'s frame`).toBe(true);
  }
  for (const x of [d.x + 0.5, d.x + d.width - 0.5])
    expect(
      await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.getAttribute('data-testid') ?? null, { x, y: d.y + d.height / 2 }),
      "a point of the divider's hit area is not the divider's",
    ).toBe('divider');
});

test.describe('touch', () => {
  test.use({ hasTouch: true });

  test('a coarse pointer, Comfortable: the divider takes 24 px, still over no frame', async ({ page }) => {
    await setup(page);
    await pickStyle(page, 'Comfortable');
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), 'the pointer is coarse').toBe(true);
    const d = await boxOf(page, workspace(page).getByTestId('divider'));
    expect(d.width, 'the hit area is under 24 px on a coarse pointer').toBeGreaterThanOrEqual(24);
    for (const r of [RES.termA, RES.a1]) {
      const f = await boxOf(page, slot(page, r).locator('iframe').first());
      const apart = f.x + f.width <= d.x + 0.5 || d.x + d.width <= f.x + 0.5;
      expect(apart, `the divider's hit area overlaps ${r.label}'s frame`).toBe(true);
    }
  });

  test('a coarse pointer, Compact: the divider takes 24 px, 11.5 of them over the frame at each side', async ({ page }) => {
    await setup(page);
    await pickStyle(page, 'Compact');
    const d = await boxOf(page, workspace(page).getByTestId('divider'));
    const left = await boxOf(page, slot(page, RES.termA).locator('iframe').first());
    const right = await boxOf(page, slot(page, RES.a1).locator('iframe').first());
    expect(right.x - (left.x + left.width)).toBe(1);
    expect([d.width, left.x + left.width - d.x, d.x + d.width - right.x]).toEqual([24, 11.5, 11.5]);
  });

  test('a second finger on another handle starts nothing, and its release ends nothing', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'touch moves are sent through the DevTools protocol');
    await setup(page);
    const h = await boxOf(page, head(page, RES.termA).getByTestId('pane-name'));
    const d = await boxOf(page, workspace(page).getByTestId('divider'));
    const a = await boxOf(page, slot(page, RES.a1));
    const cdp = await page.context().newCDPSession(page);
    const p0 = { id: 0, x: h.x + h.width / 2, y: h.y + h.height / 2 };
    const p1 = { id: 1, x: d.x + d.width / 2, y: d.y + d.height / 2 };
    const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', points: { id: number; x: number; y: number }[]) =>
      cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points });
    const panes = workspace(page).getByTestId('panes');
    await touch('touchStart', [p0]);
    await expect(panes).toHaveAttribute('data-dragging', 'press');
    await touch('touchStart', [p0, p1]);
    // In the protocol, a touch left out of the list is released.
    await touch('touchMove', [p0]);
    await page.waitForTimeout(100);
    expect(await panes.getAttribute('data-dragging'), "the second finger ended the first one's press").toBe('press');
    expect(await shielded(page, RES.a1), 'a slot took the pointer while the first finger still pressed').toBe(true);
    const to = { x: a.x + a.width * 0.85, y: a.y + a.height / 2 };
    for (let i = 1; i <= 12; i++)
      await touch('touchMove', [{ id: 0, x: p0.x + ((to.x - p0.x) * i) / 12, y: p0.y + ((to.y - p0.y) * i) / 12 }]);
    await expect(panes).toHaveAttribute('data-dragging', 'move');
    await touch('touchEnd', []);
    await expect
      .poll(async () => (await boxOf(page, slot(page, RES.termA))).x)
      .toBeGreaterThan((await boxOf(page, slot(page, RES.a1))).x);
  });

  test('a header dragged by touch over a hostile app: the app sees no event, the drop moves the pane', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'touch moves are sent through the DevTools protocol');
    const { app, conn } = await setup(page);
    const h = await boxOf(page, head(page, RES.termA).getByTestId('pane-name'));
    const a = await boxOf(page, slot(page, RES.a1));
    const cdp = await page.context().newCDPSession(page);
    const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', x = 0, y = 0) =>
      cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
    const from = { x: h.x + h.width / 2, y: h.y + h.height / 2 };
    const to = { x: a.x + a.width * 0.85, y: a.y + a.height / 2 };
    await touch('touchStart', from.x, from.y);
    for (let i = 1; i <= 20; i++) await touch('touchMove', from.x + ((to.x - from.x) * i) / 20, from.y + ((to.y - from.y) * i) / 20);
    await expect(workspace(page).getByTestId('drop-outline')).toHaveAttribute('data-zone', 'right');
    await touch('touchEnd');
    expect(await seen(app), 'the app saw the touch drag').toEqual([]);
    expect(await seen(conn), "the app's frame saw the touch drag").toEqual([]);
    await expect
      .poll(async () => (await boxOf(page, slot(page, RES.termA))).x)
      .toBeGreaterThan((await boxOf(page, slot(page, RES.a1))).x);
  });
});

test.describe('the settle', () => {
  test('a click right after a drop lands in no frame; after the settle the frame has the pointer', async ({ page }) => {
    const { app } = await setup(page);
    const h = await boxOf(page, head(page, RES.termA).getByTestId('pane-name'));
    const a = await boxOf(page, slot(page, RES.a1));
    const moved = await held(page, async () => {
      // termA dropped on a1's centre: they swap; a1 is now on the left.
      await drag(page, { x: h.x + h.width / 2, y: h.y + h.height / 2 }, [{ x: a.x + a.width / 2, y: a.y + a.height / 2 }]);
      const moved = await boxOf(page, slot(page, RES.a1));
      expect(moved.x).toBeLessThan(a.x);
      await page.mouse.click(moved.x + moved.width / 2, moved.y + moved.height / 2);
      expect(
        (await seen(app)).filter((t) => t === 'pointerdown' || t === 'click'),
        'a click within the settle reached the app moved under it',
      ).toEqual([]);
      return moved;
    });
    await expect(workspace(page).getByTestId('panes')).not.toHaveAttribute('data-settling', 'true');
    await activate(page, RES.a1);
    // The pane takes the pointer a moment after the cover goes; on Chromium a
    // single click sent at once can be lost, so retry.
    await expect
      .poll(async () => {
        await page.mouse.click(moved.x + moved.width / 2, moved.y + moved.height / 2);
        return (await seen(app)).includes('pointerdown');
      })
      .toBe(true);
  });

  test('a header a change moved under the pointer: a click on it within the settle gives its pane no keys', async ({ page }) => {
    await setup(page);
    await activate(page, RES.termA);
    await page.waitForTimeout(SETTLE_MS + 100);
    // The steps bring a1's header under where the user is about to click.
    const sep = workspace(page).getByTestId('divider');
    await sep.focus();
    const n = await held(page, async () => {
      for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowRight');
      await expect(sep).toHaveAttribute('aria-valuenow', '65');
      const n = await boxOf(page, head(page, RES.a1).getByTestId('pane-name'));
      await page.mouse.click(n.x + n.width / 2, n.y + n.height / 2);
      await page.waitForTimeout(400);
      await expect(slot(page, RES.a1), 'the click within the settle gave the pane moved under it the keys').not.toHaveAttribute(
        'data-keys',
        'true',
      );
      return n;
    });
    await expect(page.getByTestId(`cover-${RES.a1.id}`)).toHaveCount(1);
    await expect(workspace(page).getByTestId('panes')).not.toHaveAttribute('data-settling', 'true');
    await expect(head(page, RES.a1)).not.toHaveAttribute('data-inert', 'true');
    await expect(slot(page, RES.a1), 'the click within the settle gave the pane moved under it the keys after it').not.toHaveAttribute(
      'data-keys',
      'true',
    );
    await page.mouse.click(n.x + n.width / 2, n.y + n.height / 2);
    await expect(slot(page, RES.a1)).toHaveAttribute('data-keys', 'true');
  });

  test('the same after a change that is no drag: a divider stepped from the keyboard', async ({ page }) => {
    const { app } = await setup(page);
    const before = await boxOf(page, slot(page, RES.a1));
    await workspace(page).getByTestId('divider').focus();
    await held(page, async () => {
      await page.keyboard.press('Home');
      await expect.poll(async () => (await boxOf(page, slot(page, RES.a1))).x).toBeLessThan(before.x);
      const now = await boxOf(page, slot(page, RES.a1));
      await page.mouse.click(now.x + 20, now.y + now.height / 2);
      expect(
        (await seen(app)).filter((t) => t === 'pointerdown' || t === 'click'),
        'a click within the settle reached the app',
      ).toEqual([]);
    });
  });
});

test.describe('frames and sizes', () => {
  test('no layout action moves, re-creates or reloads a frame', async ({ page }) => {
    const { app, conn } = await setup(page);
    const term = await resourceFrame(page, RES.termA);
    for (const f of [app, conn, term]) await f.evaluate(() => ((window as unknown as { __alive: number }).__alive = 1));
    // A move of a node within its parent shows as a removal and an addition.
    await page.evaluate(() => {
      const w = window as unknown as { __frames: Element[]; __moved: string[] };
      w.__frames = [...document.querySelectorAll('iframe')];
      w.__moved = [];
      const holds = (n: Node) => n instanceof Element && (n.tagName === 'IFRAME' || n.querySelector('iframe') !== null);
      new MutationObserver((records) => {
        for (const r of records) {
          for (const n of r.removedNodes) if (holds(n)) w.__moved.push(`removed ${(n as Element).outerHTML.slice(0, 80)}`);
          for (const n of r.addedNodes) if (holds(n)) w.__moved.push(`added ${(n as Element).outerHTML.slice(0, 80)}`);
        }
      }).observe(document.body, { childList: true, subtree: true });
    });
    const check = async (what: string) => {
      const r = await page.evaluate(() => {
        const w = window as unknown as { __frames: Element[]; __moved: string[] };
        const now = [...document.querySelectorAll('iframe')];
        return {
          same: w.__frames.length === now.length && w.__frames.every((e, i) => e === now[i] && e.isConnected),
          moved: w.__moved.slice(),
        };
      });
      expect(r.moved, `${what} moved or re-created a frame`).toEqual([]);
      expect(r.same, `${what} changed the frames or their order`).toBe(true);
    };
    // A press on a header waits out the settle, as a user's would: through
    // it the headers take no pointer.
    const settled = () => expect(workspace(page).getByTestId('panes')).not.toHaveAttribute('data-settling', 'true');
    const centreOf = async (l: ReturnType<Page['getByTestId']>) => {
      const b = await boxOf(page, l);
      return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
    };
    await splitPane(page, RES.a1, 'Split down');
    await check('split');
    await choosePane(page, RES.termA);
    await head(page, RES.termA).getByRole('button', { name: 'Zoom' }).click();
    await head(page, RES.termA).getByRole('button', { name: 'Unzoom' }).click();
    await check('zoom');
    // Each drag is asserted to have happened, so a missed one cannot pass.
    await settled();
    await drag(page, await centreOf(head(page, RES.termA).getByTestId('pane-name')), [await centreOf(slot(page, RES.a1))]);
    await expect
      .poll(async () => (await boxOf(page, slot(page, RES.termA))).x, { message: 'the swap did not happen' })
      .toBeGreaterThan((await boxOf(page, slot(page, RES.a1))).x);
    await check('a swap');
    const ws = await boxOf(page, workspace(page).getByTestId('panes'));
    await settled();
    await drag(page, await centreOf(head(page, RES.termA).getByTestId('pane-name')), [{ x: ws.x + ws.width / 2, y: ws.y + ws.height - 5 }]);
    await expect
      .poll(async () => (await boxOf(page, slot(page, RES.termA))).width, { message: 'the edge drop did not happen' })
      .toBeGreaterThan(ws.width - 20);
    expect((await boxOf(page, slot(page, RES.termA))).y).toBeGreaterThan((await boxOf(page, slot(page, RES.a1))).y);
    await check('an edge drop');
    await workspace(page).getByTestId('divider').first().focus();
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    await page.waitForTimeout(500);
    await check('a keyboard step');
    await page.getByRole('button', { name: 'New workspace' }).first().click();
    await page.getByRole('button', { name: /workspace 1 of 2/ }).click();
    await page.waitForTimeout(SETTLE_MS + 100);
    await settled();
    await drag(page, await centreOf(head(page, RES.a1).getByTestId('pane-name')), [
      await centreOf(page.locator('[data-ws-entry]').nth(1)),
    ]);
    await expect(page.getByRole('button', { name: /workspace 2 of 2/ }), 'the pane was not followed').toHaveAttribute('aria-current', 'true');
    await expect(slot(page, RES.a1)).toBeVisible();
    await expect(slot(page, RES.a1), 'the pane moved has no keys').toHaveAttribute('data-keys', 'true');
    await check('a drop on another workspace');
    await page.getByRole('button', { name: /workspace 1 of 2/ }).click();
    await expect(slot(page, RES.a1)).toBeHidden();
    await check('a workspace switch');
    const first = await boxOf(page, page.locator('[data-ws-entry]').nth(0));
    await drag(page, await centreOf(page.locator('[data-ws-entry]').nth(1)), [{ x: first.x + first.width / 2, y: first.y + 2 }]);
    await expect(page.getByRole('button', { name: /workspace 2 of 2/ })).toHaveAttribute('aria-current', 'true');
    await check('a reorder');
    for (const f of [app, conn, term])
      expect(await f.evaluate(() => (window as unknown as { __alive?: number }).__alive), 'a frame reloaded').toBe(1);
  });

  test('a terminal moved to another workspace from its menu: shown there with the keys, on the connection it had', async ({ page }) => {
    const { app } = await setup(page);
    const term = await resourceFrame(page, RES.termA);
    await term.evaluate(() => ((window as unknown as { __alive: number }).__alive = 1));
    await page.getByRole('button', { name: 'New workspace' }).first().click();
    await page.getByRole('button', { name: /workspace 1 of 2/ }).click();
    await expect(slot(page, RES.termA)).toBeVisible();
    const t0 = Date.now();
    await paneItem(page, RES.termA, 'Move');
    await page.getByRole('menuitem', { name: 'Move to New workspace', exact: true }).click();
    await expect(page.getByRole('button', { name: /workspace 2 of 2/ })).toHaveAttribute('aria-current', 'true');
    await expect(slot(page, RES.termA)).toBeVisible();
    await expect(slot(page, RES.a1)).toBeHidden();
    await expect(slot(page, RES.termA)).toHaveAttribute('data-keys', 'true');
    await expect.poll(() => term.evaluate(() => document.hasFocus())).toBe(true);
    await page.keyboard.type('whoami');
    const typed = async () =>
      (await hostLog('stdin')).filter((l) => l.at >= t0 && l.terminal === RES.termA.id).map((l) => String(l.data)).join('');
    await expect.poll(typed).toBe('whoami');
    expect((await hostLog('syn')).filter((l) => l.at >= t0), 'the move connected anew').toEqual([]);
    expect(await term.evaluate(() => (window as unknown as { __alive?: number }).__alive), 'the terminal reloaded').toBe(1);
    expect(await seen(app), 'the app left behind saw the press').toEqual([]);
  });

  test('a divider stepped from the keyboard: the terminal’s engine is told once, after the last step', async ({ page }) => {
    await setup(page);
    await page.waitForTimeout(500);
    const before = (await hostLog('resize')).length;
    await workspace(page).getByTestId('divider').focus();
    // Four steps left: termA from 50 % to 30 %, each pane still past the fit rule's 280 px.
    for (let i = 0; i < 4; i++) {
      await page.keyboard.press('ArrowLeft');
      await page.waitForTimeout(100);
    }
    await page.waitForTimeout(1500);
    const sent = (await hostLog('resize')).length - before;
    expect(sent, '[regression] the terminal was resized at each key press').toBeLessThanOrEqual(2);
    expect(sent).toBeGreaterThanOrEqual(1);
  });

  test('a divider dragged live: the panes follow the pointer; the terminal’s engine is told once per rest, not per step', async ({ page }) => {
    await setup(page);
    await page.waitForTimeout(500);
    const before = (await hostLog('resize')).length;
    // A loaded WebKit can measure late, leaving the divider 0 px tall at the
    // box's corner: press it only once it stands at a1's left edge.
    const divider = workspace(page).getByTestId('divider');
    await expect
      .poll(async () => {
        const [b, a] = [await boxOf(page, divider), await boxOf(page, head(page, RES.a1))];
        return b.height > 0 && a.x >= b.x && a.x <= b.x + b.width + 8;
      })
      .toBe(true);
    const d = await boxOf(page, divider);
    const a0 = await boxOf(page, head(page, RES.a1));
    await page.mouse.move(d.x + d.width / 2, d.y + d.height / 2);
    await page.mouse.down();
    for (let i = 1; i <= 60; i++) await page.mouse.move(d.x + d.width / 2 + i * 4, d.y + d.height / 2);
    expect((await boxOf(page, head(page, RES.a1))).x).toBeGreaterThan(a0.x + 100);
    await page.mouse.up();
    await page.waitForTimeout(1500);
    const sent = (await hostLog('resize')).length - before;
    expect(sent, '[regression] the terminal was resized at each step').toBeLessThanOrEqual(2);
    expect(sent).toBeGreaterThanOrEqual(1);
  });

  for (const [theme, colour] of [
    ['Solarized Light', 'rgb(253, 246, 227)'],
    ['Dracula', 'rgb(40, 42, 54)'],
  ] as const)
    test(`a terminal made wider by its divider: what it does not fill yet is ${theme}'s colour`, async ({ page }) => {
      await setup(page);
      await setTheme(page, theme);
      await drawn(page);
      const d = await boxOf(page, workspace(page).getByTestId('divider'));
      await page.mouse.move(d.x + d.width / 2, d.y + d.height / 2);
      await page.mouse.down();
      await expect(async () => {
        await page.mouse.move(d.x + 100, d.y + d.height / 2);
        await page.mouse.move(d.x + 200, d.y + d.height / 2);
        const [pane, frame] = await slot(page, RES.termA).evaluate((e) => [e, e.querySelector('iframe')!].map((x) => x.getBoundingClientRect().right));
        expect(pane! - frame!, 'the terminal fills its pane: there is nothing behind it to see').toBeGreaterThan(50);
      }).toPass();
      expect(await slot(page, RES.termA).evaluate((e) => getComputedStyle(e).backgroundColor)).toBe(colour);
      await page.mouse.up();
    });
});

test.describe('the controls of a pane the user is not in', () => {
  const CONTROLS = ['New pane', 'Zoom', 'Close pane'];
  const control = (page: Page, r: Res, name: string) => head(page, r).getByRole('button', { name, exact: true });
  // Each control drawn, and each that the browser would give a press to.
  const state = async (page: Page, r: Res, names = CONTROLS) => {
    const drawn: string[] = [];
    const pressed: string[] = [];
    for (const name of names) {
      const s = await control(page, r, name).evaluate((el) => {
        const b = el.getBoundingClientRect();
        const hit = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2);
        return { drawn: el.checkVisibility({ opacityProperty: true }), pressed: hit !== null && el.contains(hit) };
      });
      if (s.drawn) drawn.push(name);
      if (s.pressed) pressed.push(name);
    }
    return { drawn, pressed };
  };
  // Playwright gives a move over another site's frame to that frame alone. A real pointer's entry
  // and exit are told to the page too, so here it goes in and out by the pane's header.
  const toHead = async (page: Page, r: Res) => {
    const b = await boxOf(page, head(page, r));
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  };
  const all = { drawn: CONTROLS, pressed: CONTROLS };
  const none = { drawn: [], pressed: [] };

  test('out of sight and reach at rest; there, in the same place, with the pointer anywhere over the pane', async ({ page }) => {
    await setup(page);
    const t = await boxOf(page, slot(page, RES.termA));
    await toHead(page, RES.a1);
    expect(await state(page, RES.termA), 'at rest').toEqual(none);
    expect(await state(page, RES.a1), 'the pane the user is in').toEqual(all);
    const name = await boxOf(page, head(page, RES.termA).getByTestId('pane-name'));

    await page.mouse.move(t.x + t.width / 2, t.y + t.height - 40);
    await expect.poll(() => state(page, RES.termA), { message: 'over the body' }).toEqual(all);
    expect(await boxOf(page, head(page, RES.termA).getByTestId('pane-name')), 'the name moved').toEqual(name);
    await page.waitForTimeout(500); // wait-ok: that they stay has no event
    expect(await state(page, RES.termA), 'at rest over the body').toEqual(all);

    await toHead(page, RES.a1);
    await expect.poll(() => state(page, RES.termA), { message: 'the pointer left' }).toEqual(none);

    await control(page, RES.termA, 'Close pane').focus();
    await page.keyboard.press('Shift+Tab');
    await expect(control(page, RES.termA, 'Zoom')).toBeFocused();
    expect(await state(page, RES.termA), 'the keyboard on one').toEqual(all);
    await head(page, RES.a1).getByTestId('pane-name').focus();
    expect(await state(page, RES.termA)).toEqual(none);

    await page.mouse.move(t.x + t.width / 2, t.y + t.height - 40);
    await control(page, RES.termA, 'Close pane').click();
    await expect(slot(page, RES.termA)).toHaveCount(0);
  });

  test('New pane opens an empty one along the longer side, its field with the keys; pressed again it leads there', async ({ page }) => {
    await setup(page);
    const t = await boxOf(page, slot(page, RES.termA));
    expect(t.height).toBeGreaterThan(t.width);
    await page.mouse.move(t.x + t.width / 2, t.y + t.height / 2);
    await control(page, RES.termA, 'New pane').click();
    const empty = workspace(page).getByTestId('empty-pane');
    const field = empty.getByRole('textbox', { name: 'Open a terminal or app here' });
    await expect(field).toBeFocused();
    const e = await boxOf(page, empty);
    expect(e.x).toBe(t.x);
    expect(e.y).toBeGreaterThan(t.y);
    await page.keyboard.type(RES.a2.label);
    await expect(field).toHaveValue(RES.a2.label);
    await expect(workspace(page).getByTestId('panes')).not.toHaveAttribute('data-settling', 'true');
    await choosePane(page, RES.a1);
    await expect(field).not.toBeFocused();
    await control(page, RES.a1, 'New pane').click();
    await expect(field).toBeFocused();
    await expect(empty).toHaveCount(1);
    await expect(workspace(page).getByTestId('pane-head')).toHaveCount(3);
  });

  test('a press on the bar keeps them; a drag puts them away', async ({ page }) => {
    await setup(page);
    const n = await boxOf(page, head(page, RES.termA).getByTestId('pane-name'));
    await page.mouse.move(n.x + n.width / 2, n.y + n.height / 2);
    await expect.poll(() => state(page, RES.termA)).toEqual(all);
    await page.mouse.down();
    await page.waitForTimeout(100); // wait-ok: that they stay has no event
    expect(await state(page, RES.termA), 'the press put them away').toEqual(all);
    await page.mouse.move(n.x + n.width / 2 + 30, n.y + n.height / 2, { steps: 4 });
    await expect(page.getByTestId('drag-cover')).toBeVisible();
    expect((await state(page, RES.termA)).drawn, 'mid-drag').toEqual([]);
    await page.keyboard.press('Escape');
    await page.mouse.up();
  });

  test.describe('on a touch screen', () => {
    test.use({ hasTouch: true });
    test.beforeEach(() => agent.on());
    test.afterEach(() => agent.off());

    const NAMES = ['Agent', 'Terminal', ...CONTROLS];
    const seenAll = { drawn: NAMES, pressed: NAMES };
    const lit = (page: Page) => control(page, RES.termA, 'Terminal').getAttribute('aria-pressed');
    const start = async (page: Page) => {
      await agent.session();
      await agent.say(...STORY);
      await setup(page);
      await expect(control(page, RES.termA, 'Terminal')).toHaveAttribute('aria-pressed', 'true');
    };
    const rest = async (page: Page) => {
      await expect(workspace(page).getByTestId('panes')).not.toHaveAttribute('data-settling', 'true');
      await choosePane(page, RES.a1);
      await toHead(page, RES.a1);
      await expect.poll(() => state(page, RES.termA, NAMES)).toEqual(none);
    };
    const untouched = async (page: Page, what: string) => {
      await expect(head(page, RES.termA), what).toHaveAttribute('data-on', 'true');
      await page.waitForTimeout(400); // wait-ok: that nothing happens has no event
      await expect(workspace(page).getByTestId('pane-head'), what).toHaveCount(2);
      expect(await lit(page), what).toBe('true');
    };

    for (const style of ['Compact', 'Comfortable'])
      test(`${style}: a tap anywhere at a control at rest makes the pane the one, and presses none`, async ({ page }) => {
        await start(page);
        await (await accountItem(page, style)).click();
        if ((await page.getByRole('menu').count()) > 0) await page.keyboard.press('Escape');
        await menusSettled(page);
        const row = await boxOf(page, head(page, RES.termA));
        for (const name of NAMES) {
          const b = await boxOf(page, control(page, RES.termA, name));
          const x = b.x + b.width / 2;
          for (const [where, px, py] of [
            ['above', x, row.y + 2],
            ['centre', x, b.y + b.height / 2],
            ['below', x, row.y + row.height - 2],
            ['at its left', b.x - 1, b.y + b.height / 2],
          ] as const) {
            await rest(page);
            await page.touchscreen.tap(px, py);
            await untouched(page, `a tap ${where} of ${name}`);
          }
        }
        expect(await state(page, RES.termA, NAMES)).toEqual(seenAll);
      });

    test('a double tap’s second press is no control’s either; the next one is', async ({ page }) => {
      await start(page);
      for (const name of ['Agent', ...CONTROLS]) {
        await rest(page);
        const b = await boxOf(page, control(page, RES.termA, name));
        const [x, y] = [b.x + b.width / 2, b.y + b.height / 2];
        await held(page, async () => {
          await page.touchscreen.tap(x, y);
          await expect.poll(() => state(page, RES.termA, NAMES)).toEqual(seenAll);
          await page.touchscreen.tap(x, y);
          await untouched(page, `a double tap on ${name}`);
        });
      }
      const b = await boxOf(page, control(page, RES.termA, 'Close pane'));
      await page.waitForTimeout(600); // wait-ok: past DOUBLE_PRESS_MS, which has no event
      await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2);
      await expect(slot(page, RES.termA)).toHaveCount(0);
    });

    test('a tap on the status of pane mode ends it, and presses no control that comes in its place', async ({ page }) => {
      await start(page);
      for (const name of CONTROLS) {
        await choosePane(page, RES.termA);
        await expect(workspace(page).getByTestId('panes')).not.toHaveAttribute('data-settling', 'true');
        const b = await boxOf(page, control(page, RES.termA, name));
        await page.keyboard.press('Control+Shift+Space');
        await expect(head(page, RES.termA).getByTestId('pane-status')).toBeVisible();
        await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2);
        await expect(head(page, RES.termA).getByTestId('pane-status')).toHaveCount(0);
        await untouched(page, `a tap where ${name} comes`);
      }
    });
  });
});

test.describe('the fit rule, the drops, the keyboard', () => {
  test('a workspace that cannot give each pane 280 × 160 shows one pane, its tree kept', async ({ page }) => {
    await setup(page);
    await page.setViewportSize({ width: 800, height: 600 });
    await expect(workspace(page).getByTestId('panes')).toHaveAttribute('data-cramped', 'true');
    await expect(workspace(page).getByTestId('pane-head')).toHaveCount(1);
    await expect(workspace(page).getByTestId('pane-chip')).toHaveCount(2);
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(workspace(page).getByTestId('pane-head')).toHaveCount(2);
  });

  test('a split the box cannot fit is disabled: no action flips tiled panes to one at a time', async ({ page }) => {
    // About 750 px of panes: two side by side fit, a third beside them would not.
    await setup(page, { width: 1000, height: 700 });
    const right = page.getByRole('menuitem', { name: 'Split right' });
    const down = page.getByRole('menuitem', { name: 'Split down' });
    await paneItem(page, RES.termA, 'Move');
    await expect(right).toHaveAttribute('aria-disabled', 'true');
    await expect(down).not.toHaveAttribute('aria-disabled', 'true');
    await right.click({ force: true });
    await expect(workspace(page).getByTestId('pane-head')).toHaveCount(2);
    await expect(workspace(page).getByTestId('panes')).not.toHaveAttribute('data-cramped', 'true');
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(page.getByRole('menu')).toHaveCount(0);
    await paneItem(page, RES.termA, 'Move');
    await expect(right).not.toHaveAttribute('aria-disabled', 'true');
  });

  test('the five zones and the outer edges: each outline mid-drag, each drop where it said', async ({ page }) => {
    await setup(page);
    const h = await boxOf(page, head(page, RES.termA).getByTestId('pane-name'));
    const a = await boxOf(page, slot(page, RES.a1));
    const zones: [string, number, number][] = [
      ['left', 0.1, 0.5],
      ['right', 0.9, 0.5],
      ['top', 0.5, 0.1],
      ['bottom', 0.5, 0.9],
      ['centre', 0.5, 0.5],
    ];
    await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
    await page.mouse.down();
    for (const [z, fx, fy] of zones) {
      await page.mouse.move(a.x + a.width * fx, a.y + a.height * fy, { steps: 5 });
      await expect(workspace(page).getByTestId('drop-outline')).toHaveAttribute('data-zone', z);
    }
    const ws = await boxOf(page, workspace(page).getByTestId('panes'));
    await page.mouse.move(ws.x + ws.width / 2, ws.y + ws.height - 4, { steps: 5 });
    await expect(workspace(page).getByTestId('drop-outline')).toHaveAttribute('data-zone', 'edge-bottom');
    await page.mouse.up();
    await expect.poll(async () => (await boxOf(page, slot(page, RES.termA))).y).toBeGreaterThan(a.y + 50);
    expect((await boxOf(page, slot(page, RES.termA))).width).toBeGreaterThan(ws.width - 20);
  });

  test('the keyboard: headers in tree order, a separator that steps 5 %, the Move items', async ({ page }) => {
    await setup(page);
    const heads = await workspace(page).getByTestId('pane-head').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')));
    expect(heads).toEqual([`Terminal: ${RES.termA.label} on alpha`, `App: ${RES.a1.label} on alpha`]);
    const sep = workspace(page).getByRole('separator', { name: 'Resize panes' });
    await expect(sep).toHaveAttribute('aria-orientation', 'vertical');
    await expect(sep).toHaveAttribute('aria-valuenow', '50');
    await sep.focus();
    await page.keyboard.press('ArrowRight');
    await expect(sep).toHaveAttribute('aria-valuenow', '55');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    await expect(sep).toHaveAttribute('aria-valuenow', '45');
    await page.waitForTimeout(400);
    await paneItem(page, RES.termA, 'Move');
    await page.getByRole('menuitem', { name: 'Move right' }).click();
    await expect.poll(async () => (await boxOf(page, slot(page, RES.termA))).x).toBeGreaterThan((await boxOf(page, slot(page, RES.a1))).x);
    // Enter on a name opens its menu, the pane chosen or not.
    await head(page, RES.a1).getByTestId('pane-name').focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('menu', { name: nameOn(RES.a1) })).toBeVisible();
  });

  test('a phone: one pane at a time, the others and the workspaces in its menu, and the way Home', async ({ page }) => {
    await setup(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(workspace(page).getByTestId('pane-head')).toHaveCount(1);
    await expect(page.getByTestId('pane-chip')).toHaveCount(0);
    if ((await head(page, RES.termA).count()) === 1) await phoneShow(page, RES.a1);
    await phoneShow(page, RES.termA);
    await expect(slot(page, RES.a1)).toBeHidden();
    // To the edges of the screen, under the one row.
    const box = await boxOf(page, slot(page, RES.termA));
    expect([box.x, box.x + box.width]).toEqual([0, 390]);
    expect((await boxOf(page, head(page, RES.termA))).height).toBeLessThanOrEqual(45);
    await phoneMore(page).click();
    await page.getByRole('menuitem', { name: 'Workspaces' }).click();
    await page.getByRole('menuitem', { name: 'New workspace' }).click();
    await expect(workspace(page).getByTestId('empty-pane')).toBeVisible();
    await page.getByRole('button', { name: 'Home', exact: true }).click();
    await expect(page).toHaveURL(`${D}/`);
  });

  test('/workspace goes to /workspaces with the switch on', async ({ page }) => {
    await signIn(page, 'u1', '/workspace');
    await expect(page).toHaveURL(`${D}/workspaces`);
    await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: /^Workspaces/ })).toBeVisible();
  });
});
