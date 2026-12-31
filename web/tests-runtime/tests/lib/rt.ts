// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// "Acting as app script" means evaluating in the app's content frame; "a D
// hook" means evaluating in the dashboard page, standing for a buggy or
// compromised dashboard.

import { expect, test, type BrowserContext, type Frame, type Locator, type Page } from '@playwright/test';

export const D = 'https://app.lem.test';
// Another site than the dashboard's only in the panes measurements.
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
  /** Each request for an app page's shims (device-shim.js, ws-shim.js), with its Referer. */
  shims: { at: number; host: string; name: string; referer: string }[];
  /** When the fake CP sent a file a hold-xterm-<ms> hook held back. */
  held: { at: number; name: string }[];
  connections: { at: number; cid: string; user: string; resource: string; fp_b: string; transport: string; replaces: string | null }[];
  restarts: { at: number; cid: string; user: string; outcome: 'restarting' | 'refused'; why?: string }[];
  logouts: { at: number; had_session: boolean }[];
  client_errors: { cid: string; code: string }[];
  signaling_in: { at: number; user: string; type: string; cid: string | null }[];
  hosts: string[];
  build: string;
  workspace_puts: { user: string; revision: number; stored: boolean; tabs: number }[];
  /** Connection requests refused as user_mismatch. */
  connection_refusals: { user: string; named: string; machine: string; resource: string }[];
  /** Requests and signaling upgrades refused for naming another user than
   * the session's (Lem-User, ?user=). */
  user_refusals: { user: string; named: string; path: string }[];
  renames: { machine: string; resource?: string; from: string; to: string }[];
  /** machine.update requests that reached the machine. */
  updates: { machine: string; version: string }[];
  /** Every operation the fake machine opened. */
  operations: { at: number; machine: string; doc: { key: string; kind: string; args: Record<string, unknown> } }[];
  /** Requests for a machine's secret. */
  secrets: { machine: string }[];
  /** Machines a browser added with the link ceremony (POST /v1/links/{rid}/claim). */
  claims: { rid: string; user: string; tenant: string; machine_id: string; key_version: number; alias: string }[];
  /** Every request the dashboard's host received, test hooks aside: the line, Referer and body. */
  requests: { method: string; url: string; referer: string; body: string }[];
}

/** Everything the fake control plane was told since `since` (ms): request lines with their Referer,
 * bodies, WebSocket texts, and as kind 'host' what the machines told it. */
export async function cpWire(since = 0): Promise<{ at: number; kind: string; text: string }[]> {
  const r = await fetch(`${D}/__rt/wire?since=${since}`);
  return (await r.json()) as { at: number; kind: string; text: string }[];
}

/**
 * A token for one test to put in an app's address and look for in what the control plane was
 * told: 20 random characters, so no signature, id or other test's traffic carries it by chance.
 */
export function needle(): string {
  return `n${crypto.randomUUID().replaceAll('-', '').slice(0, 19)}`;
}

/** What of the told reached the control plane: an empty list when none of the needles did. */
export async function cpSaw(since: number, needles: string[]): Promise<string[]> {
  // A short needle turns up by chance in random text the control plane is told (a signature, a
  // key): it would report a leak that is not one.
  for (const n of needles) if (n.length < 16) throw new Error(`needle ${JSON.stringify(n)} is too short: use needle()`);
  return (await cpWire(since)).filter((w) => needles.some((n) => w.text.includes(n))).map((w) => `${w.kind}: ${w.text.slice(0, 300)}`);
}

export async function cpState(): Promise<CpState> {
  const r = await fetch(`${D}/__rt/state`);
  return (await r.json()) as CpState;
}

export type HostLine = Record<string, unknown> & { at: number };
/** Writes text to r's open streams as its program's output. */
export async function hostPrint(r: { id: string }, text: string): Promise<void> {
  const res = await fetch(`${HOST_API}/print?terminal=${r.id}`, { method: 'POST', body: text });
  expect(res.status).toBe(204);
}

/** Makes ./name, in the folder the terminals are in, a file that holds text. */
export async function hostFile(name: string, text: string): Promise<void> {
  const res = await fetch(`${HOST_API}/file?name=${encodeURIComponent(name)}`, { method: 'POST', body: text });
  expect(res.status).toBe(204);
}

/** Whether the listings of a folder of the machine wait; let go, those asked for meanwhile come. */
export async function holdList(path: string, hold: boolean): Promise<void> {
  const res = await fetch(`${HOST_API}/list?path=${encodeURIComponent(path)}&hold=${hold ? 1 : 0}`, { method: 'POST' });
  expect(res.status).toBe(204);
}

export async function hostLog(kind: 'syn' | 'upstream' | 'stdin' | 'resize' | 'scroll' | 'history' | 'view-in' | 'browser-candidates' | 'host-candidates' | 'rejections' | 'flood' | 'restarts' | 'dropped' | 'frames' | 'colours' | 'file' | 'read' | 'list' | 'agent' | 'setup' | 'open' | 'relay'): Promise<HostLine[]> {
  const r = await fetch(`${HOST_API}/log?kind=${kind}`);
  return (await r.json()) as HostLine[];
}

/** What r's stream took as input since its shell was told "sink": counted and
 * hashed by the fake host, in the order it arrived. */
export interface HostSink {
  bytes: number;
  frames: number;
  largest: number;
  sha256: string;
}
export async function hostSink(r: Res): Promise<HostSink> {
  const res = await fetch(`${HOST_API}/sink?terminal=${r.id}`);
  expect(res.status).toBe(200);
  return (await res.json()) as HostSink;
}

/** One row of a machine's sessions stream, as its engine sends it. */
export interface HostSession {
  terminal: string;
  title: string;
  folder: string;
  state: 'idle' | 'working' | 'blocked';
  since: number;
  session?: string;
  terminals?: string[];
}

/** What r's machine says on its sessions stream from now on: these sessions; 'refuse', which every
 * machine does until told otherwise; or 'end', once, as when the terminal it was asked through has
 * ended. raw is sent as it is. */
export async function hostSessions(r: { machine: string }, say: HostSession[] | 'refuse' | 'end' | { raw: string }, more = false): Promise<void> {
  const body = Array.isArray(say) ? `${JSON.stringify({ sessions: say, more })}\n` : typeof say === 'string' ? '' : say.raw;
  const res = await fetch(`${HOST_API}/sessions?machine=${r.machine}&do=${typeof say === 'string' ? say : 'say'}`, { method: 'POST', body });
  expect(res.status).toBe(204);
}

/** What r's machine says from now on to a page that asks for the sessions of every pane, which it refuses
 * as an older engine does until told; hostSessions first, for one that does not ask. */
export async function hostEveryPane(r: { machine: string }, say: HostSession[]): Promise<void> {
  const res = await fetch(`${HOST_API}/sessions?machine=${r.machine}&do=say&panes=every`, { method: 'POST', body: `${JSON.stringify({ sessions: say, more: false })}\n` });
  expect(res.status).toBe(204);
}

/** The machines a sessions stream is open to now, one entry a stream. */
export async function hostSessionsOpen(): Promise<string[]> {
  return (await (await fetch(`${HOST_API}/sessions`)).json()) as string[];
}

let emptied: string | null = null;

/** The first sign-in of each test attempt empties every user's workspace on
 * the fake CP, and takes away the terminals made there; later ones find what it
 * left, as another device would. */
export async function signIn(page: Page, as: 'u1' | 'u2' = 'u1', returnTo = '/'): Promise<void> {
  const attempt = `${test.info().testId}:${test.info().retry}`;
  if (emptied !== attempt) {
    emptied = attempt;
    expect((await page.request.post(`${D}/__rt/workspaces/reset`)).status()).toBe(204);
    // And the names rename.spec.ts changed.
    expect((await page.request.post(`${D}/__rt/names/reset`)).status()).toBe(204);
    expect((await page.request.post(`${D}/__rt/terminals/reset`)).status()).toBe(204);
  }
  await page.goto(`${D}/auth/login?as=${as}&return_to=${encodeURIComponent(returnTo)}`);
  // A phone's workspace has the way Home in its place.
  await expect(accountMenu(page).or(page.getByTestId('phone-back')).first()).toBeVisible();
}

/** Its name is "Account menu, <name>", with ", N new" while Activity has something. */
export const accountMenu = (page: Page) => page.getByRole('button', { name: /^Account menu/ });

export async function accountItem(page: Page, name: string): Promise<Locator> {
  const menu = page.getByRole('menu', { name: 'Account' });
  if ((await menu.count()) === 0) await accountMenu(page).click();
  await expect(menu).toBeVisible();
  return menu.locator('[role^="menuitem"]').filter({ hasText: new RegExp(`^${name}$`) });
}

export async function activityDialog(page: Page): Promise<Locator> {
  const dialog = page.getByRole('dialog', { name: 'Activity' });
  if ((await dialog.count()) === 0) await (await accountItem(page, 'Activity')).click();
  await expect(dialog).toBeVisible();
  return dialog;
}

export async function notificationsSwitch(page: Page): Promise<Locator> {
  return (await activityDialog(page)).getByRole('switch', { name: 'Browser notifications' });
}

export async function notificationsOn(page: Page): Promise<void> {
  const sw = await notificationsSwitch(page);
  await sw.click();
  await expect(sw).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Activity' })).toHaveCount(0);
}

export async function signOut(page: Page, opts: { noWaitAfter?: boolean } = {}): Promise<void> {
  await (await accountItem(page, 'Sign out')).click(opts);
}

/** Closes every signaling socket with 4000, as a restarting control plane does. */
export async function dropSignaling(): Promise<void> {
  const r = await fetch(`${D}/__rt/drop-signaling`, { method: 'POST' });
  expect(r.status).toBe(204);
}

/** Closes this session's open connections once, as a restarting engine does. */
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

/** On WebKit, Playwright's injected script adds this to a page the first time
 * a locator runs, and D's style-src rightly refuses it. */
const PLAYWRIGHT_PROBE = '<style>body {}</style>';

/** Install before pages load. */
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

export function openButton(page: Page, r: Res) {
  const terminal = r.id.startsWith('trm_');
  return page
    .getByRole('list', { name: terminal ? 'Terminals' : 'Apps' })
    .getByRole('button', { name: `${terminal ? 'Resume' : 'Open'} ${r.label}`, exact: true });
}

/** Returns without waiting for the tab to connect. */
export async function openFromMachine(page: Page, r: Res): Promise<void> {
  await go(page, `/machines/${r.machine}`);
  await openButton(page, r).click();
}

export function workspace(page: Page) {
  return page.getByRole('region', { name: 'Workspace' });
}

export async function open(page: Page, r: Res, { expectOpen = true } = {}): Promise<void> {
  await openFromMachine(page, r);
  // /workspace redirects to /workspaces.
  await expect(page).toHaveURL(new RegExp(`^${D}/workspaces?(?:/|$)`));
  if (!expectOpen) return;
  try {
    await expect(tab(page, r)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  } catch (e) {
    const bar = await workspace(page).innerText().catch(() => '');
    throw new Error(`${(e as Error).message}\nworkspace says: ${bar}`);
  }
}

/** Gives r's pane the keys with a press on the focus guard's cover. The press
 * does nothing else, so a click meant for the frame must follow. A pane that
 * already has the keys has no cover. Until a closed menu's shield lifts, that
 * click would go to the Workspace behind the frame. */
export async function activate(page: Page, r: Res): Promise<void> {
  await menusSettled(page);
  const cover = page.getByTestId(`cover-${r.id}`);
  if ((await cover.count()) > 0) await cover.click();
  await expect(cover).toHaveCount(0);
  await reached(page, page.getByTestId(`slot-${r.id}`));
}

/** Until the pointer reaches the frame in `slot`. Chromium routes it by the regions it last drew, so
 * for a time after a cover is gone a press still goes to the dashboard, where it does nothing. */
async function reached(page: Page, slot: Locator): Promise<void> {
  const box = await slot.boundingBox();
  if (box === null) throw new Error('the slot is not shown');
  await expect
    .poll(async () => {
      const seen = await page.evaluateHandle(() => {
        const got = { move: false };
        addEventListener('mousemove', () => (got.move = true), { capture: true, once: true });
        return got;
      });
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      return seen.evaluate((got) => got.move);
    }, { message: 'the pointer goes to the dashboard and not to the frame' })
    .toBe(false);
}

/** activate() for the pane holding frame f; `tap` presses as a touch. */
export async function activateFrame(page: Page, f: Frame, { tap = false } = {}): Promise<void> {
  await menusSettled(page);
  const top = f.parentFrame()?.parentFrame() === null ? f : (f.parentFrame() ?? f);
  const slot = await (await top.frameElement()).evaluate((e) => (e as Element).closest('[data-tab]')?.getAttribute('data-testid') ?? '');
  const cover = page.getByTestId(slot.replace(/^slot-/, 'cover-'));
  if ((await cover.count()) > 0) {
    // The cover can go between the count and the press (a just-opened tab gets
    // the keys once its frame is up), so a failed press counts only if the
    // cover is still there.
    await (tap ? cover.tap({ timeout: 5000 }) : cover.click({ timeout: 5000 })).catch(async (e: unknown) => {
      if ((await cover.count()) > 0) throw e;
    });
  }
  await expect(cover).toHaveCount(0);
  await expect.poll(() => top.evaluate(() => document.hasFocus()), { timeout: 5000 }).toBe(true);
  await reached(page, page.getByTestId(slot));
}

/** A press on the sidebar's edge, where nothing is focusable, takes the keys off every frame. */
export async function pressChrome(page: Page): Promise<void> {
  // A phone's one pane goes to the edges: the Workspace takes the keys itself.
  if (await page.getByTestId('phone-back').isVisible()) await workspace(page).focus();
  else await page.locator('aside:visible').click({ position: { x: 4, y: 4 } });
  await expect.poll(() => page.evaluate(() => document.activeElement?.tagName), { message: 'a frame kept the keys' }).not.toBe('IFRAME');
}

export async function openConnection(page: Page, r: Res) {
  // Left out of the header where there is nothing wrong with it to say: then it is in Details.
  const chip = workspace(page).getByRole('button', { name: `Connection: ${r.label}`, exact: true });
  if (await chip.isVisible()) await chip.click();
  else {
    await paneItem(page, r, 'Details');
    // A guest's Details are the connection's.
    const more = page.getByRole('dialog').getByRole('button', { name: 'Connection', exact: true });
    await expect(more.or(page.getByRole('dialog', { name: 'Connection' })).first()).toBeVisible();
    if (await more.isVisible()) await more.click();
  }
  const dialog = page.getByRole('dialog', { name: 'Connection' });
  await expect(dialog).toBeVisible();
  return dialog;
}

export async function relayOnly(page: Page, r: Res): Promise<void> {
  const dialog = await openConnection(page, r);
  await dialog.getByRole('button', { name: 'Relay only', exact: true }).click();
  await expect(dialog).toBeHidden();
}

export async function reconnect(page: Page, r: Res): Promise<void> {
  const dialog = await openConnection(page, r);
  await dialog.getByRole('button', { name: /^Reconnect \(\d+\)$/ }).click();
  await expect(dialog).toBeHidden();
}

export async function reconnectsLeft(page: Page, r: Res): Promise<string> {
  const dialog = await openConnection(page, r);
  const text = await dialog.getByRole('button', { name: /^Reconnect \(\d+\)$/ }).innerText();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  return text;
}

/** By resource ID: two terminals can both be labelled "shell". */
export function paneHead(page: Page, r: Res): Locator {
  return workspace(page).getByTestId('pane-head').filter({ has: page.getByTestId(`tab-${r.id}`) });
}

/** A resource as a list names it: two machines may each have a "shell". */
export const nameOn = (r: Res): string => `${r.label} on ${r.machine === RES.termA.machine ? 'alpha' : 'beta'}`;

export const paneName = (page: Page, r: Res): Locator => paneHead(page, r).getByTestId('pane-name');

/**
 * A press on a pane's name, which acts on the press itself and not on the click after it. On a touch
 * page it is a finger's: Firefox sends no pointer events there for a mouse, only the click.
 */
async function pressName(page: Page, name: Locator): Promise<void> {
  if (await page.evaluate(() => matchMedia('(pointer: coarse)').matches)) await name.tap();
  else await name.click();
}

/** Makes r's pane the one the user is in, by a press on its header: only that one has controls. */
export async function choosePane(page: Page, r: Res): Promise<void> {
  if ((await paneHead(page, r).getAttribute('data-on')) !== 'true') {
    // The bar takes no press within a menu's settle.
    await menusSettled(page);
    await pressName(page, paneName(page, r));
  }
  await expect(paneHead(page, r)).toHaveAttribute('data-on', 'true');
}

/** The menu under a pane's name, open. */
export async function paneMenu(page: Page, r: Res): Promise<Locator> {
  await choosePane(page, r);
  // A header takes no press within a menu's settle or the layout's.
  await menusSettled(page);
  await expect(workspace(page).getByTestId('panes')).not.toHaveAttribute('data-settling', 'true');
  await pressName(page, paneName(page, r));
  const menu = page.getByRole('menu').first();
  await expect(menu).toBeVisible();
  return menu;
}

export async function paneItem(page: Page, r: Res, name: string): Promise<void> {
  const item = (await paneMenu(page, r)).getByRole('menuitem', { name, exact: true });
  const opens = (await item.getAttribute('aria-haspopup')) !== null;
  await item.click();
  // What is pressed next on the bar would be a press within the menu's settle.
  if (!opens) await menusSettled(page);
}

export type Split = 'Split right' | 'Split down';

/** Leaves an empty pane beside r's. */
export async function splitPane(page: Page, r: Res, how: Split = 'Split right'): Promise<void> {
  await paneItem(page, r, 'Move');
  await page.getByRole('menuitem', { name: how, exact: true }).click();
  await expect(workspace(page).getByTestId('empty-pane')).toBeVisible();
  await menusSettled(page);
}

export async function closePane(page: Page, r: Res): Promise<void> {
  await choosePane(page, r);
  await menusSettled(page);
  await paneHead(page, r).getByRole('button', { name: 'Close pane' }).click();
}

/** On a phone, the name of the one pane shown: its other panes and the workspaces are in its menu. */
export const phoneMore = (page: Page): Locator =>
  workspace(page).getByTestId('pane-head').getByTestId('pane-name');

/** On a phone, shows another pane of the workspace as a user does. */
export async function phoneShow(page: Page, r: Res): Promise<void> {
  // A window made narrow keeps every pane's header until the browser tells the page of its width.
  await expect(workspace(page).getByTestId('pane-head')).toHaveCount(1);
  // A header takes no press within the layout's settle.
  await expect(workspace(page).getByTestId('panes')).not.toHaveAttribute('data-settling', 'true');
  await pressName(page, phoneMore(page));
  await page.getByRole('menuitem', { name: new RegExp(`^${nameOn(r)}`) }).click();
  await expect(paneHead(page, r)).toBeVisible();
}

export async function splitOpen(
  page: Page,
  r: Res,
  then: Res,
  { how = 'Split right', expectOpen = true }: { how?: Split; expectOpen?: boolean } = {},
): Promise<void> {
  await splitPane(page, r, how);
  await open(page, then, { expectOpen });
  await expect(paneHead(page, then)).toHaveCount(1);
}

export async function fullScreen(page: Page, r: Res): Promise<void> {
  await paneItem(page, r, 'Full screen');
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
  await drawn(page);
}

/** The terminals' theme, chosen in Settings with the workspace kept behind it; then back to it. */
export async function setTheme(page: Page, label: string): Promise<void> {
  await go(page, '/settings/appearance');
  // The Agent view's section, after it, has a Theme too.
  await page.getByLabel('Theme', { exact: true }).first().selectOption({ label });
  await go(page, '/workspaces');
}

/** Chromium routes a press into an out-of-process frame by the regions it last
 * drew, not by the DOM, so a click could reach what was there before. Three
 * frames: the change committed, drawn, and its regions updated. */
export async function drawn(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((done) => {
        let n = 0;
        const tick = () => (++n >= 3 ? done() : requestAnimationFrame(tick));
        requestAnimationFrame(tick);
      }),
  );
}

/** Safari's keyboard as iOS shows one: it covers the page, the layout viewport stays, and only the
 * visual viewport shrinks, to `left` px (null: the keyboard goes). Neither harness browser has it. */
export async function safariKeyboard(page: Page, left: number | null): Promise<void> {
  await page.evaluate((left) => {
    const w = window as unknown as { __vv?: PropertyDescriptor };
    if (left === null) {
      if (w.__vv !== undefined) Object.defineProperty(window, 'visualViewport', w.__vv);
      delete w.__vv;
    } else {
      w.__vv ??= Object.getOwnPropertyDescriptor(window, 'visualViewport') ?? Object.getOwnPropertyDescriptor(Window.prototype, 'visualViewport');
      const fake = Object.assign(new EventTarget(), { height: left, width: innerWidth, offsetTop: 0, offsetLeft: 0, pageTop: 0, pageLeft: 0, scale: 1 });
      Object.defineProperty(window, 'visualViewport', { configurable: true, get: () => fake });
    }
    dispatchEvent(new Event('resize'));
  }, left);
}

/** The page scrolls inside its own scroller, not the document, so the viewport
 * is made as tall as the page for the shot. */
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

export async function resourceFrame(page: Page, r: Res): Promise<Frame> {
  const origin = await originOf(r);
  const entry = r.id.startsWith('trm_') ? '/__bb/term' : '/__bb/start';
  await expect.poll(() => page.frames().some((f) => f.url() === origin + entry)).toBe(true);
  const f = page.frames().find((x) => x.url() === origin + entry);
  if (!f) throw new Error('no frame');
  return f;
}

export async function contentFrame(page: Page, r: Res): Promise<Frame> {
  const conn = await resourceFrame(page, r);
  await expect.poll(() => conn.childFrames().length, { timeout: 20_000 }).toBeGreaterThan(0);
  const f = conn.childFrames()[0];
  if (!f) throw new Error('no content frame');
  await expect(f.locator('#app')).toHaveText(r.id);
  return f;
}

type Holds = { __rtHold: (on: boolean) => void };

/** Before the page loads: lets held() stop the dashboard's performance.now() and its events' own
 * times, the clock its settles and hushes are timed by. */
export async function holdable(page: Page): Promise<void> {
  await page.addInitScript(() => {
    if (window !== window.top) return;
    const real = performance.now.bind(performance);
    let lost = 0;
    let at: number | null = null;
    Object.defineProperty(performance, 'now', { configurable: true, value: () => at ?? real() - lost });
    const stamp = Object.getOwnPropertyDescriptor(Event.prototype, 'timeStamp')?.get;
    Object.defineProperty(Event.prototype, 'timeStamp', {
      configurable: true,
      get(this: Event) {
        const t = (stamp?.call(this) as number) - lost;
        return at === null ? t : Math.min(t, at);
      },
    });
    (window as unknown as Holds).__rtHold = (on) => {
      if (on && at === null) at = real() - lost;
      else if (!on && at !== null) {
        lost = real() - at;
        at = null;
      }
    };
  });
}

/** Runs fn with the dashboard's clock stopped (holdable): a settle or hush begun meanwhile lasts
 * until fn ends, however slow the runner, and runs its full length from then. */
export async function held<T>(page: Page, fn: () => Promise<T>): Promise<T> {
  const hold = (on: boolean) => page.evaluate((h) => (window as unknown as Holds).__rtHold(h), on);
  await hold(true);
  let out: T;
  try {
    out = await fn();
  } catch (e) {
    await hold(false).catch(() => {});
    throw e;
  }
  await hold(false);
  return out;
}

/** Until no menu's settle shields a frame and a press reaches it. */
export async function menusSettled(page: Page): Promise<void> {
  await expect(page.locator('[data-menu-off]')).toHaveCount(0);
  await drawn(page);
}

/** In the same-site layout a top-level page on the resource's origin shares
 * the embedded frame's storage, so it reads what the frame stored. A frame page's path, which at
 * top level is the refusal page: an app's own path would hand on to its tab. */
export async function probe(context: BrowserContext, r: Res, user = U1): Promise<Page> {
  const p = await context.newPage();
  await p.goto(`${await originOf(r, user)}/__bb/start`);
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

export function since<T extends { at: number }>(list: T[], t: number): T[] {
  return list.filter((x) => x.at >= t);
}
