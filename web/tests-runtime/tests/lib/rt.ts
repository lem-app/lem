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

// The harness's topology and helpers. "Acting as app script" means
// evaluating in the app's content frame; "a D hook" means evaluating in the
// dashboard page, standing for a buggy or compromised dashboard.

import { expect, test, type BrowserContext, type Frame, type Locator, type Page } from '@playwright/test';

export const D = 'https://app.lem.test';
// The fake CP's label suffix (RT_LABEL_SUFFIX there too): another site
// than the dashboard's only in the panes measurements.
export const SUFFIX = process.env.RT_LABEL_SUFFIX || 'u.lem.test';
export const HOST_API = process.env.HOST_API ?? 'http://172.30.232.20:8091';

export const U1 = 'u_01JDX5Q0Z8K3M4N5P6R7S8T9U1';
export const U2 = 'u_01JDX5Q0Z8K3M4N5P6R7S8T9U2';
export const RES = {
  termA: { machine: 'm_01JDX5Q0Z8K3M4N5P6R7S8T9MA', id: 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9TA', label: 'shell' },
  termB: { machine: 'm_01JDX5Q0Z8K3M4N5P6R7S8T9MB', id: 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9TB', label: 'shell' },
  a1: { machine: 'm_01JDX5Q0Z8K3M4N5P6R7S8T9MA', id: 'app_01JDX5Q0Z8K3M4N5P6R7S8T9A1', label: 'app one' },
  a2: { machine: 'm_01JDX5Q0Z8K3M4N5P6R7S8T9MA', id: 'app_01JDX5Q0Z8K3M4N5P6R7S8T9A2', label: 'app two' },
  a3: { machine: 'm_01JDX5Q0Z8K3M4N5P6R7S8T9MB', id: 'app_01JDX5Q0Z8K3M4N5P6R7S8T9A3', label: 'app three' },
} as const;
export type Res = (typeof RES)[keyof typeof RES];

interface LabelModule {
  resourceOrigin(ids: { cpOrigin: string; userId: string; machineId: string; resourceId: string }, suffix: string, port: string): Promise<string>;
  originCore(ids: { cpOrigin: string; userId: string; machineId: string; resourceId: string }): Promise<string>;
}
const label = (await import('/rt/runtime/lem-label.js' as string)) as LabelModule;

export function originOf(r: Res, user = U1): Promise<string> {
  return label.resourceOrigin({ cpOrigin: D, userId: user, machineId: r.machine, resourceId: r.id }, SUFFIX, '');
}

export function coreOf(r: Res, user = U1): Promise<string> {
  return label.originCore({ cpOrigin: D, userId: user, machineId: r.machine, resourceId: r.id });
}

export interface CpState {
  /** replaces: the cid the request named, or null. */
  connections: { at: number; cid: string; user: string; resource: string; fp_b: string; transport: string; replaces: string | null }[];
  /** ICE restarts asked for: taken (restarting) or refused, and why. */
  restarts: { at: number; cid: string; user: string; outcome: 'restarting' | 'refused'; why?: string }[];
  logouts: { at: number; had_session: boolean }[];
  client_errors: { cid: string; code: string }[];
  signaling_in: { type: string; cid: string | null }[];
  hosts: string[];
  build: string;
  workspace_puts: { user: string; revision: number; stored: boolean; tabs: number }[];
  /** Connection requests refused as user_mismatch: the session's user,
   * and the user the page named. */
  connection_refusals: { user: string; named: string; machine: string; resource: string }[];
  /** Requests and signaling upgrades refused for naming another user than
   * the session's (Lem-User, ?user=): the session's user, the one named,
   * and the path. */
  user_refusals: { user: string; named: string; path: string }[];
  /** Renames done: a machine's (from, to), or a resource's on a machine. */
  renames: { machine: string; resource?: string; from: string; to: string }[];
}

export async function cpState(): Promise<CpState> {
  const r = await fetch(`${D}/__rt/state`);
  return (await r.json()) as CpState;
}

export type HostLine = Record<string, unknown> & { at: number };
export async function hostLog(kind: 'syn' | 'upstream' | 'stdin' | 'resize' | 'scroll' | 'history' | 'view-in' | 'browser-candidates' | 'host-candidates' | 'rejections' | 'flood' | 'restarts'): Promise<HostLine[]> {
  const r = await fetch(`${HOST_API}/log?kind=${kind}`);
  return (await r.json()) as HostLine[];
}

let emptied: string | null = null;

/** Signs in. The first sign-in of a test (of an attempt) empties every
 * user's workspace on the fake CP: each test starts from an empty one, as
 * from a fresh browser; later ones in the test find what it left, as
 * another device of the same user would. */
export async function signIn(page: Page, as: 'u1' | 'u2' = 'u1', returnTo = '/'): Promise<void> {
  const attempt = `${test.info().testId}:${test.info().retry}`;
  if (emptied !== attempt) {
    emptied = attempt;
    expect((await page.request.post(`${D}/__rt/workspaces/reset`)).status()).toBe(204);
    // And the names a spec renamed (rename.spec.ts).
    expect((await page.request.post(`${D}/__rt/names/reset`)).status()).toBe(204);
  }
  await page.goto(`${D}/auth/login?as=${as}&return_to=${encodeURIComponent(returnTo)}`);
  await expect(accountMenu(page)).toBeVisible();
}

/** The account menu's button (the sidebar's foot, the rail, the top bar
 * and the Workspaces view's bar on a phone): there while signed in. Its name
 * is "Account menu, <name>", ", N new" added while Activity has something. */
export const accountMenu = (page: Page) => page.getByRole('button', { name: /^Account menu/ });

/** An item of the account menu, the menu opened (Activity, Settings &
 * security, Comfortable, Compact, Focus, Sign out). */
export async function accountItem(page: Page, name: string): Promise<Locator> {
  const menu = page.getByRole('menu', { name: 'Account' });
  if ((await menu.count()) === 0) await accountMenu(page).click();
  await expect(menu).toBeVisible();
  return menu.locator('[role^="menuitem"]').filter({ hasText: new RegExp(`^${name}$`) });
}

/** The Activity dialog, opened from the account menu if it is not open. */
export async function activityDialog(page: Page): Promise<Locator> {
  const dialog = page.getByRole('dialog', { name: 'Activity' });
  if ((await dialog.count()) === 0) await (await accountItem(page, 'Activity')).click();
  await expect(dialog).toBeVisible();
  return dialog;
}

/** The Activity dialog's Browser notifications switch, the dialog opened. */
export async function notificationsSwitch(page: Page): Promise<Locator> {
  return (await activityDialog(page)).getByRole('switch', { name: 'Browser notifications' });
}

/** Turns Browser notifications on from the Activity dialog, and closes it. */
export async function notificationsOn(page: Page): Promise<void> {
  const sw = await notificationsSwitch(page);
  await sw.click();
  await expect(sw).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Activity' })).toHaveCount(0);
}

/** Signs out from the account menu. */
export async function signOut(page: Page, opts: { noWaitAfter?: boolean } = {}): Promise<void> {
  await (await accountItem(page, 'Sign out')).click(opts);
}

/** The fake CP closes every signaling socket with 4000, as a restarting
 * control plane does: each page opens its socket again. */
export async function dropSignaling(): Promise<void> {
  const r = await fetch(`${D}/__rt/drop-signaling`, { method: 'POST' });
  expect(r.status).toBe(204);
}

/** The host closes this session's open connections once, as a restarting
 * engine does: the dashboard reconnects each in the same frame. */
export async function closeConnections(page: Page): Promise<void> {
  const r = await page.request.post(`${D}/__rt/close-connections`);
  expect(r.status()).toBe(204);
}

export async function setHooks(page: Page, hooks: string[]): Promise<void> {
  const r = await page.request.post(`${D}/__rt/hooks`, { data: { hooks } });
  expect(r.status()).toBe(204);
}

export interface CspViolation {
  frame: string;
  directive: string;
  blocked: string;
  source: string;
  element: string;
}

/** Playwright's own: on WebKit its injected script adds this to a page the
 * first time a locator runs (measured: an idle D logs nothing, and D's build
 * makes no style element), and D's style-src rightly refuses it. */
const PLAYWRIGHT_PROBE = '<style>body {}</style>';

/** Collects every CSP violation in every frame of every page in the context
 * (the securitypolicyviolation event, which every engine fires), into the
 * returned list, except Playwright's own probe. Install before pages load. */
export async function watchCsp(context: BrowserContext): Promise<CspViolation[]> {
  const seen: CspViolation[] = [];
  await context.exposeBinding('__rtCsp', (_src, v: CspViolation) => {
    if (v.directive === 'style-src-elem' && v.element === PLAYWRIGHT_PROBE) return;
    seen.push(v);
  });
  await context.addInitScript(() => {
    document.addEventListener(
      'securitypolicyviolation',
      (e) => {
        // Looked up per event: the binding may arrive after this script.
        const report = (window as unknown as { __rtCsp?: (v: unknown) => void }).__rtCsp;
        const element = e.target instanceof Element ? e.target.outerHTML.slice(0, 200) : '';
        report?.({
          frame: location.href,
          directive: e.effectiveDirective,
          blocked: e.blockedURI,
          source: `${e.sourceFile}:${e.lineNumber}:${e.columnNumber} ${e.sample}`,
          element,
        });
      },
      true,
    );
  });
  return seen;
}

/** Hooks for the whole fake CP (what label hosts do), not one session. */
export async function setGlobalHooks(hooks: string[]): Promise<void> {
  const r = await fetch(`${D}/__rt/global-hooks`, { method: 'POST', body: JSON.stringify({ hooks }) });
  expect(r.status).toBe(204);
}

/** The card button that opens a resource: "Resume <label>" (terminal) or
 * "Open <label>" (app), on its machine page. */
export function openButton(page: Page, r: Res) {
  const terminal = r.id.startsWith('trm_');
  return page
    .getByRole('list', { name: terminal ? 'Terminals' : 'Apps' })
    .getByRole('button', { name: `${terminal ? 'Resume' : 'Open'} ${r.label}`, exact: true });
}

/** Goes to the resource's machine page and presses its open button; returns at once. */
export async function openFromMachine(page: Page, r: Res): Promise<void> {
  await go(page, `/machines/${r.machine}`);
  await openButton(page, r).click();
}

/** The Workspaces view: the panes and their frames. */
export function workspace(page: Page) {
  return page.getByRole('region', { name: 'Workspace' });
}

/** Opens a resource from its machine page; resolves once the tab says connected. */
export async function open(page: Page, r: Res, { expectOpen = true } = {}): Promise<void> {
  await openFromMachine(page, r);
  // /workspaces, where /workspace redirects.
  await expect(page).toHaveURL(new RegExp(`^${D}/workspaces?$`));
  if (!expectOpen) return;
  try {
    await expect(tab(page, r)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  } catch (e) {
    const bar = await workspace(page).innerText().catch(() => '');
    throw new Error(`${(e as Error).message}\nworkspace says: ${bar}`);
  }
}

/** Gives r's pane the keys as the user does: a press on its cover (the
 * dashboard's, over every frame without the keys: runtime/focus-guard.ts).
 * The press does nothing else: a click meant for the frame comes after. A
 * pane already given the keys has no cover. */
export async function activate(page: Page, r: Res): Promise<void> {
  const cover = page.getByTestId(`cover-${r.id}`);
  if ((await cover.count()) > 0) await cover.click();
  await expect(cover).toHaveCount(0);
}

/** activate(), for the pane that holds frame f (a resource frame, or an
 * app's content frame inside one); `tap`: a touch's press. */
export async function activateFrame(page: Page, f: Frame, { tap = false } = {}): Promise<void> {
  const top = f.parentFrame()?.parentFrame() === null ? f : (f.parentFrame() ?? f);
  const slot = await (await top.frameElement()).evaluate((e) => (e as Element).closest('[data-tab]')?.getAttribute('data-testid') ?? '');
  const cover = page.getByTestId(slot.replace(/^slot-/, 'cover-'));
  if ((await cover.count()) > 0) {
    // The cover can go between the count and the press: a give on its way (a
    // tab just opened gets the keys once its frame is up). A press that waits
    // for it then never ends, so its error counts only if the cover is there.
    await (tap ? cover.tap({ timeout: 5000 }) : cover.click({ timeout: 5000 })).catch(async (e: unknown) => {
      if ((await cover.count()) > 0) throw e;
    });
  }
  await expect(cover).toHaveCount(0);
  // The cover goes as the give starts; the frame has the keys a moment later.
  // A touch begun in between was lost on CI's Chromium (a long press that
  // selected nothing: the pane took the keys mid-press).
  await expect.poll(() => top.evaluate(() => document.hasFocus()), { timeout: 5000 }).toBe(true);
}

/** Takes the keys off every frame onto the dashboard, as a press on its
 * chrome does: a press in the Workspaces view's margin (the <main> around
 * the panes: no control, nothing focusable). */
export async function pressChrome(page: Page): Promise<void> {
  await page.locator('main').click({ position: { x: 2, y: 2 } });
}

/** The connection dialog of r's pane (its pane head's "Connection: <label>"). */
export async function openConnection(page: Page, r: Res) {
  await workspace(page).getByRole('button', { name: `Connection: ${r.label}`, exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Connection' });
  await expect(dialog).toBeVisible();
  return dialog;
}

/** Reconnects r through the relay only (the connection dialog's "Relay only"). */
export async function relayOnly(page: Page, r: Res): Promise<void> {
  const dialog = await openConnection(page, r);
  await dialog.getByRole('button', { name: 'Relay only', exact: true }).click();
  await expect(dialog).toBeHidden();
}

/** Reconnects r with the transport it has (the connection dialog's "Reconnect (n)"). */
export async function reconnect(page: Page, r: Res): Promise<void> {
  const dialog = await openConnection(page, r);
  await dialog.getByRole('button', { name: /^Reconnect \(\d+\)$/ }).click();
  await expect(dialog).toBeHidden();
}

/** r's pane header in the tiling (by resource: two terminals are both "shell"). */
export function paneHead(page: Page, r: Res): Locator {
  return workspace(page).getByTestId('pane-head').filter({ has: page.getByTestId(`tab-${r.id}`) });
}

/** Splits r's pane (its header's Split right or Split down, a wide screen)
 * and opens `then`, which fills the empty pane: two panes side by side. */
export async function splitOpen(
  page: Page,
  r: Res,
  then: Res,
  { how = 'Split right', expectOpen = true }: { how?: 'Split right' | 'Split down'; expectOpen?: boolean } = {},
): Promise<void> {
  await paneHead(page, r).getByRole('button', { name: how }).click();
  await expect(workspace(page).getByTestId('empty-pane')).toBeVisible();
  await open(page, then, { expectOpen });
  await expect(paneHead(page, then)).toHaveCount(1);
}

/** r's pane to full screen: its header's More, then Full screen. */
export async function fullScreen(page: Page, r: Res): Promise<void> {
  await paneHead(page, r).getByRole('button', { name: `More: ${r.label}`, exact: true }).click();
  await page.getByRole('menuitem', { name: 'Full screen', exact: true }).click();
}

/** In-app navigation: a page load would drop the open frames. */
export async function go(page: Page, path: string): Promise<void> {
  if (!page.url().startsWith(D)) {
    await page.goto(D + path);
    return;
  }
  await page.evaluate((p) => {
    history.pushState(null, '', p);
    dispatchEvent(new PopStateEvent('popstate'));
  }, path);
  // Until the new page is drawn. Chromium sends a press to an out-of-process
  // frame by the regions it last drew, not by the DOM: a click on the new
  // page's button, at a point where the Workspaces view last drew a
  // terminal, went to that hidden terminal. A person presses what they see;
  // three frames: the change committed, drawn, and its regions the browser's.
  await page.evaluate(
    () =>
      new Promise<void>((done) => {
        let n = 0;
        const tick = () => (++n >= 3 ? done() : requestAnimationFrame(tick));
        requestAnimationFrame(tick);
      }),
  );
}

/** A screenshot of the whole page: the page scrolls inside its own scroller
 * (AppShell), not the document, so the viewport is made as tall as the
 * page, for as long as the picture takes. */
export async function screenshotPage(page: Page, path: string): Promise<void> {
  const size = page.viewportSize();
  const more = await page.evaluate(() => {
    const s = document.querySelector<HTMLElement>('[data-page-scroll]');
    return s === null ? 0 : s.scrollHeight - s.clientHeight;
  });
  if (size !== null && more > 0) {
    await page.setViewportSize({ width: size.width, height: size.height + more });
    await page.waitForTimeout(200);
  }
  await page.screenshot({ path, fullPage: true });
  if (size !== null && more > 0) await page.setViewportSize(size);
}

export function tab(page: Page, r: Res) {
  return page.getByTestId(`tab-${r.id}`);
}

/** The resource frame D holds (connection frame or terminal frame). */
export async function resourceFrame(page: Page, r: Res): Promise<Frame> {
  const origin = await originOf(r);
  const entry = r.id.startsWith('trm_') ? '/__bb/term' : '/__bb/start';
  await expect.poll(() => page.frames().some((f) => f.url() === origin + entry)).toBe(true);
  const f = page.frames().find((x) => x.url() === origin + entry);
  if (!f) throw new Error('no frame');
  return f;
}

/** The app's content frame: where the app's own script runs. */
export async function contentFrame(page: Page, r: Res): Promise<Frame> {
  const conn = await resourceFrame(page, r);
  await expect.poll(() => conn.childFrames().length, { timeout: 20_000 }).toBeGreaterThan(0);
  const f = conn.childFrames()[0];
  if (!f) throw new Error('no content frame');
  await expect.poll(() => f.evaluate(() => document.getElementById('app')?.textContent ?? '')).toBe(r.id);
  return f;
}

/** A page on the resource's origin at top level (the refusal page): in the
 * same-site layout its storage is the embedded frame's, so it reads what the
 * frame stored. */
export async function probe(context: BrowserContext, r: Res, user = U1): Promise<Page> {
  const p = await context.newPage();
  await p.goto(`${await originOf(r, user)}/__rt-probe`);
  await expect(p.locator('body')).toContainText('only works inside the Lem dashboard');
  return p;
}

export interface Storage {
  local: string[];
  idb: string[];
  caches: string[];
  workers: string[];
}

export async function storageOf(p: Page): Promise<Storage> {
  return p.evaluate(async () => ({
    local: Object.keys(localStorage),
    idb: typeof indexedDB.databases === 'function' ? (await indexedDB.databases()).map((d) => d.name ?? '') : [],
    caches: await caches.keys(),
    workers: (await navigator.serviceWorker.getRegistrations()).map((r) => r.scope),
  }));
}

/** Plants canaries in the app's origin, as the app's own script. */
export async function plant(f: Frame, tag: string): Promise<void> {
  await f.evaluate(async (t) => {
    localStorage.setItem(`canary-${t}`, '1');
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open(`canary-${t}`, 1);
      req.onupgradeneeded = () => req.result.createObjectStore('s');
      req.onsuccess = () => {
        req.result.close();
        resolve();
      };
      req.onerror = () => reject(req.error);
    });
    await (await caches.open(`canary-${t}`)).put('/canary', new Response('1'));
    await fetch('/login');
  }, tag);
}

/** Every page in the context logs its console here. */
export function since<T extends { at: number }>(list: T[], t: number): T[] {
  return list.filter((x) => x.at >= t);
}
