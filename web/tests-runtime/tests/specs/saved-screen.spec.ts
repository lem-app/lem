// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A page loaded again shows each terminal's last screen until the live one is there. What ends one that is
// kept is in web/dashboard/src/runtime/saved-screens.test.ts, event by event; here, that it is never shown
// after them in a browser.

import type { BrowserContext, Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import {
  D, HOST_API, RES, U1, activateFrame, contentFrame, cpSaw, go, hostLog, hostPrint, needle, open, resourceFrame, signIn, signOut, tab,
} from '../lib/rt.ts';
import { ROWS_ON } from '../lib/screen.ts';
import { openAsViewer } from '../lib/viewer.ts';

const T = RES.termA;
const HOUR = 3_600_000;

test.use({ termRenderer: 'dom' });
test.skip(ROWS_ON, 'the rows leave no screen in xterm.js to keep');

const rows = (f: Frame) => f.locator('.lem-test-rows');
const terminal = (f: Frame) => f.locator('#terminal');

interface Row {
  key: string[];
  at: number;
  sealed: string;
  exports: boolean;
}

/** What rests in the dashboard's store. */
const onDisk = (page: Page): Promise<Row[]> =>
  page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const r = indexedDB.open('lem-names');
        r.onerror = () => reject(r.error);
        r.onupgradeneeded = () => r.transaction?.abort();
        r.onsuccess = () => {
          const s = r.result.transaction('screens').objectStore('screens');
          const keys = s.getAllKeys();
          const all = s.getAll();
          all.onsuccess = () => {
            r.result.close();
            resolve(all.result.map((v, i) => ({ key: keys.result[i] as string[], at: v.at, sealed: v.sealed, exports: v.half.extractable })));
          };
        };
      }).catch(() => []) as Promise<Row[]>,
  );

/** A terminal that shows words, and rests on the disk so. */
async function kept(page: Page): Promise<string> {
  const words = needle();
  await signIn(page);
  await open(page, T);
  const f = await resourceFrame(page, T);
  await expect(rows(f)).toContainText('$');
  await hostPrint(T, `\r\n${words}\r\n`);
  await expect(rows(f)).toContainText(words);
  const t0 = Date.now();
  await expect.poll(async () => (await onDisk(page)).some((r) => r.at >= t0 - 100), { timeout: 20_000 }).toBe(true);
  return words;
}

/** From now on the machine cannot be reached: what a pane shows then is not from it. */
const cutOff = (c: BrowserContext) => c.route(`${D}/v1/connections`, () => {});

async function loadedAgain(page: Page): Promise<Frame> {
  await page.reload();
  return resourceFrame(page, T);
}

/** The terminal is asked for, and shows nothing kept: what would be drawn is, well before a second is over. */
async function showsNothing(page: Page, words: string): Promise<void> {
  const f = await resourceFrame(page, T);
  await expect.poll(() => f.evaluate(() => document.readyState)).toBe('complete');
  // wait-ok: that nothing is drawn has no event to wait for.
  await page.waitForTimeout(1500);
  await expect(rows(f)).not.toContainText(words);
  await expect(terminal(f)).not.toHaveClass(/lem-kept/);
}

test('a page loaded again shows the last screen before the machine is reached, and it takes nothing', { tag: '@security' }, async ({ page, context }) => {
  const words = await kept(page);
  await cutOff(context);
  const t0 = Date.now();
  const f = await loadedAgain(page);
  await expect(rows(f)).toContainText(words);
  await expect(terminal(f)).toHaveClass(/lem-kept/);
  await activateFrame(page, f);
  await f.locator('.xterm').click();
  await page.keyboard.type('rm -r x\r');
  await f.locator('.xterm').evaluate((el) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', 'pasted');
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  });
  await expect(terminal(f)).toHaveClass(/lem-kept/);
  expect((await hostLog('stdin')).filter((l) => l.at >= t0)).toEqual([]);
});

test('the live screen takes its place with nothing blank between, and nothing typed before it is sent then', { tag: '@security' }, async ({ page, context }) => {
  const words = await kept(page);
  let go = () => {};
  const held = new Promise<void>((r) => (go = r));
  await context.route(`${D}/v1/connections`, async (r) => {
    await held;
    await r.continue();
  });
  const t0 = Date.now();
  const f = await loadedAgain(page);
  await expect(rows(f)).toContainText(words);
  await f.evaluate(() => {
    const w = window as unknown as { __blank: number };
    w.__blank = 0;
    // A size observer is called after a frame's callbacks, whichever of them drew, and before its paint.
    const probe = document.createElement('div');
    probe.style.position = 'fixed';
    document.body.append(probe);
    new ResizeObserver(() => {
      if (document.querySelector('.xterm-rows')?.textContent?.trim() === '') w.__blank++;
    }).observe(probe);
    let n = 0;
    const next = () => {
      probe.style.width = `${++n % 2}px`;
      requestAnimationFrame(next);
    };
    next();
  });
  await activateFrame(page, f);
  await f.locator('.xterm').click();
  await page.keyboard.type('rm -r x\r');
  go();
  await expect(terminal(f)).not.toHaveClass(/lem-kept/, { timeout: 30_000 });
  await hostPrint(T, 'live again');
  await expect(rows(f)).toContainText('live again');
  await page.keyboard.type('k');
  await expect.poll(async () => (await hostLog('stdin')).filter((l) => l.at >= t0).map((l) => l.data)).toEqual(['k']);
  expect(await f.evaluate(() => (window as unknown as { __blank: number }).__blank)).toBe(0);
});

test('it rests sealed, in the dashboard’s own origin: no frame can read it, and none of it goes to the control plane', { tag: '@security' }, async ({ page }) => {
  const since = Date.now();
  const words = await kept(page);
  const [row] = await onDisk(page);
  expect(row?.exports).toBe(false);
  expect(Buffer.from(row?.sealed ?? '', 'base64url').includes(words)).toBe(false);
  await open(page, RES.a1);
  const app = await contentFrame(page, RES.a1);
  for (const f of [app, await resourceFrame(page, RES.a1), await resourceFrame(page, T)]) {
    const reach = await f.evaluate(async () => {
      const names = (await indexedDB.databases()).map((d) => d.name);
      try {
        return [...names, String((window.top as Window & { indexedDB: IDBFactory }).indexedDB)];
      } catch (e) {
        return [...names, (e as Error).name];
      }
    });
    expect(reach).not.toContain('lem-names');
    expect(reach.at(-1)).toBe('SecurityError');
  }
  expect(await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, location.href]))).not.toContain(words);
  expect(await cpSaw(since, [words, row?.sealed ?? ''])).toEqual([]);
});

test('signed out: gone from the disk', { tag: '@security' }, async ({ page, context }) => {
  const words = await kept(page);
  await signOut(page);
  await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible();
  expect(await onDisk(page)).toEqual([]);
  await cutOff(context);
  await signIn(page, 'u1', '/workspaces');
  await showsNothing(page, words);
});

test('signed out where nothing can be deleted: the next sign-in does not show it', { tag: '@security' }, async ({ page, context }) => {
  const words = await kept(page);
  await page.evaluate(() => {
    IDBObjectStore.prototype.delete = () => {
      throw new Error('planted');
    };
    IDBFactory.prototype.deleteDatabase = () => {
      throw new Error('planted');
    };
  });
  await signOut(page);
  await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible();
  expect(await onDisk(page), 'the record was not left there').toHaveLength(1);
  await cutOff(context);
  await signIn(page, 'u1', '/workspaces');
  await showsNothing(page, words);
  expect(await onDisk(page)).toEqual([]);
});

test('the sign-in ended elsewhere: not shown to the page that comes back, nor after the next sign-in', { tag: '@security' }, async ({ page, context }) => {
  const words = await kept(page);
  await cutOff(context);
  await context.clearCookies();
  await page.reload();
  await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible();
  expect(page.frames()).toHaveLength(1);
  await signIn(page, 'u1', '/workspaces');
  await showsNothing(page, words);
  expect(await onDisk(page)).toEqual([]);
});

test('the browser’s files copied before the sign-out and put back into the next sign-in: they open for nobody', { tag: '@security' }, async ({ page, context }) => {
  const words = await kept(page);
  const inStore = (put: 'copy' | 'back') =>
    page.evaluate(
      async ([put, account, machine, terminal]) => {
        const opened = (name: string, store: string) =>
          new Promise<IDBDatabase>((resolve, reject) => {
            const r = indexedDB.open(name);
            r.onupgradeneeded = () => r.result.createObjectStore(store);
            r.onsuccess = () => resolve(r.result);
            r.onerror = () => reject(r.error);
          });
        const done = <T,>(r: IDBRequest<T>) =>
          new Promise<T>((resolve, reject) => {
            r.onsuccess = () => resolve(r.result);
            r.onerror = () => reject(r.error);
          });
        const [names, copy] = [await opened('lem-names', 'none'), await opened('a-copy', 'screens')];
        const at = [account, machine, terminal];
        const [from, to] = put === 'copy' ? [names, copy] : [copy, names];
        const record = (await done(from.transaction('screens').objectStore('screens').get(at))) as { session: string };
        const { session_id } = (await (await fetch('/v1/me')).json()) as { session_id: string };
        await done(to.transaction('screens', 'readwrite').objectStore('screens').put({ ...record, session: session_id }, at));
        names.close();
        copy.close();
      },
      [put, U1, T.machine, T.id] as const,
    );
  await inStore('copy');
  await signOut(page);
  await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible();
  await cutOff(context);
  await signIn(page, 'u1', '/workspaces');
  await resourceFrame(page, T);
  await expect.poll(() => page.evaluate(async () => (await indexedDB.databases()).some((d) => d.name === 'lem-names'))).toBe(true);
  await inStore('back');
  expect(await onDisk(page)).toHaveLength(1);
  await page.reload();
  await showsNothing(page, words);
});

test('another user signs in: gone from the disk', { tag: '@security' }, async ({ page }) => {
  await kept(page);
  await signIn(page, 'u2');
  await expect.poll(() => onDisk(page)).toEqual([]);
});

test('Stop trusting, with a second tab open: gone, and neither tab writes another', { tag: '@security' }, async ({ page, context }) => {
  const words = await kept(page);
  const other = await context.newPage();
  await other.goto(`${D}/workspaces`);
  await expect(tab(other, T)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  const f = await resourceFrame(other, T);
  await expect(rows(f)).toContainText('$');
  await page.goto(`${D}/settings/security`);
  await page.getByRole('button', { name: 'Stop trusting' }).click();
  await expect(page.getByRole('button', { name: 'Trust this browser' })).toBeVisible();
  await expect.poll(() => onDisk(page)).toEqual([]);
  await hostPrint(T, 'more');
  await expect(rows(f)).toContainText('more');
  // wait-ok: that nothing is written has no event to wait for: a screen is taken 2 s after output.
  await other.waitForTimeout(3000);
  expect(await onDisk(page)).toEqual([]);
  await cutOff(context);
  await other.reload();
  await showsNothing(other, words);
});

test('a browser that is not trusted: none is ever kept', { tag: '@security' }, async ({ page, context }) => {
  await context.addCookies([{ name: 'rt-short', value: String(12 * HOUR), url: D }]);
  await page.goto(D);
  await page.getByRole('link', { name: 'Sign in' }).click();
  await page.getByRole('button', { name: 'Not now' }).click();
  await open(page, T);
  const words = needle();
  await hostPrint(T, words);
  await expect(rows(await resourceFrame(page, T))).toContainText(words);
  // wait-ok: as above.
  await page.waitForTimeout(3000);
  expect(await onDisk(page)).toEqual([]);
});

test('an hour old: not shown, and gone', { tag: '@security' }, async ({ page, context }) => {
  const words = await kept(page);
  await cutOff(context);
  await context.addInitScript((ms) => {
    const { now } = Date;
    Date.now = () => now() + ms;
  }, HOUR);
  await page.reload();
  await showsNothing(page, words);
  expect(await onDisk(page)).toEqual([]);
});

test('the session ended: gone from the disk', { tag: '@security' }, async ({ page }) => {
  const host = async (q: string) => expect((await fetch(`${HOST_API}/snapshot?${q}`)).status).toBe(200);
  await host('do=on');
  try {
    await kept(page);
    await host('do=end');
    await expect(rows(await resourceFrame(page, T))).toContainText('[session ended]');
    await expect.poll(() => onDisk(page)).toEqual([]);
  } finally {
    await host('do=off');
  }
});

test('its terminal is not on the list any more: gone from the disk', { tag: '@security' }, async ({ page }) => {
  await kept(page);
  await page.route(`${D}/v1/machines/${T.machine}/resources*`, async (r) => {
    const res = await r.fetch();
    const body = (await res.json()) as { resources: { ref: { id: string } }[] };
    await r.fulfill({ response: res, json: { ...body, resources: body.resources.filter((x) => x.ref.id !== T.id) } });
  });
  await page.reload();
  await expect.poll(() => onDisk(page)).toEqual([]);
});

test('turned off in Settings: gone, and not shown', { tag: '@security' }, async ({ page, context }) => {
  const words = await kept(page);
  await go(page, '/settings/security');
  await page.getByRole('switch', { name: 'Show the last screen after a refresh' }).click();
  await expect.poll(() => onDisk(page)).toEqual([]);
  await cutOff(context);
  await page.goto(`${D}/workspaces`);
  await showsNothing(page, words);
});

for (const typist of [false, true])
  test(`a guest who may ${typist ? 'type' : 'only view'}: nothing is kept, though their frame asks`, { tag: '@security' }, async ({ page }) => {
    await openAsViewer(page, { typist });
    const f = await resourceFrame(page, T);
    await expect(rows(f)).toContainText('$');
    await f.evaluate((origin) => {
      parent.postMessage({ v: 1, t: 'screen_keep', at: Date.now(), sealed: 'A'.repeat(38) }, origin);
    }, D);
    if (typist) await hostPrint(T, 'for the guest');
    // wait-ok: as above.
    await page.waitForTimeout(3000);
    expect(await onDisk(page)).toEqual([]);
  });
