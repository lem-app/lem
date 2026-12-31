// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What open-ask.spec.ts and its pictures (screens-open-ask.spec.ts) share: a program on the
// machine that asks to open a web page, as its engine passes it on.

import type { Page } from '@playwright/test';
import { expect } from './fixtures.ts';
import { HOST_API, hostLog, type Res } from './rt.ts';

// The fake host's log goes on from one test to the next.
let from = 0;

/** Whether the machine's engine has the stream, for terminals opened from now on. */
export async function offerOpens(on = true): Promise<void> {
  from = Date.now();
  expect((await fetch(`${HOST_API}/opens?on=${on ? 1 : 0}`, { method: 'POST' })).status).toBe(204);
}

/** Sends raw bytes on r's streams; the number of streams there were. */
export async function sayOpen(r: Res, raw: string): Promise<number> {
  return (await (await fetch(`${HOST_API}/opens?terminal=${r.id}`, { method: 'POST', body: raw })).json()) as number;
}

let asks = 0;
/** One program's ask, on the one stream r has; its id. */
export async function askOpen(r: Res, url: string): Promise<string> {
  const id = (++asks).toString(16).padStart(32, '0');
  const line = `${JSON.stringify({ id, url })}\n`;
  let sent = false;
  await expect.poll(async () => (sent ||= (await sayOpen(r, line)) === 1), { message: 'the page opened no stream' }).toBe(true);
  return id;
}

/** Everything the page said on the stream since it was offered, in order. */
export async function said(): Promise<{ id: string; state?: string; return?: string }[]> {
  const lines = (await hostLog('open')).filter((l) => l.at >= from).map((l) => String(l.said)).join('').split('\n');
  return lines.filter((l) => l !== '').map((l) => JSON.parse(l) as { id: string; state?: string; return?: string });
}

/** What it said of one ask. */
export const answers = async (id: string) => (await said()).filter((a) => a.id === id).map((a) => a.state ?? `return ${a.return}`);

export const question = (page: Page) => page.getByTestId('open-ask');
export const returning = (page: Page) => page.getByTestId('open-return');
export const openButton = (page: Page) => page.locator('[data-arm="open-page"]');

/** Has window.open in the dashboard say what it was asked for, and open nothing. */
export async function noTabs(page: Page): Promise<() => Promise<string[][]>> {
  await page.evaluate(() => {
    const w = window as unknown as { __opened: string[][] };
    w.__opened = [];
    window.open = (...a: unknown[]) => {
      w.__opened.push(a.map(String));
      return null;
    };
  });
  return () => page.evaluate(() => (window as unknown as { __opened: string[][] }).__opened);
}

/** Nothing of the question is cut at the side or runs off the screen. */
export async function questionWhole(page: Page, asked = question(page)): Promise<void> {
  const m = await asked.evaluate((q) =>
    [...q.querySelectorAll('p, code, label, input, button')].map((el) => {
      const r = el.getBoundingClientRect();
      return { el: el.textContent?.slice(0, 40), cut: el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1 && !/^(BUTTON|INPUT)$/.test(el.tagName), off: r.left < 0 || r.right > document.documentElement.clientWidth || r.bottom > innerHeight };
    }),
  );
  expect(m.filter((x) => x.cut || x.off)).toEqual([]);
}
