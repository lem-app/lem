// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { appendFileSync, closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { createHmac, randomBytes } from 'node:crypto';
import { expect, test, type BrowserContext, type Frame, type Locator, type Page, type Request, type WebSocketRoute } from '@playwright/test';

export const D = 'https://app.lem.test';
/** Another site than D by default; u.lem.test, the same site, in the samesite lane. */
export const SUFFIX = process.env.LEM_E2E_SUFFIX ?? 'lemhost.test';
export function onSuffix(url: string): boolean {
  try {
    return new URL(url).hostname.endsWith(`.${SUFFIX}`);
  } catch {
    return false;
  }
}
/** The last two labels: how browsers take the registrable domain under the unlisted .test TLD. */
export const siteOf = (host: string): string => host.split('.').slice(-2).join('.');
export const CROSS_SITE = siteOf(new URL(D).hostname) !== siteOf(SUFFIX);
/** Needs the switch on and the frames cross-site: the samesite lane has the switch on, yet own tabs off. */
export const OWN_TABS = process.env.LEM_E2E_OWN_TABS === '1';
export const LOGS = '/logs';
export const APP_PORT = 8080;
/** c is behind a NAT, out of the browsers' reach. */
export const MACHINES = { a: 'machine-a', b: 'machine-b', c: 'machine-c' } as const;
export const ENROLL_SESSION = '/logs/alice-enroll-session.json';
export type MachineName = keyof typeof MACHINES;

/** Only durations and sizes may depend on this, never which assertions run. */
export const FULL = process.env.E2E_FULL === '1';

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export const uniq = (p: string) => `${p}-${randomBytes(3).toString('hex')}`;

interface LabelModule {
  resourceOrigin(ids: { cpOrigin: string; userId: string; machineId: string; resourceId: string }, suffix: string, port: string): Promise<string>;
}
const label = (await import('/e2e/runtime/lem-label.js' as string)) as LabelModule;

export function log(name: string): string {
  try {
    return readFileSync(`${LOGS}/${name}`, 'utf8');
  } catch {
    return '';
  }
}

/** Must match the CP's derivation (internal/cp/turn Handle). */
export function relayHandleOf(userId: string, pool: 'own' | 'shared' = 'own'): string {
  const secret = process.env.LEM_E2E_TURN_SECRET ?? '';
  if (secret === '') throw new Error('LEM_E2E_TURN_SECRET is not set (e2e/compose.yaml)');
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

export async function relayHandle(page: Page): Promise<string> {
  return relayHandleOf((await me(page)).user.id);
}

export function relayHeld(handle: string): number {
  return relaySessions(handle).held.size;
}

/** From coturn's log: every session allocated so far (seen), and those not closed yet (held). */
export function relaySessions(handle: string): { seen: Set<string>; held: Set<string> } {
  const seen = new Set<string>();
  const held = new Set<string>();
  const mine = `:${handle}>`;
  for (const l of log('coturn.log').split('\n')) {
    // A coturn restart drops what it held without logging a close.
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

/** Held allocations made after `before`: a new connection's own, not one still closing. */
export function relayHeldSince(handle: string, before: Set<string>): number {
  return [...relaySessions(handle).held].filter((s) => !before.has(s)).length;
}

/** The page is left meanwhile: its list of the sessions of a machine behind NAT is relayed too. */
export async function relayIdle(page: Page, timeoutMs = 120_000): Promise<void> {
  const handle = await relayHandle(page);
  const at = page.url();
  await page.goto('about:blank');
  await expect
    .poll(() => relayHeld(handle), { timeout: timeoutMs, intervals: [500], message: 'the relay allocations of earlier specs to end' })
    .toBe(0);
  await page.goto(at);
}

/** scripts/e2e.sh acts only on its own fixed list of actions. */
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

/** Reopens UDP only once the page is gone and its allocations given back: a retransmitted
 * Allocate reaching coturn after its connection closed is held by nobody for 2 min, which the
 * next spec's relayIdle would wait out. */
export async function udpOpenAfter(page: Page, handle: string): Promise<void> {
  await page.goto('about:blank').catch(() => {});
  await expect
    .poll(() => relayHeld(handle), { timeout: 30_000, intervals: [500] })
    .toBe(0)
    .catch(() => {});
  await ask('udp-open c');
}

/** The link machine m's lem enroll shows on its terminal (e2e/config/machine-engine.sh, interactive). */
export function shownLink(m: MachineName): string | null {
  return /https:\/\/app\.lem\.test\/add#k=[A-Za-z0-9_-]{43}/.exec(log(`${m}-enroll.log`))?.[0] ?? null;
}

/** The name machine m gave itself, as its hello carries it. */
export function hostnameOf(m: MachineName): string {
  return log(`${m}-hostname`).replace('machine hostname:', '').trim();
}

/** Hands a line's token to machine m's lem enroll (machine-engine.sh, unattended), through a FIFO
 * that exists only while it waits; never through a log or an argument. */
export async function handLine(m: MachineName, token: string, timeoutMs = 120_000): Promise<void> {
  if (!/^lem1_[A-Za-z0-9_-]{43}$/.test(token)) throw new Error(`not a line's token: ${token.slice(0, 5)}...`);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let fd: number | null = null;
    try {
      // Non-blocking: with no reader on the other end the open fails (ENXIO) instead of hanging
      // the test process. No O_CREAT: the kernel refuses to create-open a FIFO another user owns
      // in a sticky directory (fs.protected_fifos).
      fd = openSync(`${LOGS}/${m}-enroll.line`, constants.O_WRONLY | constants.O_NONBLOCK);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENXIO') throw e;
    }
    if (fd !== null) {
      try {
        writeSync(fd, `${token}\n`);
      } finally {
        closeSync(fd);
      }
      return;
    }
    if (Date.now() > deadline) throw new Error(`machine ${m} is not waiting for a line`);
    await sleep(250);
  }
}

/** Every machine, by name: after a control-plane restart each engine redials on its own backoff,
 * and the next spec may pick any of them. */
export async function allOnline(
  page: Page,
  timeout = 120_000,
  want: string[] = Object.values(MACHINES),
): Promise<void> {
  await expect
    .poll(
      async () => {
        const online = (await machines(page).catch(() => [])).filter((m) => m.status === 'active' && m.online).map((m) => m.alias);
        return want.filter((a) => online.includes(a));
      },
      { timeout, message: 'every machine online again' },
    )
    .toEqual(want);
}

/** A network blip with the CP up; install before the page loads. drop() closes the
 * signaling sockets and holds new ones CONNECTING until release(). */
export async function holdSignaling(page: Page): Promise<{ drop(): void; release(): void }> {
  const live = new Set<{ page: WebSocketRoute; server: WebSocketRoute }>();
  let gate: Promise<void> | null = null;
  let open = () => {};
  await page.routeWebSocket(/\/v1\/signaling(\?user=[^&]*)?$/, async (ws) => {
    // A handler that has not returned keeps the socket CONNECTING: it neither opens nor fails.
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

export interface Signal {
  at: number;
  dir: 'in' | 'out';
  type: string;
  cid?: string;
  candidate?: string;
}

export interface Tap {
  seen: Signal[];
  drop(): void;
  release(): void;
  /** Keeps what comes in of this type from the page, until the function returned is called. */
  hold(type: string): () => void;
}

/** Install before the page loads. */
export async function tapSignaling(page: Page): Promise<Tap> {
  const seen: Signal[] = [];
  const note = (dir: Signal['dir'], m: string | Buffer): string | undefined => {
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
      return j.type;
    } catch {
      // not JSON: not a message of the wire contract
    }
  };
  const held = new Map<string, (() => void)[]>();
  const live = new Set<{ page: WebSocketRoute; server: WebSocketRoute }>();
  let gate: Promise<void> | null = null;
  let open = () => {};
  await page.routeWebSocket(/\/v1\/signaling(\?user=[^&]*)?$/, async (ws) => {
    // A handler that has not returned keeps the socket CONNECTING: it neither opens nor fails.
    if (gate !== null) await gate;
    const server = ws.connectToServer();
    live.add({ page: ws, server });
    ws.onMessage((m) => {
      note('out', m);
      server.send(m);
    });
    server.onMessage((m) => {
      const kept = held.get(note('in', m) ?? '');
      if (kept === undefined) ws.send(m);
      else kept.push(() => ws.send(m));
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
    hold(type) {
      const kept: (() => void)[] = [];
      held.set(type, kept);
      return () => {
        held.delete(type);
        for (const send of kept) send();
      };
    },
  };
}

interface PermitBody {
  machine_id: string;
  resource?: string;
  transport: string;
  replaces?: string;
}

const permitBody = (r: Request): PermitBody | null =>
  r.method() === 'POST' && r.url() === `${D}/v1/connections` ? (r.postDataJSON() as PermitBody) : null;

/** When the page asked for permits for terminals and apps. */
export function permitRequests(page: Page): number[] {
  const at: number[] = [];
  page.on('request', (r) => {
    if (permitBody(r)?.resource !== undefined) at.push(Date.now());
  });
  return at;
}

/** A permit asked for as script of the page would: the answer's status. */
export async function askPermit(page: Page, body: object): Promise<number> {
  const headers = { ...(await asPage(page)), 'Content-Type': 'application/json' };
  return page.evaluate(
    async ([h, b]) => (await fetch('/v1/connections', { method: 'POST', headers: h, body: JSON.stringify(b) })).status,
    [headers, body] as const,
  );
}

export interface ListAsk {
  machine: string;
  transport: string;
  replaces?: string | undefined;
  request: Request;
  at: number;
  status?: number;
  /** Refused: when it may be asked again, as the control plane said. */
  notBefore?: number;
  cid?: string;
  /** Once the answer is read here, or never will be. */
  read: Promise<void>;
}

/** The permits the page asked for to list the agent sessions of a machine. */
export function listRequests(page: Page): ListAsk[] {
  const asks: ListAsk[] = [];
  page.on('request', (r) => {
    const body = permitBody(r);
    if (body === null || body.resource !== undefined) return;
    const ask: ListAsk = { machine: body.machine_id, transport: body.transport, replaces: body.replaces, request: r, at: Date.now(), read: Promise.resolve() };
    const read = async () => {
      const res = await r.response();
      if (res === null) return;
      ask.status = res.status();
      if (ask.status === 429) ask.notBefore = Date.now() + Number(res.headers()['retry-after']) * 1000;
      if (res.ok()) ask.cid = ((await res.json()) as { cid: string }).cid;
    };
    // The answer goes with a page that is left.
    ask.read = read().catch(() => {});
    asks.push(ask);
  });
  return asks;
}

export const PROVIDERS = { idp: 'Sign in with Test IdP', github: 'Sign in with GitHub (fake)' } as const;
export type ProviderName = keyof typeof PROVIDERS;

/** alice owns the machines; bob is the one invited; dave is a stranger to every share;
 * erin claims bob's address unverified, so no invitation to it is hers.
 * owner-1 and on are there in the lock lane alone, each for one journey. */
export type Person = 'alice' | 'bob' | 'dave' | 'erin' | `owner-${number}`;

export const accountMenu = (page: Page): Locator => page.getByRole('button', { name: /^Account menu/ });

/** The Activity dialog, from the account menu; what the owner is told of shares waits there. */
export async function openActivity(page: Page): Promise<Locator> {
  const dialog = page.getByRole('dialog', { name: 'Activity' });
  if ((await dialog.count()) === 0) {
    await accountMenu(page).click();
    await page.getByRole('menu', { name: 'Account' }).getByRole('menuitem', { name: /^Activity/ }).click();
  }
  await expect(dialog).toBeVisible();
  return dialog;
}

export async function signOut(page: Page, opts: { noWaitAfter?: boolean } = {}): Promise<void> {
  await accountMenu(page).click();
  await page.getByRole('menu', { name: 'Account' }).getByRole('menuitem', { name: 'Sign out' }).click(opts);
}

export async function openSettings(page: Page, name: 'Account' | 'Security' | 'Lock'): Promise<void> {
  await accountMenu(page).click();
  await page.getByRole('menu', { name: 'Account' }).getByRole('menuitem', { name: 'Settings' }).click();
  await settingsList(page).getByRole('link', { name }).click();
}

export const settingsList = (page: Page): Locator => page.getByRole('navigation', { name: 'Settings' });

/** The question that follows every sign-in from the sign-in page. */
export const trustQuestion = (page: Page): Locator => page.getByRole('region', { name: 'Trust this browser?' });

export async function signIn(page: Page, who: Person | 'alice-gh' = 'alice', returnTo = '/', provider: ProviderName = who === 'alice-gh' ? 'github' : 'idp', answer: 'Trust' | 'Not now' = 'Trust'): Promise<void> {
  // The workspace lives on the CP and outlives the browser, so the first sign-in of each
  // attempt empties it from Home, where nothing of it connects; later ones keep it.
  const attempt = `${test.info().testId}:${test.info().retry}`;
  const first = emptied.get(who) !== attempt;
  const signedIn = () => expect(accountMenu(page)).toBeVisible({ timeout: 20_000 });
  await page.goto(D + (first ? '/' : returnTo));
  const link = page.getByRole('link', { name: PROVIDERS[provider] });
  await expect(link).toBeVisible();
  await link.click();
  await page.locator(`button[data-sub="${who}"]`).click();
  await trustQuestion(page).getByRole('button', { name: answer, exact: true }).click({ timeout: 20_000 });
  // Trust takes a sign-in of its own.
  if (answer === 'Trust') await page.locator(`button[data-sub="${who}"]`).click();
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

/** The Lem-User header every dashboard request carries. */
export async function asPage(page: Page): Promise<Record<string, string>> {
  return { 'Lem-User': (await me(page)).user.id };
}

interface DocPane {
  id: string;
  machine_id: string;
  kind: string;
  ref: string;
}

/** Version 1 until a dashboard reads it, which moves it to version 2. */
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

export function docRefs(state: Awaited<ReturnType<typeof workspaceDoc>>['state']): string[] {
  return (state.v === 1 ? state.tabs : state.panes).map((p) => p.ref);
}

/** True if there was anything to empty. */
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

/** Starts what the engine takes for a coding agent with one session, in terminal t; the page has it open. */
export async function startAgent(page: Page, t: Res, title: string): Promise<void> {
  await typeIn(page, await resourceFrame(page, t), `agent.sh ${title}\r`, `linked: ${title}`);
}

/** Restarts machine b's engine, m, and waits until it is online as what its log calls `line`. */
export async function restartEngineB(page: Page, m: string, line = "lem (this checkout's engine)"): Promise<void> {
  const at = log('b-engine.log').length;
  await ask('restart b-engine');
  await expect.poll(() => log('b-engine.log').slice(at), { timeout: 60_000, message: `machine b on ${line}` }).toContain(line);
  await expect
    .poll(async () => (await machines(page)).some((x) => x.machine_id === m && x.online), { timeout: 120_000, message: 'machine b online again' })
    .toBe(true);
}

/** Puts machine b on another engine for the duration of `body`, then back on this checkout's. */
export async function onEngineB(page: Page, m: string, name: string, line: string, body: () => Promise<void>): Promise<void> {
  const flag = `${LOGS}/b-engine-${name}`;
  writeFileSync(flag, '');
  try {
    await restartEngineB(page, m, line);
    await body();
  } finally {
    rmSync(flag, { force: true });
    await ask('restart b-engine');
  }
}

/** Goes to the sign-in link directly so it works when already signed in; waits for wherever it ends. */
export async function signInAttempt(page: Page, who: string, provider: ProviderName): Promise<void> {
  await page.goto(`${D}/auth/login?issuer=${provider}&return_to=%2F`);
  await page.locator(`button[data-sub="${who}"]`).click();
  await page.waitForURL((u) => u.pathname.startsWith(`/auth/callback/${provider}`) || u.pathname === '/');
}

const githubRow = (page: Page): Locator =>
  page.getByRole('list', { name: 'Sign-in providers' }).getByRole('listitem').filter({ hasText: 'GitHub' });

// A press that may first need a fresh sign-in: the control plane sends the browser to Alice's
// provider and back to Settings, where the press is made again.
async function pressFresh(page: Page, press: () => Promise<void>, then: Locator): Promise<void> {
  await press();
  const stepUp = page.locator('button[data-sub="alice"]');
  await expect(stepUp.or(then)).toBeVisible();
  if (await then.isVisible()) return;
  await stepUp.click();
  await expect(githubRow(page)).toBeVisible();
  await press();
  await expect(then).toBeVisible();
}

/** Alice's page, signed in at the IdP: alice-gh becomes a way into her account, from Settings. */
export async function connectGitHub(page: Page): Promise<void> {
  await openSettings(page, 'Account');
  const row = githubRow(page);
  await expect(row.getByRole('link', { name: 'Connect' }).or(row.getByText('Connected'))).toBeVisible();
  if (await row.getByText('Connected').isVisible()) return;
  await pressFresh(page, () => row.getByRole('link', { name: 'Connect' }).click(), page.locator('button[data-sub="alice-gh"]'));
  await page.locator('button[data-sub="alice-gh"]').click();
  await expect(githubRow(page)).toContainText('Connected');
}

/** Alice's page, signed in at the IdP: alice-gh is no longer a way into her account. */
export async function disconnectGitHub(page: Page): Promise<void> {
  await openSettings(page, 'Account');
  const row = githubRow(page);
  await expect(row.getByRole('link', { name: 'Connect' }).or(row.getByText('Connected'))).toBeVisible();
  if (await row.getByRole('link', { name: 'Connect' }).isVisible()) return;
  const press = async () => {
    await githubRow(page).getByRole('button', { name: 'Disconnect' }).click();
    await page.getByRole('alertdialog', { name: /^Disconnect GitHub/ }).getByRole('button', { name: /^Disconnect GitHub/ }).click();
  };
  await pressFresh(page, press, row.getByRole('link', { name: 'Connect' }));
}

/** HttpOnly: only the context sees it, never a page. */
export async function sessionCookie(context: BrowserContext): Promise<string> {
  return (await context.cookies(D)).find((c) => c.name === '__Host-lem_session')?.value ?? '';
}

export interface Me {
  user: { id: string; email?: string };
  tenant: { id: string };
  session_id?: string;
  step_up_fresh: boolean;
  agent_view?: boolean;
  short_session?: { ends_at: number };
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
  engine_version?: string;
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

/** The ways text holds name: as it is, escaped as JSON may, or in base64 wherever in the bytes it starts. */
export function spelled(text: string, name: string): string[] {
  const escaped = name.replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  const forms = new Set([name, escaped]);
  for (let before = 0; before < 3; before++) {
    const bytes = Buffer.concat([Buffer.alloc(before), Buffer.from(name)]);
    // Only the characters that these bytes alone decide.
    const b64 = bytes.toString('base64url').slice(Math.ceil((before * 4) / 3), Math.floor((bytes.length * 4) / 3));
    forms.add(b64).add(b64.replaceAll('-', '+').replaceAll('_', '/'));
  }
  return [...forms].filter((f) => text.includes(f));
}

export interface Res {
  machine: string;
  id: string;
  label: string;
  kind: 'terminal' | 'app';
}

export function workspace(page: Page) {
  return page.getByRole('region', { name: 'Workspace' });
}

/** Carries data-status and data-path; there only while r's pane is shown. */
export function tab(page: Page, r: Res) {
  return page.getByTestId(`tab-${r.id}`);
}

export function paneHead(page: Page, r: Res) {
  return workspace(page).getByTestId('pane-head').filter({ has: tab(page, r) });
}

/** Opening an already open pane shows it and connects nothing more. */
export async function showPane(page: Page, r: Res): Promise<void> {
  await go(page, '/workspace');
  if ((await tab(page, r).count()) === 0) await openFromMachine(page, r);
  await expect(tab(page, r)).toHaveCount(1);
}

export function openButton(page: Page, r: Res) {
  return page
    .getByRole('list', { name: r.kind === 'terminal' ? 'Terminals' : 'Apps' })
    .getByRole('button', { name: `${r.kind === 'terminal' ? 'Resume' : 'Open'} ${r.label}`, exact: true });
}

/** r as a browser shows it that the machine gives no names, such as a locked one. */
export const unnamed = (r: Res): Res => ({
  ...r,
  label: `${r.kind === 'terminal' ? 'Terminal' : 'App'} · ${r.id.slice(-4).toLowerCase()}`,
});

/** Makes r's pane the one the user is in: only that one has controls. */
export async function choosePane(page: Page, r: Res): Promise<void> {
  await expect(workspace(page).getByTestId('panes')).not.toHaveAttribute('data-settling', 'true');
  const head = paneHead(page, r);
  if ((await head.getAttribute('data-on')) !== 'true') {
    // The bar takes no press within a menu's settle.
    await expect(page.locator('[data-menu-off]')).toHaveCount(0);
    await head.getByTestId('pane-name').click();
  }
  await expect(head).toHaveAttribute('data-on', 'true');
}

/** The menu under the pane's name. It is pressed once, after the settle of the layout and of the
 * menu before it: a press within either is ignored. */
export async function openPaneMenu(page: Page, r: Res): Promise<void> {
  await choosePane(page, r);
  await expect(page.locator('[data-menu-off]')).toHaveCount(0);
  await paneHead(page, r).getByTestId('pane-name').click();
  await expect(page.getByRole('menu')).toBeVisible();
}

/** An item may appear late in the open menu, so it is waited for, not reopened. */
export async function paneMenuItem(page: Page, r: Res, name: string): Promise<Locator> {
  await openPaneMenu(page, r);
  const item = page.getByRole('menuitem', { name, exact: true });
  await expect(item).toBeVisible({ timeout: 15_000 });
  return item;
}

export async function closeTab(page: Page, r: Res): Promise<void> {
  await choosePane(page, r);
  await expect(page.locator('[data-menu-off]')).toHaveCount(0);
  await paneHead(page, r).getByRole('button', { name: 'Close pane' }).click();
  await expect(tab(page, r)).toHaveCount(0);
}

/** A press on the sidebar's edge, where nothing is focusable, takes the keys off every frame. */
export async function pressChrome(page: Page): Promise<void> {
  await page.locator('aside:visible').click({ position: { x: 4, y: 4 } });
  await expect.poll(() => page.evaluate(() => document.activeElement?.tagName), { message: 'a frame kept the keys' }).not.toBe('IFRAME');
}

/** The created resource stays open: the TURN mint limit per user does not cover a second
 * connection per creation across a lane. wait: false returns while it still connects, for
 * a test that changes transport at once (a relay fallback would cost another mint). */
export interface Making {
  wait?: boolean;
}

/** The id of what the pane with this name shows. The control plane's list has no names to find it by. */
async function paneNamed(page: Page, kind: Res['kind'], name: string): Promise<string> {
  const heads = workspace(page).getByTestId('pane-head');
  const named = heads.filter({ has: page.getByRole('button', { name: new RegExp(`^${name} on `) }) });
  const mark = named.locator('[data-status][data-testid^="tab-"]');
  try {
    await expect(mark).toHaveCount(1, { timeout: 20_000 });
  } catch {
    const seen = await heads.getByTestId('pane-name').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')));
    throw new Error(`the new ${kind} has no pane: looked for one pane head named "${name} on …", found ${await mark.count()} among ${JSON.stringify(seen)}`);
  }
  return ((await mark.getAttribute('data-testid')) ?? '').slice('tab-'.length);
}

async function created(page: Page, machine: string, dialog: Locator, kind: Res['kind'], name: string, { wait = true }: Making): Promise<Res> {
  try {
    await expect(page).toHaveURL(new RegExp(`^${D}/workspaces?(?:/|$)`), { timeout: 45_000 });
  } catch (e) {
    const said = await dialog.innerText().catch(() => '');
    throw new Error(`${(e as Error).message}\nthe dialog says: ${said}`);
  }
  const r: Res = { machine, id: await paneNamed(page, kind, name), label: name, kind };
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

const newTerminal = (page: Page) => page.getByRole('main').getByRole('button', { name: 'New terminal', exact: true });

/** Until a machine's page has read its lists. */
export async function listsRead(page: Page): Promise<void> {
  await expect(newTerminal(page)).toBeVisible();
  await expect(page.getByRole('status', { name: 'Loading apps' })).toHaveCount(0);
}

/** "New terminal" on a machine's page. It stands below Apps, whose list moves it when it comes: a
 * press aimed before that lands beside it. */
export async function pressNewTerminal(page: Page): Promise<Locator> {
  await listsRead(page);
  await newTerminal(page).click();
  return page.getByRole('dialog', { name: 'New terminal' });
}

export async function createTerminal(page: Page, machine: string, name = uniq('t'), making: Making = {}): Promise<Res> {
  await go(page, `/machines/${machine}`);
  const dialog = await pressNewTerminal(page);
  await expect(dialog.getByLabel('Run on')).toHaveValue(machine);
  await dialog.getByLabel('Name', { exact: true }).fill(name);
  await dialog.getByRole('button', { name: 'Create terminal' }).click();
  return created(page, machine, dialog, 'terminal', name, making);
}

export async function connectApp(page: Page, machine: string, name = uniq('app'), port = APP_PORT, making: Making = {}): Promise<Res> {
  await go(page, `/machines/${machine}`);
  await page.getByRole('main').getByRole('button', { name: 'Connect app', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Connect an app' });
  await expect(dialog.getByLabel('Run on')).toHaveValue(machine);
  // The machine's list of what it serves grows the dialog when it comes, and moves its button: a
  // click aimed before that lands beside it.
  await expect(dialog.getByText('Looking…')).toHaveCount(0, { timeout: 30_000 });
  await dialog.getByLabel('Name', { exact: true }).fill(name);
  await dialog.getByLabel('Loopback port').fill(String(port));
  await dialog.getByRole('button', { name: 'Connect and open' }).click();
  return created(page, machine, dialog, 'app', name, making);
}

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

export async function openFromMachine(page: Page, r: Res): Promise<void> {
  await go(page, `/machines/${r.machine}`);
  await openButton(page, r).click();
}

export async function open(page: Page, r: Res, { expectOpen = true } = {}): Promise<void> {
  await openFromMachine(page, r);
  await expect(page).toHaveURL(new RegExp(`^${D}/workspaces?(?:/|$)`));
  if (!expectOpen) return;
  try {
    await expect(tab(page, r)).toHaveAttribute('data-status', 'open', { timeout: 45_000 });
  } catch (e) {
    const bar = await workspace(page).innerText().catch(() => '');
    throw new Error(`${(e as Error).message}\nworkspace says: ${bar}`);
  }
}

export async function openConnection(page: Page, r: Res): Promise<Locator> {
  // Through the menu, which has it in every state: the header's button goes as the pane connects,
  // so it can be there when looked for and gone when pressed.
  await (await paneMenuItem(page, r, 'Details')).click();
  // A guest's Details are the connection's.
  const more = page.getByRole('dialog').getByRole('button', { name: 'Connection', exact: true });
  await expect(more.or(page.getByRole('dialog', { name: 'Connection' })).first()).toBeVisible();
  if (await more.isVisible()) await more.click();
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

export async function reconnectsLeft(page: Page, r: Res): Promise<number> {
  const dialog = await openConnection(page, r);
  const text = await dialog.getByRole('button', { name: /^Reconnect \(\d+\)$/ }).innerText();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  const n = /\((\d+)\)/.exec(text)?.[1];
  if (n === undefined) throw new Error(`no count in ${text}`);
  return Number(n);
}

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

export async function resourceFrame(page: Page, r: Res): Promise<Frame> {
  const origin = await originOf(page, r);
  const entry = r.kind === 'terminal' ? '/__bb/term' : '/__bb/start';
  await expect.poll(() => page.frames().some((f) => f.url() === origin + entry), { timeout: 20_000 }).toBe(true);
  const f = page.frames().find((x) => x.url() === origin + entry);
  if (!f) throw new Error('no frame');
  return f;
}

/** Where the app's own script runs. */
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

/** A press on the focus guard's cover over the frame; it does nothing else, so a click meant
 * for the frame must come after. */
export async function activateFrame(page: Page, f: Frame): Promise<void> {
  const slot = await (await f.frameElement()).evaluate((e) => (e as Element).closest('[data-tab]')?.getAttribute('data-testid') ?? '');
  const cover = page.getByTestId(slot.replace(/^slot-/, 'cover-'));
  if ((await cover.count()) > 0) {
    // The cover can go between the count and the press (a new tab gets the keys once its frame
    // is up), and then the press never ends: its error counts only if the cover is still there.
    await cover.click({ timeout: 5000 }).catch(async (e: unknown) => {
      if ((await cover.count()) > 0) throw e;
    });
  }
  await expect(cover).toHaveCount(0);
  // A tab of its own has no slot, and no cover.
  if (slot !== '') await reached(page, page.getByTestId(slot));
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

/** A press on a terminal its user may only view, and `text` typed. That it reached the terminal's frame
 * is part of it: the keys of a press that landed elsewhere would prove nothing of the frame. */
export async function typeAsViewer(page: Page, f: Frame, text: string): Promise<void> {
  await activateFrame(page, f);
  const heard = await f.evaluateHandle(() => {
    const keys: string[] = [];
    addEventListener('keydown', (e) => keys.push(e.key === 'Enter' ? '\r' : e.key), { capture: true });
    return keys;
  });
  await f.locator('.xterm').click();
  await page.keyboard.type(text);
  await expect.poll(() => heard.evaluate((keys) => keys.join('')), { message: "the viewer's keys in the terminal's frame" }).toBe(text);
}

const FOCUS_LOG_MAX = 400;

/** Logs where the keys are in D. It must only listen and sample, never focus or cancel, and
 * names elements by tag, id and test id, never by their text. */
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

async function focusLogMark(page: Page, what: string): Promise<void> {
  await page.evaluate((s) => (window as unknown as { __lemFocusMark?: (s: string) => void }).__lemFocusMark?.(`TEST ${s}`), what).catch(() => {});
}

/** null if the page navigated. */
async function focusLogStop(page: Page): Promise<string[] | null> {
  return page
    .evaluate(() => {
      const w = window as unknown as { __lemFocusLog?: { stop: () => string[] }; __lemFocusMark?: unknown };
      delete w.__lemFocusMark;
      return w.__lemFocusLog?.stop() ?? null;
    })
    .catch(() => null);
}

/** The workflows put this in the job summary. */
const LOST_GRANT = new URL('../results/lost-grant.txt', import.meta.url);

/** Not a failure: typeIn clicks again and still requires the text typed. */
async function recordLostGrant(log: string[] | null): Promise<void> {
  const info = test.info();
  const where = `${info.titlePath.join(' › ')}${info.retry > 0 ? ` (retry ${info.retry})` : ''}`;
  info.annotations.push({ type: 'lost-grant', description: 'the dashboard took the keys back after a click into the terminal (see the attached focus log)' });
  const body = (log ?? ['(no log: the page navigated)']).join('\n');
  await info.attach('lost-grant-focus-log', { body, contentType: 'text/plain' });
  try {
    mkdirSync(new URL('lost-grant/', LOST_GRANT), { recursive: true });
    appendFileSync(LOST_GRANT, `lost grant after a click: ${where}\n`);
    // Logs are uploaded only when a job fails, and this one does not fail it.
    const file = `${info.testId}-${info.retry}-${randomBytes(3).toString('hex')}.txt`;
    writeFileSync(new URL(`lost-grant/${file}`, LOST_GRANT), `${where}\n${body}\n`);
  } catch (e) {
    process.stdout.write(`typeIn: cannot write ${LOST_GRANT.pathname}: ${String(e)}\n`);
  }
}

export async function typeIn(page: Page, f: Frame, text: string, expectText: string | RegExp): Promise<void> {
  // Right after a resize Chromium can deliver the click to the IFRAME element in D, and a
  // script cannot focus the frame, so the click repeats. On CI the dashboard has taken the
  // keys back just after a click, so they are re-read past the focus guard's 250 ms windows.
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

export async function seen(f: Frame, since = 0): Promise<Seen[]> {
  const all = await f.evaluate(async () => (await (await fetch('/_seen', { cache: 'no-store' })).json()) as unknown[]);
  return (all as Seen[]).filter((s) => s.at >= since);
}

export function admissions(m: MachineName, since: number): { cid: string; resource: string; action: string; outcome: string }[] {
  const out: { cid: string; resource: string; action: string; outcome: string }[] = [];
  for (const line of log(`${m}-engine.log`).split('\n')) {
    const x = /^lem: (\d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d) admission: connection (\S+) permit \S+ resource (\S*) action (\S*): (\S+)$/.exec(line);
    if (!x || !x[1]) continue;
    const at = Date.parse(x[1].replace(/\//g, '-').replace(' ', 'T') + 'Z');
    if (at + 1000 >= since) out.push({ cid: x[2] ?? '', resource: x[3] ?? '', action: x[4] ?? '', outcome: x[5] ?? '' });
  }
  return out;
}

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

/** A probe blind to a store fails here instead of making a later "it is gone" vacuous. */
export async function expectProbeSees(f: Frame, tag: string): Promise<void> {
  const s = await storageOf(f);
  expect(s.local, 'precondition: the probe sees localStorage').toContain(`canary-${tag}`);
  expect(s.caches, 'precondition: the probe sees CacheStorage').toContain(`canary-${tag}`);
  expect(s.idb, 'precondition: the probe sees IndexedDB').toContain(`canary-${tag}`);
}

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

/** Must read r's own storage partition. Cross-site, storage is keyed by the top-level site,
 * so the probe is framed under an inert D. Same-site, a top-level page shares the partition,
 * except on WebKit, which keeps top-level and framed storage apart. */
export async function probe(context: BrowserContext, page: Page, r: Res): Promise<Frame> {
  const origin = await originOf(page, r);
  if (CROSS_SITE) return probeFramed(context, origin, r.kind === 'app' ? '/__bb/clear' : '/__bb/term');
  return r.kind === 'app' ? probeOrigin(context, origin) : probeTopLevel(context, origin);
}

/** D's real document and headers, with every script refused. */
export async function inertDashboardPage(context: BrowserContext): Promise<Page> {
  const p = await context.newPage();
  await p.route(
    (u) => u.origin === D && /\.m?js$/.test(u.pathname),
    (route) => route.abort(),
  );
  await p.goto(`${D}/__e2e-probe-${Date.now()}`);
  return p;
}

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

/** A frame page's path: an app's own path at top level hands on to the app's tab. */
export async function probeTopLevel(context: BrowserContext, origin: string): Promise<Frame> {
  const p = await context.newPage();
  await p.goto(`${origin}/__bb/start`);
  await expect(p.locator('body')).toContainText('only works inside the Lem dashboard');
  return p.mainFrame();
}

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
