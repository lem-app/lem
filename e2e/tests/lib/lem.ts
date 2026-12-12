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

// The real topology, driven through the real dashboard: sign-in through the
// fake issuer, machines enrolled by enroll.spec.ts, resources created from
// the machine pages' dialogs, frames on their own origins. "Acting as app script"
// is evaluating in the app's content frame.

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createHmac, randomBytes } from 'node:crypto';
import { expect, test, type BrowserContext, type Frame, type Locator, type Page, type WebSocketRoute } from '@playwright/test';

export const D = 'https://app.lem.test';
/** The resource origins' suffix the control plane serves (e2e/compose.yaml):
 * lemhost.test, another registrable domain than D's (the default, as the
 * hosted service's lemhosted.app), or u.lem.test, the same-site self-host
 * layout (the samesite lane). */
export const SUFFIX = process.env.LEM_E2E_SUFFIX ?? 'lemhost.test';
/** Whether url is on a frame host (a name under SUFFIX), whatever its port. */
export function onSuffix(url: string): boolean {
  try {
    return new URL(url).hostname.endsWith(`.${SUFFIX}`);
  } catch {
    return false;
  }
}
/** A host's registrable domain under the harness's unlisted TLDs (.test):
 * its last two labels, as browsers and the public suffix list's default
 * rule take it. */
export const siteOf = (host: string): string => host.split('.').slice(-2).join('.');
/** The frames are on another site than D (ADR-0013 §7.1). */
export const CROSS_SITE = siteOf(new URL(D).hostname) !== siteOf(SUFFIX);
/** Own tabs are on in this lane's control plane (ADR-0014): its switch on
 * and the frames cross-site (scripts/e2e.sh sets LEM_E2E_OWN_TABS from the
 * lane's control*.json; the samesite lane turns the switch on and the site
 * check keeps them off). */
export const OWN_TABS = process.env.LEM_E2E_OWN_TABS === '1';
export const LOGS = '/logs';
export const APP_PORT = 8080;
/** c is behind a NAT, out of the browsers' reach (e2e/README.md, "Machine c"). */
export const MACHINES = { a: 'machine-a', b: 'machine-b', c: 'machine-c' } as const;
/** The enroll phase's signed-in browser state, kept for the revoke phase. */
export const ENROLL_SESSION = '/logs/alice-enroll-session.json';
export type MachineName = keyof typeof MACHINES;

/** The full run (E2E_FULL=1: pushes to the trunk and workflow_dispatch in
 * e2e.yml): O-18's 10-minute stream and 100 MB through the relay. Otherwise
 * (pull requests, scripts/e2e.sh by default) the same assertions over a
 * shorter stream and 10 MB relayed. Only durations and sizes depend on it,
 * never which assertions run (e2e/README.md, "Short and full runs"). */
export const FULL = process.env.E2E_FULL === '1';

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export const uniq = (p: string) => `${p}-${randomBytes(3).toString('hex')}`;

interface LabelModule {
  resourceOrigin(ids: { cpOrigin: string; userId: string; machineId: string; resourceId: string }, suffix: string, port: string): Promise<string>;
}
const label = (await import('/e2e/runtime/lem-label.js' as string)) as LabelModule;

// ---- logs and the harness's hands ------------------------------------------

export function log(name: string): string {
  try {
    return readFileSync(`${LOGS}/${name}`, 'utf8');
  } catch {
    return '';
  }
}

/** userID's relay handle, as the CP mints it (internal/cp/turn Handle):
 * the first 16 characters of lower-case base32 of HMAC-SHA256(K, userID),
 * K = HMAC-SHA256(TURN secret, "lem relay handle v1"). */
export function relayHandleOf(userId: string, pool: 'own' | 'shared' = 'own'): string {
  const secret = process.env.LEM_E2E_TURN_SECRET ?? '';
  if (secret === '') throw new Error('LEM_E2E_TURN_SECRET is not set (e2e/compose.yaml)');
  // The Shared pool (connections through a share) has its own handle, under
  // its own key (internal/cp/turn SharedHandle).
  const k = createHmac('sha256', secret)
    .update(pool === 'shared' ? 'lem relay shared handle v1' : 'lem relay handle v1')
    .digest();
  const mac = createHmac('sha256', k).update(userId).digest();
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of mac) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5 && out.length < 16) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return out;
}

/** The signed-in user's relay handle. */
export async function relayHandle(page: Page): Promise<string> {
  return relayHandleOf((await me(page)).user.id);
}

/** The relay allocations coturn holds now for the user with this handle,
 * by its log (coturn.log in the logs volume): each `allocation new` until
 * its `closed (2nd stage)` (ADR-0006 §3.6). Other identities of the lane
 * (the sign-in specs) are not counted. */
export function relayHeld(handle: string): number {
  return relaySessions(handle).held.size;
}

/** coturn's sessions for the handle: every one allocated so far (seen),
 * and those not closed yet (held). */
export function relaySessions(handle: string): { seen: Set<string>; held: Set<string> } {
  const seen = new Set<string>();
  const held = new Set<string>();
  const mine = `:${handle}>`;
  for (const l of log('coturn.log').split('\n')) {
    // coturn started again (the cut lane's `restart coturn`): what it held
    // before is gone, with no close logged for it.
    if (l.includes(' Coturn Version ')) held.clear();
    if (!l.includes(mine)) continue;
    const s = /\(session (\d+)\)$/.exec(l)?.[1];
    if (s === undefined) continue;
    if (l.includes(' allocation new, ')) {
      seen.add(s);
      held.add(s);
    } else if (l.includes(' closed (2nd stage), ')) held.delete(s);
  }
  return { seen, held };
}

/** The handle's allocations held now that were not yet made when
 * `before` (relaySessions(handle).seen) was taken: a new connection's
 * own, told apart from one that is still closing. */
export function relayHeldSince(handle: string, before: Set<string>): number {
  return [...relaySessions(handle).held].filter((s) => !before.has(s)).length;
}

/** Waits until the signed-in user holds no relay allocation, so that a
 * spec that needs the relay does not depend on what earlier specs left. */
export async function relayIdle(page: Page, timeoutMs = 120_000): Promise<void> {
  const handle = await relayHandle(page);
  await expect
    .poll(() => relayHeld(handle), { timeout: timeoutMs, intervals: [500], message: 'the relay allocations of earlier specs to end' })
    .toBe(0);
}

/** Asks scripts/e2e.sh to act on the topology (a fixed list: restart
 * a-engine, b-engine, edge-engine or control; stop or start a-engine, b-engine
 * or control; reenrol b; udp-block or udp-open c, machine c's UDP out;
 * cut, outage or uncut c, machine c's media path both ways). */
export async function ask(action: string, timeoutMs = 120_000): Promise<void> {
  const dir = `${LOGS}/ctl`;
  mkdirSync(dir, { recursive: true });
  const id = `${Date.now()}-${randomBytes(4).toString('hex')}`;
  writeFileSync(`${dir}/${id}.req.tmp`, `${action}\n`);
  renameSync(`${dir}/${id}.req.tmp`, `${dir}/${id}.req`);
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(`${dir}/${id}.done`)) {
    if (Date.now() > deadline) throw new Error(`the harness did not ${action}`);
    await sleep(500);
  }
  const res = readFileSync(`${dir}/${id}.done`, 'utf8').trim();
  if (res !== 'ok') throw new Error(`harness: ${action}: ${res}`);
}

/** Polls until both machines are listed active and online (after a restart
 * of the control plane or an engine, for the specs that follow). */
export async function bothOnline(page: Page, timeout = 120_000): Promise<void> {
  await expect
    .poll(async () => (await machines(page).catch(() => [])).filter((m) => m.status === 'active' && m.online).length, {
      timeout,
      message: 'both machines online again',
    })
    .toBeGreaterThanOrEqual(2);
}

// ---- signaling ----------------------------------------------------------------

/** A network blip as one page sees it, with the control plane up. Installed
 * before the page loads, it passes the page's signaling sockets through.
 * drop() closes the open ones (4000 to the page; the CP sees its socket
 * close, ADR-0002 §10) and holds every new one CONNECTING until release(),
 * which hands them to the CP as usual. */
export async function holdSignaling(page: Page): Promise<{ drop(): void; release(): void }> {
  const live = new Set<{ page: WebSocketRoute; server: WebSocketRoute }>();
  let gate: Promise<void> | null = null;
  let open = () => {};
  await page.routeWebSocket(/\/v1\/signaling(\?user=[^&]*)?$/, async (ws) => {
    // A route handler that has not returned leaves the page's socket
    // CONNECTING: it neither opens nor fails.
    if (gate !== null) await gate;
    const server = ws.connectToServer();
    live.add({ page: ws, server });
  });
  return {
    drop() {
      gate ??= new Promise<void>((r) => (open = r));
      for (const p of live) {
        p.page.close({ code: 4000, reason: 'e2e: signaling blip' });
        p.server.close();
      }
      live.clear();
    },
    release() {
      gate = null;
      open();
    },
  };
}

/** One signaling message the page sent (out) or got (in). */
export interface Signal {
  at: number;
  dir: 'in' | 'out';
  type: string;
  cid?: string;
  candidate?: string;
}

/** Records every message of the page's signaling sockets, both ways,
 * passing each through unchanged. Installed before the page loads. */
export async function watchSignaling(page: Page): Promise<Signal[]> {
  return (await tapSignaling(page)).seen;
}

/** watchSignaling, and a blip as holdSignaling's: drop() closes the open
 * sockets (4000 to the page) and holds every new one CONNECTING until
 * release(). */
export async function tapSignaling(page: Page): Promise<{ seen: Signal[]; drop(): void; release(): void }> {
  const seen: Signal[] = [];
  const note = (dir: Signal['dir'], m: string | Buffer) => {
    if (typeof m !== 'string') return;
    try {
      const j = JSON.parse(m) as { type?: unknown; cid?: unknown; candidate?: unknown };
      if (typeof j.type !== 'string') return;
      seen.push({
        at: Date.now(),
        dir,
        type: j.type,
        cid: typeof j.cid === 'string' ? j.cid : undefined,
        candidate: typeof j.candidate === 'string' ? j.candidate : undefined,
      });
    } catch {
      // not JSON: not a message of the wire contract
    }
  };
  const live = new Set<{ page: WebSocketRoute; server: WebSocketRoute }>();
  let gate: Promise<void> | null = null;
  let open = () => {};
  await page.routeWebSocket(/\/v1\/signaling(\?user=[^&]*)?$/, async (ws) => {
    // A route handler that has not returned leaves the page's socket
    // CONNECTING: it neither opens nor fails.
    if (gate !== null) await gate;
    const server = ws.connectToServer();
    live.add({ page: ws, server });
    ws.onMessage((m) => {
      note('out', m);
      server.send(m);
    });
    server.onMessage((m) => {
      note('in', m);
      ws.send(m);
    });
  });
  return {
    seen,
    drop() {
      gate ??= new Promise<void>((r) => (open = r));
      for (const p of live) {
        p.page.close({ code: 4000, reason: 'e2e: signaling blip' });
        p.server.close();
      }
      live.clear();
    },
    release() {
      gate = null;
      open();
    },
  };
}

/** Records the page's permit requests (POST /v1/connections): each is a
 * connection or a reconnect. */
export function permitRequests(page: Page): number[] {
  const at: number[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url() === `${D}/v1/connections`) at.push(Date.now());
  });
  return at;
}

// ---- sign-in ----------------------------------------------------------------

/** The sign-in buttons the dashboard shows: one per configured issuer
 * (e2e/config/control.json), the fake OIDC issuer and the fake GitHub. */
export const PROVIDERS = { idp: 'Sign in with Test IdP', github: 'Sign in with GitHub (fake)' } as const;
export type ProviderName = keyof typeof PROVIDERS;

/** The fake OIDC issuer's people (e2e/compose.yaml), each on the allowlist
 * (scripts/e2e.sh): alice owns the machines; bob is the person sharing
 * tests invite; dave is a stranger to every share; erin claims bob's
 * address unverified, so no invitation to it is hers. (carol is never
 * allowed in.) Three signed in at once: lib/people.ts. */
export type Person = 'alice' | 'bob' | 'dave' | 'erin';

/** The account menu's button (the sidebar's foot, the top bar on a phone):
 * there while signed in. */
export const accountMenu = (page: Page): Locator => page.getByRole('button', { name: /^Account menu/ });

/** Signs out from the account menu. */
export async function signOut(page: Page, opts: { noWaitAfter?: boolean } = {}): Promise<void> {
  await accountMenu(page).click();
  await page.getByRole('menu', { name: 'Account' }).getByRole('menuitem', { name: 'Sign out' }).click(opts);
}

/** Opens Settings & security from the account menu. */
export async function openSettings(page: Page): Promise<void> {
  await accountMenu(page).click();
  await page.getByRole('menu', { name: 'Account' }).getByRole('menuitem', { name: 'Settings & security' }).click();
}

/** Signs in through the dashboard's sign-in button for a provider and that
 * fake's chooser (a Person at the OIDC issuer, alice-gh at GitHub). */
export async function signIn(page: Page, who: Person | 'alice-gh' = 'alice', returnTo = '/', provider: ProviderName = who === 'alice-gh' ? 'github' : 'idp'): Promise<void> {
  // The workspace is the control plane's, per user, across browsers: each
  // test starts from an empty one (as each starts from a fresh browser), so
  // what an earlier test left open is not restored here. Once per test (an
  // attempt): a later sign-in in the test finds what the test left. The
  // first one signs in to Home, where nothing of the workspace connects,
  // empties it there, and only then goes where it was asked to.
  const attempt = `${test.info().testId}:${test.info().retry}`;
  const first = emptied.get(who) !== attempt;
  const signedIn = () => expect(accountMenu(page)).toBeVisible({ timeout: 20_000 });
  await page.goto(D + (first ? '/' : returnTo));
  const link = page.getByRole('link', { name: PROVIDERS[provider] });
  await expect(link).toBeVisible();
  await link.click();
  await page.locator(`button[data-sub="${who}"]`).click();
  await signedIn();
  if (!first) return;
  emptied.set(who, attempt);
  const had = await emptyWorkspace(page);
  if (returnTo !== '/') await page.goto(D + returnTo);
  else if (had) await page.reload();
  else return;
  await signedIn();
}

const emptied = new Map<string, string>();

export const EMPTY_WORKSPACE = { v: 1, tabs: [], layout: 'single', panes: ['', ''], focus: 0 };

/** The header every dashboard request carries (Lem-User: the user its page
 * was built for), here the session's own user as GET /v1/me names it. */
export async function asPage(page: Page): Promise<Record<string, string>> {
  return { 'Lem-User': (await me(page)).user.id };
}

interface DocPane {
  id: string;
  machine_id: string;
  kind: string;
  ref: string;
}

/** The signed-in user's workspace document (GET /v1/workspace): version 1
 * until a dashboard reads it, which moves it to version 2 (ADR-0015 §4.5). */
export async function workspaceDoc(page: Page): Promise<{
  user_id: string;
  revision: number;
  state:
    | { v: 1; tabs: DocPane[]; layout: string; panes: string[]; focus: number }
    | { v: 2; workspaces: { id: string }[]; panes: DocPane[]; cells: unknown[] };
}> {
  const r = await page.request.get(`${D}/v1/workspace`, { headers: await asPage(page) });
  expect(r.status()).toBe(200);
  return (await r.json()) as Awaited<ReturnType<typeof workspaceDoc>>;
}

/** The resources a workspace document holds, in order: version 1's tabs,
 * version 2's panes. */
export function docRefs(state: Awaited<ReturnType<typeof workspaceDoc>>['state']): string[] {
  return (state.v === 1 ? state.tabs : state.panes).map((p) => p.ref);
}

/** Empties the signed-in user's workspace on the control plane; true if
 * there was anything to empty. */
export async function emptyWorkspace(page: Page): Promise<boolean> {
  for (let i = 0; i < 3; i++) {
    const cur = await workspaceDoc(page);
    const one = cur.state.v === 1 ? cur.state.layout === 'single' : cur.state.workspaces.length <= 1;
    if (docRefs(cur.state).length === 0 && one) return false;
    const r = await page.request.put(`${D}/v1/workspace`, { headers: { Origin: D, 'Lem-User': cur.user_id }, data: { user_id: cur.user_id, revision: cur.revision, state: EMPTY_WORKSPACE } });
    if (r.status() === 200) return true;
    expect(r.status(), 'emptying the workspace').toBe(409);
  }
  throw new Error('the workspace could not be emptied');
}

/** Runs a sign-in at a provider as who, by the sign-in button's own link
 * (typed, so that it works in a browser already signed in), and waits for
 * the page it ends on, whatever it is. */
export async function signInAttempt(page: Page, who: string, provider: ProviderName): Promise<void> {
  await page.goto(`${D}/auth/login?issuer=${provider}&return_to=%2F`);
  await page.locator(`button[data-sub="${who}"]`).click();
  await page.waitForURL((u) => u.pathname.startsWith(`/auth/callback/${provider}`) || u.pathname === '/');
}

/** The session cookie's value in a context (it is HttpOnly: never in a page). */
export async function sessionCookie(context: BrowserContext): Promise<string> {
  return (await context.cookies(D)).find((c) => c.name === '__Host-lem_session')?.value ?? '';
}

/** /v1/me, as the dashboard reads it. */
export interface Me {
  user: { id: string; email?: string };
  tenant: { id: string };
  session_id?: string;
  notices?: { seq: number; kind: 'added' | 'rekeyed'; machine_id: string; alias: string; at: number; network?: string }[];
}

export async function me(page: Page): Promise<Me> {
  const r = await page.request.get(`${D}/v1/me`);
  expect(r.status()).toBe(200);
  return (await r.json()) as Me;
}

export interface Machine {
  machine_id: string;
  alias: string;
  status: string;
  online: boolean;
}

export async function machines(page: Page): Promise<Machine[]> {
  const r = await page.request.get(`${D}/v1/machines`, { headers: await asPage(page) });
  expect(r.status()).toBe(200);
  return ((await r.json()) as { machines: Machine[] }).machines;
}

export async function machineId(page: Page, m: MachineName): Promise<string> {
  const found = (await machines(page)).find((x) => x.alias === MACHINES[m] && x.status === 'active');
  if (!found) throw new Error(`no active ${MACHINES[m]}`);
  return found.machine_id;
}

// ---- navigation ---------------------------------------------------------------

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
}

export interface Res {
  machine: string;
  id: string;
  label: string;
  kind: 'terminal' | 'app';
}

async function inventory(page: Page, machine: string): Promise<{ ref: { kind: string; id: string }; label: string; state?: string }[]> {
  const r = await page.request.get(`${D}/v1/machines/${machine}/resources`, { headers: await asPage(page) });
  if (r.status() !== 200) return [];
  return ((await r.json()) as { resources: { ref: { kind: string; id: string }; label: string; state?: string }[] }).resources;
}

/** The Workspaces view: the panes and their frames. */
export function workspace(page: Page) {
  return page.getByRole('region', { name: 'Workspace' });
}

/** r's pane's connection state (data-status, data-path): there while its
 * pane is shown. */
export function tab(page: Page, r: Res) {
  return page.getByTestId(`tab-${r.id}`);
}

/** r's pane's header, while its pane is shown. */
export function paneHead(page: Page, r: Res) {
  return workspace(page).getByTestId('pane-head').filter({ has: tab(page, r) });
}

/** Shows r's pane in page's Workspace: from its machine page when its
 * workspace is not the one shown (an open shows the pane there is and
 * connects nothing more). */
export async function showPane(page: Page, r: Res): Promise<void> {
  await go(page, '/workspace');
  if ((await tab(page, r).count()) === 0) await openFromMachine(page, r);
  await expect(tab(page, r)).toHaveCount(1);
}

/** The card button that opens r on its machine page: "Resume <label>" (a
 * terminal) or "Open <label>" (an app). */
export function openButton(page: Page, r: Res) {
  return page
    .getByRole('list', { name: r.kind === 'terminal' ? 'Terminals' : 'Apps' })
    .getByRole('button', { name: `${r.kind === 'terminal' ? 'Resume' : 'Open'} ${r.label}`, exact: true });
}

/** The item `name` of r's pane's More menu, the menu left open. More is
 * pressed once, after the layout has settled (a press within the settle is
 * not the user's: Tiling.tsx); a menu that does not open, or an item that
 * is not there, fails. An item can wait in the open menu for what it needs
 * (Open in its own tab, for its t label): it is waited for, not reopened. */
export async function paneMenuItem(page: Page, r: Res, name: string): Promise<Locator> {
  await expect(workspace(page).getByTestId('panes')).not.toHaveAttribute('data-settling', 'true');
  await workspace(page).getByRole('button', { name: `More: ${r.label}`, exact: true }).click();
  await expect(page.getByRole('menu', { name: `More: ${r.label}` })).toBeVisible();
  const item = page.getByRole('menuitem', { name, exact: true });
  await expect(item).toBeVisible({ timeout: 15_000 });
  return item;
}

/** Closes r's pane (what runs in it keeps running): its More menu's Close pane. */
export async function closeTab(page: Page, r: Res): Promise<void> {
  await (await paneMenuItem(page, r, 'Close pane')).click();
  await expect(tab(page, r)).toHaveCount(0);
}

/** Takes the keys off every frame onto the dashboard, as a press on its
 * chrome does: a press in the Workspaces view's margin (the <main> around
 * the panes: no control, nothing focusable). */
export async function pressChrome(page: Page): Promise<void> {
  await page.locator('main').click({ position: { x: 2, y: 2 } });
}

/**
 * Creating a terminal or connecting an app opens it in the workspace, and
 * the helpers leave it there, open, on /workspace: open() afterwards shows
 * that tab and connects nothing more. Each connection costs a permit and a
 * TURN credential, and the user's mint limit (internal/cp/turn,
 * MintsPerUser) does not cover a second one per creation across a lane. A
 * caller that needs a fresh connection closes the tab first (closeTab).
 *
 * wait: false returns as soon as the tab shows, still connecting, for a
 * test that changes its transport at once (an 'auto' open left to fall
 * back to the relay would cost a connection more).
 */
export interface Making {
  wait?: boolean;
}

async function created(page: Page, machine: string, dialog: Locator, kind: Res['kind'], name: string, { wait = true }: Making): Promise<Res> {
  try {
    await expect(page).toHaveURL(new RegExp(`^${D}/workspaces?$`), { timeout: 45_000 });
  } catch (e) {
    const said = await dialog.innerText().catch(() => '');
    throw new Error(`${(e as Error).message}\nthe dialog says: ${said}`);
  }
  const it = (await inventory(page, machine)).find((x) => x.label === name);
  if (!it) throw new Error(`${kind} ${name} not in the inventory`);
  const r: Res = { machine, id: it.ref.id, label: name, kind };
  if (!wait) {
    await expect(tab(page, r)).toHaveCount(1);
    return r;
  }
  try {
    await expect(tab(page, r)).toHaveAttribute('data-status', 'open', { timeout: 45_000 });
  } catch (e) {
    const bar = await workspace(page).innerText().catch(() => '');
    throw new Error(`${(e as Error).message}\nthe new ${kind} opened, but the workspace says: ${bar}`);
  }
  return r;
}

/** Creates a terminal from its machine page (New terminal); resolves once its tab says open (see created). */
export async function createTerminal(page: Page, machine: string, name = uniq('t'), making: Making = {}): Promise<Res> {
  await go(page, `/machines/${machine}`);
  await page.getByRole('main').getByRole('button', { name: 'New terminal', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'New terminal' });
  await expect(dialog.getByLabel('Run on')).toHaveValue(machine);
  await dialog.getByLabel('Name', { exact: true }).fill(name);
  await dialog.getByRole('button', { name: 'Create terminal' }).click();
  return created(page, machine, dialog, 'terminal', name, making);
}

/** Connects the test app's port from its machine page (Connect app); resolves once its tab says open (see created). */
export async function connectApp(page: Page, machine: string, name = uniq('app'), port = APP_PORT, making: Making = {}): Promise<Res> {
  await go(page, `/machines/${machine}`);
  await page.getByRole('main').getByRole('button', { name: 'Connect app', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Connect an app' });
  await expect(dialog.getByLabel('Run on')).toHaveValue(machine);
  await dialog.getByLabel('Name', { exact: true }).fill(name);
  await dialog.getByLabel('Loopback port').fill(String(port));
  await dialog.getByRole('button', { name: 'Connect and open' }).click();
  return created(page, machine, dialog, 'app', name, making);
}

/**
 * Connects a port by picking it from Connect an app's "Found on this
 * machine" (app.discover): the row whose name matches `row`. Checks that the
 * pick filled the port field, then names the app and connects it.
 */
export async function connectFoundApp(page: Page, machine: string, row: RegExp, port: number, name = uniq('found')): Promise<Res> {
  await go(page, `/machines/${machine}`);
  await page.getByRole('main').getByRole('button', { name: 'Connect app', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Connect an app' });
  await expect(dialog.getByLabel('Run on')).toHaveValue(machine);
  const found = dialog.getByRole('list', { name: 'Found on this machine' });
  await found.getByRole('button', { name: row }).click({ timeout: 30_000 });
  await expect(dialog.getByLabel('Loopback port')).toHaveValue(String(port));
  await dialog.getByLabel('Name', { exact: true }).fill(name);
  await dialog.getByRole('button', { name: 'Connect and open' }).click();
  return created(page, machine, dialog, 'app', name, {});
}

/** Goes to r's machine page and presses its open button; returns at once. */
export async function openFromMachine(page: Page, r: Res): Promise<void> {
  await go(page, `/machines/${r.machine}`);
  await openButton(page, r).click();
}

/** Opens a resource from its machine page; resolves once the tab says open. */
export async function open(page: Page, r: Res, { expectOpen = true } = {}): Promise<void> {
  await openFromMachine(page, r);
  await expect(page).toHaveURL(new RegExp(`^${D}/workspaces?$`));
  if (!expectOpen) return;
  try {
    await expect(tab(page, r)).toHaveAttribute('data-status', 'open', { timeout: 45_000 });
  } catch (e) {
    const bar = await workspace(page).innerText().catch(() => '');
    throw new Error(`${(e as Error).message}\nworkspace says: ${bar}`);
  }
}

/** The connection dialog of r's pane (its pane head's "Connection: <label>"). */
export async function openConnection(page: Page, r: Res): Promise<Locator> {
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

/** The reconnects the dashboard has left, as r's connection dialog says ("Reconnect (n)"). */
export async function reconnectsLeft(page: Page, r: Res): Promise<number> {
  const dialog = await openConnection(page, r);
  const text = await dialog.getByRole('button', { name: /^Reconnect \(\d+\)$/ }).innerText();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  const n = /\((\d+)\)/.exec(text)?.[1];
  if (n === undefined) throw new Error(`no count in ${text}`);
  return Number(n);
}

/** Deletes an app from its machine page: More, Delete app, and the question's Delete <label>. */
export async function deleteApp(page: Page, r: Res): Promise<void> {
  await go(page, `/machines/${r.machine}`);
  await page.getByRole('list', { name: 'Apps' }).getByRole('button', { name: `More: ${r.label}`, exact: true }).click();
  const dialog = page.getByRole('dialog', { name: r.label, exact: true });
  await dialog.getByRole('button', { name: 'Delete app' }).click();
  await dialog.getByRole('alertdialog', { name: `Delete ${r.label}` }).getByRole('button', { name: `Delete ${r.label}`, exact: true }).click();
  await expect(dialog).toBeHidden({ timeout: 30_000 });
}

export async function originOf(page: Page, r: Res): Promise<string> {
  const { user } = await me(page);
  return label.resourceOrigin({ cpOrigin: D, userId: user.id, machineId: r.machine, resourceId: r.id }, SUFFIX, '');
}

/** The resource frame D holds (connection frame or terminal frame). */
export async function resourceFrame(page: Page, r: Res): Promise<Frame> {
  const origin = await originOf(page, r);
  const entry = r.kind === 'terminal' ? '/__bb/term' : '/__bb/start';
  await expect.poll(() => page.frames().some((f) => f.url() === origin + entry), { timeout: 20_000 }).toBe(true);
  const f = page.frames().find((x) => x.url() === origin + entry);
  if (!f) throw new Error('no frame');
  return f;
}

/** The app's content frame: where the app's own script runs. */
export async function contentFrame(page: Page, r: Res): Promise<Frame> {
  const conn = await resourceFrame(page, r);
  await expect.poll(() => conn.childFrames().length, { timeout: 30_000 }).toBeGreaterThan(0);
  const f = conn.childFrames()[0];
  if (!f) throw new Error('no content frame');
  await expect.poll(() => f.evaluate(() => document.getElementById('app')?.textContent ?? '').catch(() => ''), { timeout: 30_000 }).toBe(
    'lem e2e testapp',
  );
  return f;
}

/** Gives f's pane the keys as the user does: a press on the dashboard's
 * cover over it. Every frame without the keys by the dashboard's own act is
 * covered (the focus guard, web/dashboard/src/runtime/focus-guard.ts); the
 * press does nothing else, so a click meant for the frame comes after. */
export async function activateFrame(page: Page, f: Frame): Promise<void> {
  const slot = await (await f.frameElement()).evaluate((e) => (e as Element).closest('[data-tab]')?.getAttribute('data-testid') ?? '');
  const cover = page.getByTestId(slot.replace(/^slot-/, 'cover-'));
  if ((await cover.count()) > 0) {
    // The cover can go between the count and the press: a give on its way (a
    // tab just opened gets the keys once its frame is up). A press that waits
    // for it then never ends, so its error counts only if the cover is there.
    await cover.click({ timeout: 5000 }).catch(async (e: unknown) => {
      if ((await cover.count()) > 0) throw e;
    });
  }
  await expect(cover).toHaveCount(0);
}

// ---- D's focus log around a click (typeIn) -------------------------------------

/** At most this many entries in the log; older ones are dropped. */
const FOCUS_LOG_MAX = 400;

/**
 * Starts a log, in D's document, of where the keys are: D's focus, blur,
 * focusin and focusout, pointer and mouse presses, document.activeElement
 * and document.hasFocus() sampled every 4 ms (written only when they
 * change), a frame's keys and focus_out messages (their type and `has`
 * only), and the dashboard's cover and keys marks coming and going. It only
 * listens and samples: it focuses nothing and cancels nothing. Elements are
 * named by tag, id and test id only, never by their text. Times are ms since
 * the start; the grant (a `data-keys` mark) is noted as found at the start
 * or when it comes.
 */
async function focusLogStart(page: Page): Promise<void> {
  await page.evaluate((max) => {
    type Log = { stop: () => string[] };
    const w = window as unknown as { __lemFocusLog?: Log };
    w.__lemFocusLog?.stop();
    const t0 = performance.now();
    const out: string[] = [];
    const push = (s: string) => {
      out.push(`${(performance.now() - t0).toFixed(1)} ${s}`);
      if (out.length > max) out.shift();
    };
    const name = (e: EventTarget | null): string => {
      if (!(e instanceof Element)) return e === window ? 'window' : e === document ? 'document' : String(e);
      const id = e.id === '' ? '' : `#${e.id}`;
      const tid = e.getAttribute('data-testid');
      return `${e.tagName.toLowerCase()}${id}${tid === null ? '' : `[${tid}]`}`;
    };
    const where = () => `active=${name(document.activeElement)} hasFocus=${document.hasFocus()}`;
    const marks = () => {
      const keys = document.querySelector('[data-keys="true"][data-testid^="slot-"]');
      return `cover=${document.querySelectorAll('[data-testid^="cover-"]').length} keys=${keys === null ? 'none' : name(keys)}`;
    };
    let lastWhere = where();
    let lastMarks = marks();
    push(`start ${lastWhere} ${lastMarks}`);
    const onEvent = (e: Event) => push(`${e.type} target=${name(e.target)} ${where()}`);
    const docEvents = ['focusin', 'focusout', 'pointerdown', 'mousedown', 'visibilitychange'];
    const winEvents = ['focus', 'blur'];
    for (const t of docEvents) document.addEventListener(t, onEvent, { capture: true, passive: true });
    for (const t of winEvents) window.addEventListener(t, onEvent, { passive: true });
    const onMessage = (e: MessageEvent) => {
      const d: unknown = e.data;
      if (typeof d !== 'object' || d === null) return;
      const t = (d as { t?: unknown }).t;
      if (t !== 'keys' && t !== 'focus_out') return;
      const has = (d as { has?: unknown }).has;
      push(`message ${t}${typeof has === 'boolean' ? ` has=${has}` : ''} from ${e.origin === location.origin ? 'D' : 'a frame'} ${where()}`);
    };
    window.addEventListener('message', onMessage);
    const timer = setInterval(() => {
      const s = where();
      if (s !== lastWhere) push(`sample ${s}`);
      lastWhere = s;
    }, 4);
    const obs = new MutationObserver(() => {
      const m = marks();
      if (m !== lastMarks) push(`marks ${m} ${where()}`);
      lastMarks = m;
    });
    obs.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-keys', 'data-testid'] });
    w.__lemFocusLog = {
      stop: () => {
        clearInterval(timer);
        obs.disconnect();
        for (const t of docEvents) document.removeEventListener(t, onEvent, { capture: true });
        for (const t of winEvents) window.removeEventListener(t, onEvent);
        window.removeEventListener('message', onMessage);
        delete w.__lemFocusLog;
        return out;
      },
    };
    (w as unknown as { __lemFocusMark?: (s: string) => void }).__lemFocusMark = push;
  }, FOCUS_LOG_MAX);
}

/** A line of the test's own in the log (the click, the re-check). */
async function focusLogMark(page: Page, what: string): Promise<void> {
  await page.evaluate((s) => (window as unknown as { __lemFocusMark?: (s: string) => void }).__lemFocusMark?.(`TEST ${s}`), what).catch(() => {});
}

/** Stops the log and returns it; null if the page has none (it navigated). */
async function focusLogStop(page: Page): Promise<string[] | null> {
  return page
    .evaluate(() => {
      const w = window as unknown as { __lemFocusLog?: { stop: () => string[] }; __lemFocusMark?: unknown };
      delete w.__lemFocusMark;
      return w.__lemFocusLog?.stop() ?? null;
    })
    .catch(() => null);
}

/** results/lost-grant.txt: one line a test whose click lost the keys (the
 * workflows put it in the job summary, as retried.txt). */
const LOST_GRANT = new URL('../results/lost-grant.txt', import.meta.url);

/** A click into a terminal whose keys the dashboard took back: attached to
 * the test (D's focus log), annotated, and listed in results/lost-grant.txt.
 * Not a failure: typeIn clicks again, and still requires the text typed. */
async function recordLostGrant(log: string[] | null): Promise<void> {
  const info = test.info();
  const where = `${info.titlePath.join(' › ')}${info.retry > 0 ? ` (retry ${info.retry})` : ''}`;
  info.annotations.push({ type: 'lost-grant', description: 'the dashboard took the keys back after a click into the terminal (see the attached focus log)' });
  const body = (log ?? ['(no log: the page navigated)']).join('\n');
  await info.attach('lost-grant-focus-log', { body, contentType: 'text/plain' });
  try {
    mkdirSync(new URL('lost-grant/', LOST_GRANT), { recursive: true });
    appendFileSync(LOST_GRANT, `lost grant after a click: ${where}\n`);
    // The log beside it too: logs are uploaded only when a job fails, and
    // typeIn clicks again, so the summary shows it (e2e.yml).
    const file = `${info.testId}-${info.retry}-${randomBytes(3).toString('hex')}.txt`;
    writeFileSync(new URL(`lost-grant/${file}`, LOST_GRANT), `${where}\n${body}\n`);
  } catch (e) {
    process.stdout.write(`typeIn: cannot write ${LOST_GRANT.pathname}: ${String(e)}\n`);
  }
}

/** Types into a terminal frame and waits for the text to appear. */
export async function typeIn(page: Page, f: Frame, text: string, expectText: string | RegExp): Promise<void> {
  // The keys go where the focus is, and a click can miss the frame: right
  // after a viewport resize Chromium delivered it to D's document, on the
  // IFRAME element, and the frame never saw it (measured: D's mousedown and
  // focusin on the iframe, the frame's textarea blur, then every key on the
  // IFRAME in D). A script cannot focus the frame (focus without user
  // activation is denied), so the click is repeated until the terminal has
  // the focus. And until it keeps them: on CI's Chromium the dashboard took
  // the keys back to the Workspace right after a click made within ~100 ms of
  // its own give (its cover came back within 15 ms of the click; the frame
  // still read as focused at the check, and lost the keys a few ms later), so
  // what was typed went to the Workspace. The keys are read again past the
  // focus guard's last re-take and late-landing windows (LEAVE_MS, 250 ms),
  // the frame's and the dashboard's side (its cover gone).
  // A click whose keys the dashboard took back is recorded, with D's focus
  // log around it (focusLogStart), the first time in this typeIn: the cause
  // is not known yet (PR #343).
  const slot = await (await f.frameElement()).evaluate((e) => (e as Element).closest('[data-tab]')?.getAttribute('data-testid') ?? '');
  const cover = page.getByTestId(slot.replace(/^slot-/, 'cover-'));
  const focused = () => f.evaluate(() => document.hasFocus() && document.activeElement?.classList.contains('xterm-helper-textarea') === true);
  let recorded = false;
  await expect
    .poll(
      async () => {
        await focusLogStart(page);
        let log: string[] | null = null;
        let lost = false;
        try {
          await activateFrame(page, f);
          await focusLogMark(page, 'click');
          await f.locator('.xterm').click();
          if (!(await focused())) return false;
          await focusLogMark(page, 'frame focused after the click');
          await page.waitForTimeout(300);
          const kept = await focused();
          const covered = (await cover.count()) > 0;
          await focusLogMark(page, `re-check: frame focused ${kept}, cover ${covered}`);
          lost = !kept || covered;
          return !lost;
        } finally {
          log = await focusLogStop(page);
          if (lost && !recorded) {
            recorded = true;
            await recordLostGrant(log);
          }
        }
      },
      { timeout: 15_000, intervals: [100, 250, 500], message: 'the terminal frame to take the focus, and keep it' },
    )
    .toBe(true);
  await page.keyboard.type(text);
  await expect(f.locator('.lem-test-rows')).toContainText(expectText, { timeout: 20_000 });
}

// ---- what reached the app -------------------------------------------------------

export interface Seen {
  at: number;
  method: string;
  path: string;
  query: string;
  origin: string;
  referer: string;
  cookie: string;
  host: string;
}

/** The test app's own record of requests (GET /_seen), read from an app
 * frame on that machine. */
export async function seen(f: Frame, since = 0): Promise<Seen[]> {
  const all = await f.evaluate(async () => (await (await fetch('/_seen', { cache: 'no-store' })).json()) as unknown[]);
  return (all as Seen[]).filter((s) => s.at >= since);
}

/** Admission lines the engine logged (one per SYN, by connection and resource). */
export function admissions(m: MachineName, since: number): { resource: string; action: string; outcome: string }[] {
  const out: { resource: string; action: string; outcome: string }[] = [];
  for (const line of log(`${m}-engine.log`).split('\n')) {
    const x = /^lem: (\d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d) admission: connection \S+ permit \S+ resource (\S*) action (\S*): (\S+)$/.exec(line);
    if (!x || !x[1]) continue;
    const at = Date.parse(x[1].replace(/\//g, '-').replace(' ', 'T') + 'Z');
    if (at + 1000 >= since) out.push({ resource: x[2] ?? '', action: x[3] ?? '', outcome: x[4] ?? '' });
  }
  return out;
}

// ---- storage probes (isolation) --------------------------------------------------

/** Plants canaries in every store an app's script can reach. */
export async function plant(f: Frame, tag: string): Promise<void> {
  await f.evaluate(async (t) => {
    localStorage.setItem(`canary-${t}`, '1');
    await (await caches.open(`canary-${t}`)).put('/canary', new Response('1'));
    await new Promise<void>((res, rej) => {
      const r = indexedDB.open(`canary-${t}`, 1);
      r.onupgradeneeded = () => r.result.createObjectStore('s');
      r.onsuccess = () => { r.result.close(); res(); };
      r.onerror = () => rej(r.error);
    });
    await fetch('/login');
  }, tag);
}

/** Precondition for a storage check: the probe sees what plant() put in each
 * store, so a probe that cannot see a store fails here instead of making the
 * later "it is gone" vacuous. */
export async function expectProbeSees(f: Frame, tag: string): Promise<void> {
  const s = await storageOf(f);
  expect(s.local, 'precondition: the probe sees localStorage').toContain(`canary-${tag}`);
  expect(s.caches, 'precondition: the probe sees CacheStorage').toContain(`canary-${tag}`);
  expect(s.idb, 'precondition: the probe sees IndexedDB').toContain(`canary-${tag}`);
}

/** What a page on an origin sees in its storage. */
export interface Storage {
  local: string[];
  idb: string[];
  caches: string[];
  workers: string[];
}

export async function storageOf(f: Frame): Promise<Storage> {
  return f.evaluate(async () => ({
    local: Object.keys(localStorage),
    idb: typeof indexedDB.databases === 'function' ? (await indexedDB.databases()).map((d) => d.name ?? '') : [],
    caches: await caches.keys(),
    workers: (await navigator.serviceWorker.getRegistrations()).map((r) => r.scope),
  }));
}

/** A same-origin document of r, outside the app's own frames, to read its
 * storage from, in the app's own storage partition.
 *
 * Cross-site (the default layout): every engine keys a framed origin's
 * storage by the top-level site, so a top-level page of the origin would read
 * another partition. The probe is framed under D on every engine
 * (probeFramed): D's own entry document, served by the control plane with
 * D's CSP, its scripts refused so that no dashboard code runs, frames the
 * origin's /__bb/clear (an app; it acts only on D's message) or /__bb/term
 * (a terminal; it acts only on D's init).
 *
 * Same-site (the samesite lane): on Chromium and Firefox the probe is a
 * top-level page of the origin: the refusal page a top-level load gets,
 * which runs no script (the app's origin and D are one site, so one
 * partition). WebKit keeps a top-level page and a framed one apart (its
 * IndexedDB and CacheStorage, measured), so there the probe is framed under
 * D, as the app is: a page on D's origin that runs no Lem code (Playwright
 * serves it) frames the origin's /__bb/clear. (Chromium refuses that frame:
 * the served page does not count as D for frame-ancestors.) A terminal's
 * origin is probed top-level. */
export async function probe(context: BrowserContext, page: Page, r: Res): Promise<Frame> {
  const origin = await originOf(page, r);
  if (CROSS_SITE) return probeFramed(context, origin, r.kind === 'app' ? '/__bb/clear' : '/__bb/term');
  return r.kind === 'app' ? probeOrigin(context, origin) : probeTopLevel(context, origin);
}

/** A page of D's origin whose own scripts never run: the control plane's
 * dashboard document with D's real headers, every script it loads refused. */
export async function inertDashboardPage(context: BrowserContext): Promise<Page> {
  const p = await context.newPage();
  await p.route(
    (u) => u.origin === D && /\.m?js$/.test(u.pathname),
    (route) => route.abort(),
  );
  await p.goto(`${D}/__e2e-probe-${Date.now()}`);
  return p;
}

/** Frames origin+path in an inert D page (inertDashboardPage) and returns the frame. */
export async function probeFramed(context: BrowserContext, origin: string, path: string): Promise<Frame> {
  const p = await inertDashboardPage(context);
  const src = `${origin}${path}`;
  await p.evaluate((u) => {
    const f = document.createElement('iframe');
    f.src = u;
    document.body.appendChild(f);
  }, src);
  await expect.poll(() => p.frames().some((f) => f.url() === src)).toBe(true);
  const f = p.frames().find((x) => x.url() === src);
  if (!f) throw new Error('no probe frame');
  await f.waitForLoadState('load');
  return f;
}

export async function probeOrigin(context: BrowserContext, origin: string): Promise<Frame> {
  if (CROSS_SITE) return probeFramed(context, origin, '/__bb/clear');
  if (context.browser()?.browserType().name() !== 'webkit') return probeTopLevel(context, origin);
  const p = await context.newPage();
  const host = `${D}/__e2e-probe-${Date.now()}`;
  await p.route(host, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>probe</title><body></body>' }));
  await p.goto(host);
  const src = `${origin}/__bb/clear`;
  await p.evaluate((u) => {
    const f = document.createElement('iframe');
    f.src = u;
    document.body.appendChild(f);
  }, src);
  await expect.poll(() => p.frames().some((f) => f.url() === src)).toBe(true);
  const f = p.frames().find((x) => x.url() === src);
  if (!f) throw new Error('no probe frame');
  await f.waitForLoadState('load');
  return f;
}

export async function probeTopLevel(context: BrowserContext, origin: string): Promise<Frame> {
  const p = await context.newPage();
  await p.goto(`${origin}/__probe-${Date.now()}`);
  await expect(p.locator('body')).toContainText('only works inside the Lem dashboard');
  return p.mainFrame();
}

/** Downloads /download?mb=&seed= from the app as its own script and checks
 * every byte against the generator; `stopAfterMb` stops reading there. */
export async function download(f: Frame, mb: number, seed: number, stopAfterMb = 0): Promise<{ bytes: number; firstBad: number }> {
  return f.evaluate(
    async ({ mb, seed, stopAt }) => {
      const ctl = new AbortController();
      const r = await fetch(`/download?mb=${mb}&seed=${seed}`, { cache: 'no-store', signal: ctl.signal });
      if (r.body === null) return { bytes: 0, firstBad: -2 };
      const reader = r.body.getReader();
      let x = seed >>> 0;
      let word = 0;
      let pos = 4;
      let bytes = 0;
      let firstBad = -1;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (let i = 0; i < value.length; i++) {
          if (pos === 4) {
            x ^= x << 13;
            x >>>= 0;
            x ^= x >>> 17;
            x ^= x << 5;
            x >>>= 0;
            word = x;
            pos = 0;
          }
          if (firstBad < 0 && value[i] !== ((word >>> (8 * pos)) & 0xff)) firstBad = bytes + i;
          pos++;
        }
        bytes += value.length;
        if (stopAt > 0 && bytes >= stopAt) {
          ctl.abort();
          break;
        }
      }
      return { bytes, firstBad };
    },
    { mb, seed, stopAt: stopAfterMb * 1024 * 1024 },
  );
}

/** Reads the app's SSE stream as its own script until tick n; fails when
 * no event arrives for stallMs. */
export async function sseUntil(f: Frame, n: number, stallMs = 30_000): Promise<string> {
  return f.evaluate(
    ({ n, stallMs }) =>
      new Promise<string>((resolve, reject) => {
        const es = new EventSource('/sse');
        let got = '';
        let timer = setTimeout(() => reject(new Error('SSE never started')), stallMs);
        es.onmessage = (e) => {
          got = String(e.data);
          clearTimeout(timer);
          if (got === `tick ${n}`) {
            es.close();
            resolve(got);
            return;
          }
          timer = setTimeout(() => {
            es.close();
            reject(new Error(`SSE stalled at ${got}`));
          }, stallMs);
        };
        es.onerror = () => {
          clearTimeout(timer);
          es.close();
          reject(new Error(`SSE ended after ${got}`));
        };
      }),
    { n, stallMs },
  );
}
