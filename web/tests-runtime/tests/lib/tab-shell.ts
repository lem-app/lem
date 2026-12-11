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

// Lem's tab shell under the fake CP's "own-tab" and "lem-shell" hooks: how a
// spec reaches a live bar, and what it watches there. The own-tab-shell-*
// specs (one feature each) and screens-tab-bar.spec.ts import them.

import { expect, type BrowserContext, type Page, type Request } from '@playwright/test';
import { D, RES, U1, coreOf, type Res } from './rt.ts';

export interface TabState {
  revokes: string[];
  exchanges: { host: string; proof: boolean; ok: boolean; why: string }[];
  requests: { host: string; route: string; method: string; auth: boolean; site: string | null; cookie: boolean }[];
  auths: { host: string; ok: boolean }[];
  pushes: { host: string; copy: string }[];
  secrets: string[];
  rows: { host: string; state: string; keys: number; current: string; sockets: number; copy: string; user: string }[];
  codes: { host: string; spent: boolean; i: string }[];
}

export interface ToFrame {
  origin: string;
  data: Record<string, unknown> & { t?: string };
}

export const tabOf = async (r: Res, user = U1) => `https://t${await coreOf(r, user)}.u.lem.test`;
export const hostOf = async (r: Res, user = U1) => (await tabOf(r, user)).slice('https://'.length);

export async function tabState(): Promise<TabState> {
  return (await (await fetch(`${D}/__rt/tab/state`)).json()) as TabState;
}

/** One of the fake CP's tab routes (/__rt/tab/<path>): reset, mint, end,
 * forget, copy, me-names, presence, … */
export async function tabRt(path: string, body: unknown = {}): Promise<Response> {
  const r = await fetch(`${D}/__rt/tab/${path}`, { method: 'POST', body: JSON.stringify(body) });
  expect(r.status).toBeLessThan(300);
  return r;
}

/** Everything the shell posts to a resource frame, as the frame receives
 * it (an init script in every a and r frame of the context). */
export async function watchFrames(context: BrowserContext): Promise<ToFrame[]> {
  const seen: ToFrame[] = [];
  await context.exposeBinding('__rtToFrame', (_src, m: ToFrame) => {
    seen.push(m);
  });
  await context.addInitScript(() => {
    if (!/^[ar][a-z2-7]{20}\./.test(location.hostname)) return;
    window.addEventListener(
      'message',
      (e) => {
        if (!/^https:\/\/t[a-z2-7]{20}\./.test(e.origin)) return;
        const report = (window as unknown as { __rtToFrame?: (v: unknown) => void }).__rtToFrame;
        report?.({ origin: e.origin, data: e.data as unknown });
      },
      true,
    );
  });
  return seen;
}

/** Every request of the context, kept. */
export function watchRequests(context: BrowserContext): Request[] {
  const all: Request[] = [];
  context.on('request', (r) => all.push(r));
  return all;
}

/** The dashboard's confirm page (no Workspace intent came): its armed Open. */
export async function confirm(p: Page): Promise<void> {
  const card = p.getByTestId('own-tab-confirm');
  await expect(card).toBeVisible({ timeout: 30_000 });
  // Playwright waits while Open is aria-disabled (unarmed), then presses it.
  // The arming may still refuse that press (a focus or blur the engine
  // delivers as Playwright activates the page restarts the wait;
  // lib/arming.ts): the page then stays, says "Not ready yet" for a moment,
  // and Open is pressed again once it says Open.
  const open = card.getByRole('button', { name: 'Open', exact: true });
  for (let i = 0; i < 3; i++) {
    await open.click({ timeout: 15_000 });
    try {
      await p.waitForURL((u) => !u.pathname.startsWith('/tab/'), { timeout: 5_000 });
      return;
    } catch {
      if (!(await card.isVisible())) return;
    }
  }
  throw new Error('the confirm page did not leave /tab/ after three armed presses');
}

/** A shell page at path on r's t host, as a bookmark or the Workspace's
 * start would load it, through the dashboard's confirm page. */
export async function shellAt(context: BrowserContext, r: Res, path = '/__lem/tab/start', user = U1, through = true): Promise<Page> {
  const p = await context.newPage();
  await p.goto(`${await tabOf(r, user)}${path}`);
  if (through) await confirm(p);
  return p;
}

/** The bar is up and the connection open. */
export async function live(p: Page): Promise<void> {
  await expect(p.getByTestId('tab-bar')).toBeVisible({ timeout: 30_000 });
  await expect(p.getByTestId('tab-status')).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
}

/** Sharing on, and u1's terminal share as the dashboard lists it to its
 * grantee (the fake does not serve the sharing routes): the confirm page
 * waits for its own look at it. */
export async function guestOf(context: BrowserContext, of: Res = RES.termA, role = 'terminal.typist', share = 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9S1'): Promise<void> {
  await context.route(`${D}/v1/me`, async (r) => {
    const res = await r.fetch();
    // An app's share shows only where apps are shared (GET /v1/me app_sharing).
    await r.fulfill({ response: res, json: { ...((await res.json()) as object), sharing: true, ...(of.id.startsWith('app_') ? { app_sharing: true } : {}) } });
  });
  await context.route(`${D}/v1/shares`, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{"shares":[]}' }));
  await context.route(`${D}/v1/shared`, (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        shares: [
          {
            id: share,
            machine_id: of.machine,
            machine_alias: 'alpha',
            resource: of.id,
            resource_label: of.label,
            role,
            state: 'active',
            lifetime: 86_400,
            created_at: Date.now() - 3_600_000,
            invite_expires_at: Date.now() + 86_400_000,
            not_after: Date.now() + 3_600_000,
            owner_id: U1,
            owner_name: 'Ada',
            owner_provider: 'Google',
          },
        ],
        invitations_total: 0,
      }),
    }),
  );
}

/** An armed button's refusal ("Not ready yet", lib/arming.ts) is over. */
export async function refusalOver(button: ReturnType<Page['locator']>): Promise<void> {
  await expect(button.locator('[data-said]')).toHaveAttribute('data-said', 'label', { timeout: 5000 });
}

/** The account's floor on a phone: its cap, less half a pixel for the
 * engines' rounding (ADR-0014 §7.1). */
export const ACCOUNT_FLOOR = 63.5;

/** The bar's row: its height, whether anything wraps below it or leaves
 * the screen, the page's sideways scroll; and each named part's box, and
 * whether its words are cut. The live bar's, or another (the
 * interstitial's). */
export async function measureBar(p: Page, ids: string[] = [], which = 'tab-bar') {
  return p.evaluate(([ids, which]) => {
    const bar = document.querySelector(`[data-testid="${which}"]`) as HTMLElement;
    const w = document.documentElement.clientWidth;
    const b = bar.getBoundingClientRect();
    const kids = [...bar.querySelectorAll(':scope > *, [data-testid="tab-bar-right"] > *')]
      .map((e) => e.getBoundingClientRect())
      .filter((r) => r.width > 0);
    const parts: Record<string, { left: number; right: number; width: number; cut: boolean }> = {};
    for (const id of ids) {
      const e = bar.querySelector(`[data-testid="${id}"]`);
      if (!(e instanceof HTMLElement)) continue;
      const r = e.getBoundingClientRect();
      parts[id] = { left: r.left, right: r.right, width: r.width, cut: e.scrollWidth > e.clientWidth + 0.5 };
    }
    return {
      w,
      bar: b.height,
      out: kids.filter((r) => r.left < 0 || r.right > w + 0.5).length,
      // A second row: anything below the bar's own box.
      below: kids.filter((r) => r.bottom > b.bottom + 0.5 || r.top < b.top - 0.5).length,
      sideways: document.documentElement.scrollWidth > w,
      parts,
    };
  }, [ids, which] as const);
}
