// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Screenshots for design review, not a test. Run by scripts/preview.sh.

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { accountItem, activate, D, RES, go, open, signIn, workspace, type Res, phoneMore, splitPane, choosePane, fullScreen, paneItem, setGlobalHooks, setTheme } from '../lib/rt.ts';
import { STORY, agent, layoutButton, state, terminal, view as agentView } from '../lib/agent.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');
test.describe.configure({ timeout: 240_000 });

const OUT = './results/screens/preview';

// By resource: two terminals are both "shell".
const head = (page: Page, r: Res) => workspace(page).getByTestId('pane-head').filter({ has: page.getByTestId(`tab-${r.id}`) });

async function boxOf(page: Page, l: ReturnType<Page['getByTestId']>) {
  const b = await l.boundingBox();
  if (b === null) throw new Error('not drawn');
  return b;
}

const shot = async (page: Page, name: string) => {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT}/tiling-${name}.png` });
};

async function view(page: Page, item: string) {
  await (await accountItem(page, item)).click();
  // A choice or an on/off keeps the menu open; Focus and hiding the sidebar close it.
  if ((await page.getByRole('menu').count()) > 0) await page.keyboard.press('Escape');
  // Split and Zoom take no press within the menus' settle (300 ms).
  await page.waitForTimeout(400);
}

async function split(page: Page, r: Res, how: 'Split right' | 'Split down', then: Res) {
  await splitPane(page, r, how);
  await open(page, then);
}

test('the tiling, state by state', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page, 'u1', '/workspaces');
  await open(page, RES.termA);
  for (const style of ['Compact', 'Comfortable']) {
    await view(page, style);
    await shot(page, `1-${style.toLowerCase()}`);
  }
  await view(page, 'Compact');

  await split(page, RES.termA, 'Split right', RES.a1);
  for (const style of ['Compact', 'Comfortable']) {
    await view(page, style);
    await shot(page, `2-${style.toLowerCase()}`);
  }
  await view(page, 'Compact');

  await split(page, RES.termA, 'Split down', RES.termB);
  await split(page, RES.a1, 'Split down', RES.a2);
  for (const style of ['Compact', 'Comfortable']) {
    await view(page, style);
    await shot(page, `4-${style.toLowerCase()}`);
  }
  await view(page, 'Compact');

  await split(page, RES.a2, 'Split right', RES.a3);
  for (const style of ['Compact', 'Comfortable']) {
    await view(page, style);
    await shot(page, `nested-${style.toLowerCase()}`);
  }
  await view(page, 'Compact');

  await splitPane(page, RES.termB);
  await shot(page, 'empty-pane');
  await workspace(page).getByTestId('empty-pane').getByRole('button', { name: /^Close/ }).first().click().catch(() => undefined);

  // A second workspace to drop on.
  await page.getByRole('button', { name: 'New workspace' }).first().click();
  await page.getByRole('button', { name: /workspace 1 of 2/ }).click();
  await expect(head(page, RES.termA)).toBeVisible();
  await page.waitForTimeout(400);

  const h = await boxOf(page, head(page, RES.termA).getByTestId('pane-name'));
  const a = await boxOf(page, page.getByTestId(`slot-${RES.a1.id}`));
  const ws = await boxOf(page, workspace(page).getByTestId('panes'));
  await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
  await page.mouse.down();
  const zones: [string, number, number][] = [
    ['left', a.x + a.width * 0.1, a.y + a.height / 2],
    ['right', a.x + a.width * 0.9, a.y + a.height / 2],
    ['top', a.x + a.width / 2, a.y + a.height * 0.1],
    ['bottom', a.x + a.width / 2, a.y + a.height * 0.9],
    ['centre', a.x + a.width / 2, a.y + a.height / 2],
    ['edge-bottom', ws.x + ws.width / 2, ws.y + ws.height - 4],
    ['edge-right', ws.x + ws.width - 4, ws.y + ws.height / 2],
  ];
  for (const [z, x, y] of zones) {
    await page.mouse.move(x, y, { steps: 6 });
    await page.waitForTimeout(250);
    await page.screenshot({ path: `${OUT}/tiling-drop-${z}.png` });
  }
  const entry = page.locator('[data-ws-entry]').last();
  if ((await entry.count()) > 0) {
    const e = await boxOf(page, entry);
    await page.mouse.move(e.x + e.width / 2, e.y + e.height / 2, { steps: 6 });
    await page.waitForTimeout(250);
    await page.screenshot({ path: `${OUT}/tiling-drop-workspace.png` });
  }
  await page.keyboard.press('Escape');
  await page.mouse.up();

  // The tallest upright divider is the root's, between the two columns.
  const upright = workspace(page).locator('[data-testid="divider"][aria-orientation="vertical"]');
  const boxes = await upright.evaluateAll((els) => els.map((e) => e.getBoundingClientRect().height));
  const d = await boxOf(page, upright.nth(boxes.indexOf(Math.max(...boxes))));
  await page.mouse.move(d.x + d.width / 2, d.y + d.height / 4);
  await page.mouse.down();
  await page.mouse.move(d.x + d.width / 2 + 180, d.y + d.height / 4, { steps: 12 });
  await page.waitForTimeout(100);
  await page.screenshot({ path: `${OUT}/tiling-divider-mid-slide.png` });
  await page.keyboard.press('Escape');
  await page.mouse.up();

  await view(page, 'Focus');
  await shot(page, 'focus');
  await workspace(page).getByRole('button', { name: 'Exit focus' }).click();

  await page.getByRole('button', { name: 'Hide sidebar' }).click();
  await shot(page, 'sidebar-hidden');
  await page.getByRole('button', { name: 'Show sidebar' }).click();

  await choosePane(page, RES.a1);
  await head(page, RES.a1).getByRole('button', { name: 'Zoom' }).click();
  await shot(page, 'zoom');
  await head(page, RES.a1).getByRole('button', { name: 'Unzoom' }).click();

  await page.setViewportSize({ width: 390, height: 844 });
  await shot(page, 'phone');
  await phoneMore(page).click();
  await page.waitForTimeout(300); // wait-ok: screenshots only
  await page.screenshot({ path: `${OUT}/tiling-phone-menu.png` });
  await page.getByRole('menuitem', { name: 'Workspaces' }).click();
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${OUT}/tiling-phone-workspace-menu.png` });
  await page.keyboard.press('Escape');
});

// 1152 px is a 1440 px window at 125 % browser zoom.
for (const width of [1280, 1152]) {
  test(`a divider dragged towards one big pane, ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await signIn(page, 'u1', '/workspaces');
    await open(page, RES.termA);
    await split(page, RES.termA, 'Split right', RES.a1);
    await split(page, RES.termA, 'Split down', RES.termB);
    await split(page, RES.a1, 'Split down', RES.a2);
    await page.waitForTimeout(400);
    const upright = workspace(page).locator('[data-testid="divider"][aria-orientation="vertical"]');
    const boxes = await upright.evaluateAll((els) => els.map((e) => e.getBoundingClientRect().height));
    const d = await boxOf(page, upright.nth(boxes.indexOf(Math.max(...boxes))));
    const ws = await boxOf(page, workspace(page).getByTestId('panes'));
    await page.mouse.move(d.x + d.width / 2, d.y + d.height / 4);
    await page.mouse.down();
    await page.mouse.move(ws.x + ws.width - 40, d.y + d.height / 4, { steps: 12 });
    await page.mouse.up();
    await shot(page, `flip-${width}`);
  });
}

test("the bar's controls, by where the pointer is", async ({ page }) => {
  await setGlobalHooks(['own-tab', 'lem-shell']);
  await agent.on();
  try {
    await agent.session();
    await agent.say(...STORY);
    await page.setViewportSize({ width: 1280, height: 800 });
    await terminal(page);
    const bar = async (name: string) => {
      await page.waitForTimeout(500); // wait-ok: screenshots only
      await page.screenshot({ path: `${OUT}/bar-${name}.png` });
    };
    const over = async (r: Res) => {
      // By its header: Playwright tells the page nothing of a move straight into another site's frame.
      for (const at of [head(page, r), page.getByTestId(`slot-${r.id}`)]) {
        const b = await boxOf(page, at);
        await page.mouse.move(b.x + b.width / 2, b.y + b.height * 0.8);
      }
    };
    await over(RES.termA);
    await bar('1');
    await split(page, RES.termA, 'Split right', RES.a1);
    await over(RES.a1);
    await bar('2-elsewhere');
    await over(RES.termA);
    await bar('2-over');
    await head(page, RES.termA).getByRole('button', { name: 'New pane' }).click();
    await bar('new-pane');
    await open(page, RES.termB);
    await split(page, RES.a1, 'Split down', RES.a2);
    await paneItem(page, RES.termA, 'Rename…');
    const rename = page.getByRole('dialog', { name: 'Rename terminal' });
    await rename.getByRole('textbox', { name: 'Name' }).fill('Fix the flaky login test');
    await rename.getByRole('button', { name: 'Save' }).click();
    await expect(rename).toBeHidden();
    await head(page, RES.a2).getByTestId('pane-name').click();
    for (const style of ['Comfortable', 'Compact']) {
      await view(page, style);
      await over(RES.a2);
      await bar(`4-${style.toLowerCase()}-elsewhere`);
      await over(RES.termA);
      await bar(`4-${style.toLowerCase()}-over`);
    }
    await head(page, RES.termA).getByRole('button', { name: 'New pane' }).click();
    await open(page, RES.a3);
    await over(RES.a3);
    await bar('narrowest');
  } finally {
    await agent.off();
    await setGlobalHooks([]);
  }
});

test('offline panes beside the active one, and the sidebar on Home', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page, 'u1', '/workspaces');
  await open(page, RES.termA);
  await view(page, 'Compact');
  await split(page, RES.termA, 'Split right', RES.a1);
  await split(page, RES.termA, 'Split down', RES.termB);
  await split(page, RES.a1, 'Split down', RES.a3);
  // Written to the control plane about a second after the last change.
  await page.waitForTimeout(1500);
  type M = { machine_id: string; online: boolean };
  const offline = (m: M) => (m.machine_id === RES.termB.machine ? { ...m, online: false, last_seen: Date.now() - 5 * 60_000 } : m);
  await page.route(`${D}/v1/machines?*`, async (r) => {
    const res = await r.fetch();
    const body = (await res.json()) as { machines: M[] };
    await r.fulfill({ response: res, json: { ...body, machines: body.machines.map(offline) } });
  });
  await page.reload();
  await expect(workspace(page).getByText('Machine offline', { exact: true }).first()).toBeVisible({ timeout: 30_000 });
  await head(page, RES.termA).getByTestId('pane-name').click();
  await expect(head(page, RES.termA)).toHaveAttribute('data-tone', 'active');
  for (const style of ['Compact', 'Comfortable']) {
    await view(page, style);
    await shot(page, `offline-${style.toLowerCase()}`);
  }
  await go(page, '/');
  await page.waitForTimeout(500);
  await shot(page, 'sidebar-home');
  await page.unroute(`${D}/v1/machines?*`);
});

test('pane mode', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page, 'u1', '/workspaces');
  await open(page, RES.termA);
  await split(page, RES.termA, 'Split right', RES.a1);
  await split(page, RES.termA, 'Split down', RES.termB);
  await split(page, RES.a1, 'Split down', RES.a2);
  // Not shot(): its blur would end pane mode.
  const snap = async (name: string) => {
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${OUT}/tiling-pane-mode-${name}.png` });
  };
  const status = workspace(page).getByTestId('pane-status');
  for (const style of ['Compact', 'Comfortable']) {
    await view(page, style);
    await activate(page, RES.termA);
    await page.waitForTimeout(300);
    // Limited: the chord in the terminal.
    await page.keyboard.press('Control+Shift+Space');
    await expect(status).toHaveAttribute('data-level', 'limited');
    await snap(`${style.toLowerCase()}-limited`);
    await page.keyboard.press('ArrowRight');
    await snap(`${style.toLowerCase()}-limited-selected`);
    // Full: the chord again, in the dashboard.
    await page.keyboard.press('Control+Shift+Space');
    await expect(status).toHaveAttribute('data-level', 'full');
    await snap(`${style.toLowerCase()}-full`);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(400);
  await activate(page, RES.termA);
  await page.waitForTimeout(300);
  await page.keyboard.press('Control+Shift+Space');
  await expect(status).toHaveAttribute('data-level', 'limited');
  await snap('phone-limited');
  await page.keyboard.press('Control+Shift+Space');
  await expect(status).toHaveAttribute('data-level', 'full');
  await snap('phone-full');
  await page.keyboard.press('Escape');
});

for (const style of ['Compact', 'Comfortable'])
  for (const [shade, theme] of [['light', 'Catppuccin Latte'], ['dark', 'Dracula']] as const)
    test(`a terminal and its Agent view while their divider moves: ${style}, ${shade}`, async ({ page }) => {
      const name = `${style.toLowerCase()}-${shade}`;
      await agent.on();
      try {
        await page.setViewportSize({ width: 1440, height: 900 });
        const f = await terminal(page);
        await agent.session();
        await agent.say(...STORY);
        await setTheme(page, theme);
        await view(page, style);
        await split(page, RES.termA, 'Split right', RES.a1);
        const slide = async (what: string) => {
          await page.waitForTimeout(500); // wait-ok: screenshots only
          const d = await boxOf(page, workspace(page).getByTestId('divider'));
          await page.mouse.move(d.x + d.width / 2, d.y + d.height / 4);
          await page.mouse.down();
          await page.mouse.move(d.x + d.width / 2 + 220, d.y + d.height / 4, { steps: 12 });
          await page.screenshot({ path: `${OUT}/tiling-slide-${what}-${name}.png` });
          await page.keyboard.press('Escape');
          await page.mouse.up();
        };
        await slide('terminal');
        await choosePane(page, RES.termA);
        await layoutButton(f, 'Agent').click();
        await expect(agentView(f)).toBeVisible();
        await slide('agent');
        await page.setViewportSize({ width: 390, height: 844 });
        await shot(page, `slide-phone-${name}`);
      } finally {
        await agent.off();
      }
    });

test('full screen on a phone on its side, between its notch and its home bar: the conversation, and a question over the terminal', async ({ page }) => {
  await agent.on();
  try {
    await page.setViewportSize({ width: 844, height: 390 });
    const cdp = await page.context().newCDPSession(page);
    // (Not in Playwright's CDP types.)
    await (cdp.send as (m: string, p: object) => Promise<unknown>)('Emulation.setSafeAreaInsetsOverride', { insets: { left: 47, right: 47, bottom: 21 } });
    const f = await terminal(page);
    await agent.session();
    await agent.say(...STORY);
    await setTheme(page, 'Dracula');
    await activate(page, RES.termA);
    await layoutButton(f, 'Agent').click();
    await expect(agentView(f)).toBeVisible();
    await page.evaluate(() => Object.defineProperty(Document.prototype, 'fullscreenEnabled', { get: () => false }));
    await fullScreen(page, RES.termA);
    await shot(page, 'full-side-agent');
    await agent.say(state('waiting', { waiting_for: 'permission' }));
    await expect(f.locator('.xterm')).toBeVisible();
    await shot(page, 'full-side-asking');
  } finally {
    await agent.off();
  }
});
