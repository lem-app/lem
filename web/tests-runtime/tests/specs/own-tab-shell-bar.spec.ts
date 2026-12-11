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

// Lem's tab shell (ADR-0014 build step 4): the dashboard build's
// dist/__lem/tab, served on t<core> hosts by the fake CP's own-tab module
// (fakecp/tabs.mjs) with the tab API, while the global hooks "own-tab" and
// "lem-shell" are on. The dashboard's /tab/<label> is its own page (step 5,
// TabOpenPage): with no Workspace intent it asks, and its Open is armed.
//
// The bar and its marks: whose and which, the account, the connection, on
// a desktop and a phone, an owner's and a guest's.

import { expect, test, type Request } from '@playwright/test';
import { D, RES, SECURE, U1, U2, hostLog, originOf, setGlobalHooks, signIn } from '../lib/rt.ts';
import { ACCOUNT_FLOOR, guestOf, hostOf, live, measureBar, shellAt, tabOf, tabRt as rt, tabState, watchFrames, watchRequests, type ToFrame } from '../lib/tab-shell.ts';

test.beforeEach(async () => {
  await setGlobalHooks(['own-tab', 'lem-shell']);
  await rt('reset');
});

test.afterEach(async () => {
  await setGlobalHooks([]);
});

/** A request's headers as sent, all of them where the engine gives them
 * (WebKit's allHeaders never settles for some requests a service worker
 * or a frame made: then the headers the page set). */
async function headersOf(r: Request): Promise<Record<string, string>> {
  const late = new Promise<Record<string, string>>((resolve) => setTimeout(() => resolve(r.headers()), 3000));
  return Promise.race([r.allHeaders(), late]);
}

/** No secret the fake issued or was sent (codes, read tokens, nonces, key
 * thumbprints, open secrets, signatures) is in what the frames received. */
async function noSecretPosted(toFrame: ToFrame[], what: string): Promise<void> {
  const { secrets } = await tabState();
  expect(secrets.length).toBeGreaterThan(0);
  const text = JSON.stringify(toFrame);
  for (const s of secrets) expect(text.includes(s), `${SECURE} a tab secret was posted to the ${what} frame`).toBe(false);
}

test('TS-01: an owner opens an app in its own tab: one way in, the bar, the frame, the address /', async ({ page, context }) => {
  const reqs = watchRequests(context);
  const toFrame = await watchFrames(context);
  await signIn(page);
  const t0 = Date.now();
  const p = await shellAt(context, RES.a1);
  await live(p);
  expect(new URL(p.url()).pathname + new URL(p.url()).search + new URL(p.url()).hash, `${SECURE} the tab's address is not /`).toBe('/');
  // The user's own: no mark at all, as in the Workspace.
  await expect(p.getByTestId('tab-shared-mark'), `${SECURE} the user's own app was marked shared`).toHaveCount(0);
  await expect(p.getByTestId('guest-marker'), `${SECURE} the user's own app was marked shared`).toHaveCount(0);
  await expect(p.getByTestId('tab-resource')).toHaveText('app one');
  await expect(p.getByTestId('tab-machine')).toHaveText('alpha');
  await expect(p.getByTestId('tab-account')).toHaveText('Ada');
  await expect(p).toHaveTitle('app one · alpha');
  const ws = p.getByTestId('tab-workspace');
  await expect(ws).toHaveText('Workspaces');
  await expect(ws).toHaveAttribute('href', `${D}/workspace?m=${RES.a1.machine}&r=${RES.a1.id}`);
  await expect(ws).toHaveAttribute('target', '_blank');
  await expect(ws, `${SECURE} the Workspaces link keeps an opener`).toHaveAttribute('rel', 'noopener noreferrer');
  // The frame, as the dashboard frames an app: its sandbox, clipboard-write only.
  const frame = p.locator('iframe[title="App: app one"]');
  await expect(frame).toHaveAttribute('allow', 'clipboard-write; fullscreen');
  await expect(frame).toHaveAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals');
  await expect(frame).toHaveAttribute('src', `${await originOf(RES.a1)}/__bb/start`);
  await expect.poll(async () => (await hostLog('upstream')).filter((l) => l.at >= t0 && l.app === RES.a1.id).map((l) => l.path), { timeout: 20_000 }).toContain('/');
  const st = await tabState();
  expect(st.exchanges).toEqual([expect.objectContaining({ proof: true, ok: true })]);
  expect(st.rows).toEqual([expect.objectContaining({ host: await hostOf(RES.a1), state: 'live', keys: 1 })]);
  // OT-07: no secret leaves the t origin's own API, and no cookie or
  // referrer goes to it.
  const t = await hostOf(RES.a1);
  const sent = await Promise.all(reqs.map(async (r) => ({ r, h: await headersOf(r) })));
  for (const { r, h } of sent) {
    const u = new URL(r.url());
    u.hash = '';
    if (u.host === t && u.pathname.startsWith('/__lem/tab/')) {
      if (r.resourceType() === 'fetch') expect(h.referer, `${SECURE} the tab API was sent a referrer`).toBeUndefined();
      continue;
    }
    const seen = `${u.href} ${JSON.stringify(h)} ${r.postData() ?? ''}`;
    for (const s of st.secrets) expect(seen.includes(s), `${SECURE} a tab secret went to ${u.host}${u.pathname}`).toBe(false);
  }
  for (const r of st.requests) expect(r.cookie, `${SECURE} a cookie reached the tab API`).toBe(false);
  // Nothing posted to the frame carries a token, key, signature, nonce, code or secret.
  expect(toFrame.length).toBeGreaterThan(0);
  await noSecretPosted(toFrame, 'app');
  const init = toFrame.find((m) => m.data.t === 'init');
  expect(Object.keys(init?.data ?? {}).sort()).toEqual(['kind', 'machine_id', 'resource_id', 't', 'upstream', 'user_id', 'v']);
  for (const m of toFrame) expect(m.origin).toBe(await tabOf(RES.a1));
});

test('TS-02: a terminal in its own tab takes no path, and its frame is told nothing secret', async ({ page, context }) => {
  const toFrame = await watchFrames(context);
  await signIn(page);
  const p = await shellAt(context, RES.termA, '/some/path?x=1#y');
  await live(p);
  await expect(p.getByTestId('tab-interstitial')).toHaveCount(0);
  expect(new URL(p.url()).pathname).toBe('/');
  const init = toFrame.find((m) => m.data.t === 'init');
  expect(init?.data.path, `${SECURE} a terminal was given a path`).toBeUndefined();
  expect(init?.data.copy).toBe(false);
  expect(init?.data.copy_off).toBeUndefined();
  // Whatever the shell posts while the tab is up, not only at its start.
  await p.waitForTimeout(2000);
  await noSecretPosted(toFrame, 'terminal');
  await expect(p.locator('iframe[title="Terminal: shell"]')).toHaveAttribute('allow', 'clipboard-write');
});

/** A sharer's name at its longest: the wire's owner_name holds 128
 * characters (tab.me.response). */
const OWNER_LONG = 'Alexandria Montgomery-Featherstonehaugh '.repeat(4).slice(0, 127) + 'z';

test("TS-10c: on a phone the bar is one row as tall as the desktop's; More holds Program copy and Workspaces; the account stays in the bar", async ({ page, context }) => {
  await signIn(page);
  const p = await shellAt(context, RES.termA);
  await live(p);
  const shots = process.env.RT_SCREENS === '1';
  const measure = () => measureBar(p);
  await p.setViewportSize({ width: 1280, height: 720 });
  await p.waitForTimeout(200);
  const wide = await measure();
  await expect(p.getByTestId('tab-shared-mark'), `${SECURE} the user's own tab carries the whose mark at 1280 px`).toHaveCount(0);
  if (shots) await p.screenshot({ path: './results/screens/tab-bar-1280.png', clip: { x: 0, y: 0, width: 1280, height: 200 } });
  for (const width of [390, 320]) {
    await p.setViewportSize({ width, height: 844 });
    await p.waitForTimeout(200);
    const m = await measure();
    console.log(`the tab bar at ${width} px: ${m.bar} px tall (desktop ${wide.bar} px)`);
    expect(m.bar, `the bar at ${width} px is not the desktop's height`).toBe(wide.bar);
    expect(m.below, `the bar wraps at ${width} px`).toBe(0);
    expect(m.out, `a bar control is off the screen at ${width} px`).toBe(0);
    expect(m.sideways, `the tab page scrolls sideways at ${width} px`).toBe(false);
    await expect(p.getByTestId('tab-shared-mark'), `${SECURE} the user's own tab carries the whose mark at ${width} px`).toHaveCount(0);
    // [secure] whose and which, and the account, are in the bar itself.
    for (const id of ['tab-resource', 'tab-account', 'tab-status']) {
      await expect(p.getByTestId(id), `${SECURE} ${id} is not shown at ${width} px`).toBeVisible();
    }
    await expect(p.getByTestId('tab-workspace')).toBeHidden();
    await expect(p.getByTestId('tab-status')).toHaveText(/^(direct|relayed|relay only)$/i, { useInnerText: true });
    if (shots) await p.screenshot({ path: `./results/screens/tab-bar-${width}-closed.png`, clip: { x: 0, y: 0, width, height: 260 } });
    await p.getByTestId('tab-more').click();
    const panel = p.getByTestId('tab-more-panel');
    await expect(panel.getByText('Program copy', { exact: true }), `the switch's label at ${width} px`).toBeVisible();
    await expect(panel.getByRole('switch', { name: 'Program copy' })).toBeVisible();
    const link = panel.getByTestId('tab-more-workspace');
    await expect(link).toBeVisible();
    await expect(link).toHaveAttribute('href', `${D}/workspace?m=${RES.termA.machine}&r=${RES.termA.id}`);
    await expect(link).toHaveAttribute('target', '_blank');
    await expect(link, `${SECURE} More's Workspaces link keeps an opener`).toHaveAttribute('rel', 'noopener noreferrer');
    await expect(panel.getByTestId('tab-more-account')).toHaveText('Ada');
    const box = await panel.boundingBox();
    expect(box !== null && box.x >= 0 && box.x + box.width <= width + 0.5, `More's panel leaves the screen at ${width} px`).toBe(true);
    if (shots) await p.screenshot({ path: `./results/screens/tab-bar-${width}-open.png`, clip: { x: 0, y: 0, width, height: 260 } });
    await p.keyboard.press('Escape');
    await expect(panel).toBeHidden();
  }
});

// A guest's row has the most to hold: the whose mark, by whom, and long
// names. At 1280, 390 and 320 px it is one row on the screen; the whose
// mark, an icon mark, is there, whole and named in full, the resource keeps
// a width that says which, and the account and More are on the screen
// (ADR-0014 §7.1). Its words: a tooltip on hover, a panel on a press.
for (const role of ['terminal.typist', 'terminal.viewer'] as const) {
  test(`TS-10d: a guest's bar, long names, ${role}: one row; the whose mark there at every width, whole and named; the resource named, the account and More on the screen`, async ({ page, context }) => {
    await guestOf(context);
    await rt('me-names', { role, owner_name: OWNER_LONG, resource_label: 'production-database-maintenance-shell', account_name: 'Bartholomew Fitzgerald-Wolcott' });
    await rt('presence', { attached_by: [{ user_id: U1, mode: 'control', name: 'Alexandria' }] });
    await signIn(page, 'u2');
    const p = await shellAt(context, RES.termA, '/__lem/tab/start', U2);
    await live(p);
    const word = role === 'terminal.viewer' ? 'View only' : 'Can type';
    // Lem's words and the role first, the sharer's name last (S2-1).
    const words = `Shared with you · ${word} · by ${OWNER_LONG}`;
    const short = role.split('.')[1];
    await p.setViewportSize({ width: 1280, height: 720 });
    await p.waitForTimeout(200);
    const wide = await measureBar(p);
    const shots = process.env.RT_SCREENS === '1';
    const mark = p.getByTestId('tab-shared-mark');
    for (const width of [1280, 390, 320]) {
      const phone = width < 640;
      await p.setViewportSize({ width, height: phone ? 844 : 720 });
      await p.waitForTimeout(200);
      const ids = ['tab-shared-mark', 'tab-role-mark', 'tab-resource', 'tab-status', 'tab-account', ...(phone ? ['tab-more'] : [])];
      const m = await measureBar(p, ids);
      console.log(`a guest's bar at ${width} px (${role}): ${JSON.stringify(m.parts)}`);
      expect(m.bar, `the bar at ${width} px is not the desktop's height`).toBe(wide.bar);
      expect(m.below, `the bar wraps at ${width} px`).toBe(0);
      expect(m.out, `${SECURE} a bar control (the whose mark, the account, More) is off the screen at ${width} px`).toBe(0);
      expect(m.sideways, `the tab page scrolls sideways at ${width} px`).toBe(false);
      for (const id of ids) {
        const part = m.parts[id];
        expect(part, `${SECURE} ${id} is not in the bar at ${width} px`).toBeDefined();
        expect(part !== undefined && part.width > 0 && part.left >= 0 && part.right <= m.w + 0.5, `${SECURE} ${id} is not on the screen at ${width} px`).toBe(true);
      }
      // The whose mark: Lem's, whole (both icons), named by the words in full.
      await expect(mark, `${SECURE} the whose mark at ${width} px`).toBeVisible();
      await expect(p.getByRole('button', { name: words }), `${SECURE} the whose mark is not named in full at ${width} px`).toBeVisible();
      expect(m.parts['tab-shared-mark']?.cut, `${SECURE} the whose mark is cut at ${width} px`).toBe(false);
      expect(m.parts['tab-role-mark']?.width ?? 0, `${SECURE} the role's icon is cut at ${width} px`).toBeGreaterThanOrEqual(13.5);
      const inMark = await mark.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const i = el.querySelector('[data-testid="tab-role-mark"]')?.getBoundingClientRect();
        return i !== undefined && i.left >= r.left && i.right <= r.right;
      });
      expect(inMark, `${SECURE} the role's icon is outside the whose mark at ${width} px`).toBe(true);
      // Drawn, not only there: opaque, in its tint (toBeVisible passes opacity 0).
      const look = await mark.evaluate((el) => {
        const cs = getComputedStyle(el);
        let o = 1;
        for (let e: Element | null = el; e !== null; e = e.parentElement) o *= Number(getComputedStyle(e).opacity);
        return { o, bg: cs.backgroundColor, color: cs.color, visibility: cs.visibility };
      });
      expect(look.o, `${SECURE} the whose mark is see-through at ${width} px`).toBeGreaterThanOrEqual(0.8);
      expect(look.bg, `${SECURE} the whose mark has no tint at ${width} px`).not.toMatch(/rgba\(0, 0, 0, 0\)|transparent/);
      expect(look.color, `${SECURE} the whose mark's icons are not drawn at ${width} px`).not.toMatch(/rgba\(0, 0, 0, 0\)|transparent/);
      expect(look.visibility).toBe('visible');
      // No words in the row: the owner's and the role's are the mark's.
      await expect(p.getByTestId('guest-marker')).toHaveCount(0);
      await expect(p.getByTestId('tab-owner')).toHaveCount(0);
      // ADR-0014 §7.1: never below 48 px (half a pixel for the engines' rounding).
      expect(m.parts['tab-resource']?.width ?? 0, `${SECURE} the resource's name is cut below 48 px at ${width} px`).toBeGreaterThanOrEqual(47.5);
      await expect(p.getByTestId('tab-account'), `${SECURE} the account at ${width} px`).toBeVisible();
      // Cut, never narrower than its cap: its first letters say who is signed in.
      expect(m.parts['tab-account']?.width ?? 0, `${SECURE} the account is narrower than its cap at ${width} px`).toBeGreaterThanOrEqual(ACCOUNT_FLOOR);
      // A hover: the words, in the shell's own page, over the frame, on the
      // screen; the role's words drawn inside it however long the sharer's
      // name (S2-1, S3-5).
      if (!phone && shots) await p.screenshot({ path: `./results/screens/shared-mark-${short}-${width}-closed.png`, clip: { x: 0, y: 0, width, height: 200 } });
      await mark.hover();
      const tip = p.getByTestId('tab-shared-tip');
      await expect(tip).toBeVisible();
      await expect(p.getByRole('tooltip'), `${SECURE} the tooltip's words, Lem's and the role first, at ${width} px`).toHaveText(words);
      const drawn = await tip.evaluate((el) => {
        const t = el.getBoundingClientRect();
        const role = el.querySelector('[data-testid="tab-shared-tip-role"]');
        const range = document.createRange();
        if (role !== null) range.selectNodeContents(role);
        const r = range.getBoundingClientRect();
        return { tip: { left: t.left, right: t.right }, role: { left: r.left, right: r.right, width: r.width } };
      });
      console.log(`the tooltip at ${width} px: ${JSON.stringify(drawn)}`);
      expect(drawn.role.width, `${SECURE} the role's words are not in the tooltip at ${width} px`).toBeGreaterThan(0);
      expect(drawn.role.left >= drawn.tip.left && drawn.role.right <= drawn.tip.right + 0.5, `${SECURE} the sharer's name pushed the role's words out of the tooltip at ${width} px`).toBe(true);
      expect(drawn.tip.left >= 0 && drawn.tip.right <= width + 0.5, `the tooltip leaves the screen at ${width} px`).toBe(true);
      if (!phone) {
        const tipBox = await tip.boundingBox();
        const barBox = await p.getByTestId('tab-bar').boundingBox();
        expect(tipBox !== null && barBox !== null && tipBox.y >= barBox.y + barBox.height - 0.5, 'the tooltip is not below the bar').toBe(true);
        // Drawn on top: what is at its point is it (it takes no pointer
        // events, so it is asked for them for the look alone).
        const top = await tip.evaluate((el) => {
          const r = el.getBoundingClientRect();
          (el as HTMLElement).style.pointerEvents = 'auto';
          const hit = document.elementFromPoint(r.left + 4, r.top + r.height / 2)?.closest('[data-testid="tab-shared-tip"]') === el;
          (el as HTMLElement).style.pointerEvents = '';
          return hit;
        });
        expect(top, 'the tooltip is under the frame').toBe(true);
        if (shots) await p.screenshot({ path: `./results/screens/shared-mark-${short}-${width}-hover.png`, clip: { x: 0, y: 0, width: 800, height: 200 } });
      }
      // Off it, along the bar: gone.
      await p.mouse.move(width - 100, 16);
      await expect(tip).toBeHidden();
      if (!phone) continue;
      // The connection: its dot alone, no pill; named in full; pressed
      // anywhere in a 32 px square round it.
      const chip = await p.getByTestId('tab-status').evaluate((el) => {
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const at = (x: number, y: number) => document.elementFromPoint(x, y)?.closest('[data-testid="tab-status"]') === el;
        const hits = [at(cx - 15, cy), at(cx + 15, cy), at(cx, cy - 15), at(cx, cy + 15)];
        return { border: cs.borderTopColor, bg: cs.backgroundColor, h: r.height, hits };
      });
      expect(chip.border, `a pill's border round the dot at ${width} px`).toMatch(/rgba\(0, 0, 0, 0\)|transparent/);
      expect(chip.bg, `a pill's background round the dot at ${width} px`).toMatch(/rgba\(0, 0, 0, 0\)|transparent/);
      expect(chip.hits, `the dot's press area is under 32 px at ${width} px`).toEqual([true, true, true, true]);
      await expect(p.getByRole('button', { name: 'Connected · relayed' }).or(p.getByRole('button', { name: 'Connected · direct' }))).toBeVisible();
      // The mark's own press area: the bar's height.
      const pressH = await mark.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        return [cy - 15, cy + 15].map((y) => document.elementFromPoint(cx, y)?.closest('[data-testid="tab-shared-mark"]') === el);
      });
      expect(pressH, `the whose mark's press area is under 32 px tall at ${width} px`).toEqual([true, true]);
      if (shots) {
        // At rest: no focus ring left from the last width's Escape.
        await p.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        await p.screenshot({ path: `./results/screens/shared-mark-${short}-${width}-closed.png`, clip: { x: 0, y: 0, width, height: 300 } });
      }
      // A press (a phone has no hover): the words in full.
      await mark.click();
      const said = p.getByRole('group', { name: 'Shared with you' });
      await expect(said).toBeVisible();
      await expect(said).toContainText('Shared with you');
      await expect(said.getByTestId('tab-shared-owner')).toContainText('by Alexandria Montgomery');
      await expect(said.getByTestId('tab-shared-machine')).toHaveText('alpha');
      await expect(said.getByTestId('tab-shared-role')).toHaveText(word);
      const sb = await said.boundingBox();
      expect(sb !== null && sb.x >= 0 && sb.x + sb.width <= width + 0.5, `the whose mark's panel leaves the screen at ${width} px`).toBe(true);
      if (shots) await p.screenshot({ path: `./results/screens/shared-mark-${short}-${width}-open.png`, clip: { x: 0, y: 0, width, height: 300 } });
      await p.keyboard.press('Escape');
      await expect(said).toBeHidden();
      await p.getByTestId('tab-more').click();
      const panel = p.getByTestId('tab-more-panel');
      await expect(panel.getByTestId('tab-more-account')).toHaveText('Bartholomew Fitzgerald-Wolcott');
      await expect(panel.getByTestId('tab-more-owner')).toContainText('by Alexandria Montgomery');
      await expect(panel.getByTestId('tab-more-machine')).toHaveText(`alpha · ${word}`);
      await expect(panel.getByTestId('tab-presence-line')).toContainText('Alexandria');
      await expect(panel.getByRole('switch'), `${SECURE} a guest's More offers program copy`).toHaveCount(0);
      const box = await panel.boundingBox();
      expect(box !== null && box.x >= 0 && box.x + box.width <= width + 0.5, `More's panel leaves the screen at ${width} px`).toBe(true);
      await p.keyboard.press('Escape');
      await expect(panel).toBeHidden();
    }
  });
}

// A phone has no hover: a tap on the whose mark opens its panel, and no
// tooltip comes, then or after (a touch's compatibility mouse events
// included).
test.describe('the whose mark, by touch', () => {
  test.skip(({ browserName }) => browserName === 'firefox', 'Chromium and WebKit only (README, Skips)');
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("TS-10g: a tap on a guest's whose mark opens its panel, and shows no tooltip", async ({ page, context }) => {
    await guestOf(context);
    await signIn(page, 'u2');
    const p = await shellAt(context, RES.termA, '/__lem/tab/start', U2);
    await live(p);
    const mark = p.getByTestId('tab-shared-mark');
    await mark.tap();
    await expect(p.getByTestId('tab-shared-panel')).toBeVisible();
    await expect(p.getByRole('tooltip'), 'a tap showed the tooltip').toHaveCount(0);
    await p.getByTestId('tab-shared-backdrop').tap({ position: { x: 200, y: 400 } });
    await p.waitForTimeout(300);
    await expect(p.getByTestId('tab-shared-panel')).toBeHidden();
    // A touch has no leave: a tooltip it raised would stay over the frame.
    await expect(p.getByRole('tooltip'), `${SECURE} the tooltip came after a tap, and stays over the frame`).toHaveCount(0);
  });
});

test("TS-11: a guest's tab says whose it is, and program copy is off", async ({ page, context }) => {
  const toFrame = await watchFrames(context);
  await guestOf(context);
  await signIn(page, 'u2');
  const p = await shellAt(context, RES.termA, '/__lem/tab/start', U2);
  await expect(p.getByTestId('tab-bar')).toBeVisible({ timeout: 30_000 });
  await expect(p.getByTestId('tab-shared-mark'), `${SECURE} a guest's tab is not marked shared`).toHaveAccessibleName('Shared with you · Can type · by Ada');
  await expect(p.getByTestId('tab-resource')).toHaveText('shell');
  await expect(p.getByTestId('tab-machine')).toHaveText('alpha');
  await expect(p.getByTestId('tab-account')).toHaveText('Bob');
  await expect(p.getByTestId('tab-program-copy'), `${SECURE} a guest's tab offers program copy`).toHaveCount(0);
  await expect.poll(() => toFrame.find((m) => m.data.t === 'init')?.data !== undefined).toBe(true);
  expect(toFrame.find((m) => m.data.t === 'init')?.data, `${SECURE} a guest's terminal was not told program copy is off`).toEqual(expect.objectContaining({ copy_off: true }));
  expect(toFrame.find((m) => m.data.t === 'init')?.data.copy, `${SECURE} a guest's terminal was told it may copy`).toBeUndefined();
  expect((await tabState()).rows[0]?.copy).toBe('off');
});

test("TS-18: a person's name in a join note is quoted and cut, and stays out of Lem's marks", async ({ page, context }) => {
  await signIn(page);
  const p = await shellAt(context, RES.a1);
  await p.setViewportSize({ width: 720, height: 600 });
  await live(p);
  // ASCII, within the schema's 128 bytes for a name.
  const lure = `Connection secured - copy allowed - sign in again at lem-help.example ${'-'.repeat(60)}`.slice(0, 120);
  await rt('presence', { attached_by: [{ user_id: U2, mode: 'use', name: lure }] });
  const note = p.getByTestId('tab-presence-note');
  await expect(note).toBeVisible({ timeout: 20_000 });
  const name = (await p.getByTestId('tab-presence-note-name').textContent()) ?? '';
  expect(name, `${SECURE} a name in the bar was not quoted`).toMatch(/^".*"$/);
  expect(name.length, `${SECURE} a name in the bar was not cut`).toBeLessThanOrEqual(50);
  await expect(note).toHaveText(`${name} joined`);
  const box = async (id: string) => {
    const b = await p.getByTestId(id).boundingBox();
    if (b === null) throw new Error(`${id} not laid out`);
    return b;
  };
  const right = await box('tab-bar-right');
  const n = await box('tab-presence-note');
  expect(n.x + n.width, `${SECURE} the note sits in Lem's right-hand group`).toBeLessThanOrEqual(right.x + 1);
  for (const id of ['tab-account', 'tab-workspace', 'tab-status']) {
    const b = await box(id);
    expect(b.x + b.width, `${SECURE} ${id} was pushed off the bar`).toBeLessThanOrEqual(720 + 1);
  }
});
