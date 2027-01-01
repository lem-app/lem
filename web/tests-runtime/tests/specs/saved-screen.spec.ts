// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A page loaded again shows each terminal's last screen until the live one is there. What ends one that is
// kept is in web/dashboard/src/runtime/saved-screens.test.ts, event by event; here, that it is never shown
// after them in a browser.

import type { BrowserContext, Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import {
  D, HOST_API, RES, activateFrame, contentFrame, cpSaw, go, hostLog, hostPrint, needle, open, resourceFrame, setGlobalHooks, signIn, signOut, tab,
} from '../lib/rt.ts';
import { ROWS_ON } from '../lib/screen.ts';
import { live, shellAt, tabRt } from '../lib/tab-shell.ts';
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
        const r = indexedDB.open('lem-screens');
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
    expect(reach).not.toContain('lem-screens');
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

/** The dashboard is told this sign-in's name, and half where one is given, and all else as it is. */
const saysOf = (c: BrowserContext, me: { session_id: string; screen_half?: string }) =>
  c.route(`${D}/v1/me`, async (r) => {
    const res = await r.fetch();
    await r.fulfill({ response: res, json: { ...((await res.json()) as object), ...me } });
  });

for (const opens of [false, true])
  test(`the browser’s files copied before the sign-out and put back into the next sign-in, ${opens ? 'with' : 'without'} the control plane’s half: ${opens ? 'shown' : 'they open for nobody'}`, { tag: '@security' }, async ({ page, context }) => {
    const words = await kept(page);
    const { session_id, screen_half } = await page.evaluate(async () => (await (await fetch('/v1/me')).json()) as { session_id: string; screen_half: string });
    const inStore = (from: string, to: string) =>
      page.evaluate(
        async ([from, to]) => {
          const opened = (name: string) =>
            new Promise<IDBDatabase>((resolve, reject) => {
              const r = indexedDB.open(name, 1);
              r.onupgradeneeded = () => r.result.createObjectStore('screens');
              r.onsuccess = () => resolve(r.result);
              r.onerror = () => reject(r.error);
            });
          const done = <T,>(r: IDBRequest<T>) =>
            new Promise<T>((resolve, reject) => {
              r.onsuccess = () => resolve(r.result);
              r.onerror = () => reject(r.error);
            });
          const [source, target] = [await opened(from), await opened(to)];
          const all = source.transaction('screens').objectStore('screens');
          const [keys, records] = await Promise.all([done(all.getAllKeys()), done(all.getAll())]);
          for (const [i, k] of keys.entries()) await done(target.transaction('screens', 'readwrite').objectStore('screens').put(records[i], k));
          source.close();
          target.close();
        },
        [from, to] as const,
      );
    await inStore('lem-screens', 'a-copy');
    await signOut(page);
    await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible();
    await cutOff(context);
    // The same in everything else that goes into the key, so that the half alone decides.
    await saysOf(context, { session_id, ...(opens ? { screen_half } : {}) });
    await signIn(page, 'u1', '/workspaces');
    await resourceFrame(page, T);
    await inStore('a-copy', 'lem-screens');
    expect(await onDisk(page)).toHaveLength(1);
    await page.reload();
    if (opens) await expect(rows(await resourceFrame(page, T))).toContainText(words);
    else {
      await showsNothing(page, words);
      expect(await onDisk(page), 'the record was there to open').toHaveLength(1);
    }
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

for (const [how, press] of [
  ['the screens turned off', (p: Page) => p.getByRole('switch', { name: 'Show the last screen after a refresh' }).click()],
  ['Stop trusting', (p: Page) => p.getByRole('button', { name: 'Stop trusting' }).click()],
] as const)
  test(`${how} in another tab: one already on screen goes from it`, { tag: '@security' }, async ({ page, context }) => {
    const words = await kept(page);
    await cutOff(context);
    const f = await loadedAgain(page);
    await expect(rows(f)).toContainText(words);
    const other = await context.newPage();
    await other.goto(`${D}/settings/security`);
    await press(other);
    await expect(rows(f)).not.toContainText(words);
    await expect(terminal(f)).not.toHaveClass(/lem-kept/);
    await expect(page.getByText('Connecting to')).toBeVisible();
    await expect.poll(() => onDisk(other)).toEqual([]);
  });

test('its hour over while it is up: it goes from sight', { tag: '@security' }, async ({ page, context }) => {
  const words = await kept(page);
  await cutOff(context);
  const [row] = await onDisk(page);
  await context.addInitScript((ms) => {
    const { now } = Date;
    Date.now = () => now() + ms;
  }, (row?.at ?? 0) + HOUR - 10_000 - Date.now());
  const f = await loadedAgain(page);
  await expect(rows(f)).toContainText(words);
  await expect(rows(f)).not.toContainText(words, { timeout: 30_000 });
  await expect(terminal(f)).not.toHaveClass(/lem-kept/);
});

test('its hour over while the computer slept, with no timer run: it goes as the page is seen again', { tag: '@security' }, async ({ page, context }) => {
  const words = await kept(page);
  await cutOff(context);
  const f = await loadedAgain(page);
  await expect(rows(f)).toContainText(words);
  const slept = (ms: number) => {
    const { now } = Date;
    Date.now = () => now() + ms;
    document.dispatchEvent(new Event('visibilitychange'));
  };
  await f.evaluate(slept, HOUR);
  await page.evaluate(slept, HOUR);
  await expect(rows(f)).not.toContainText(words);
  await expect(terminal(f)).not.toHaveClass(/lem-kept/);
  await expect.poll(() => onDisk(page)).toEqual([]);
});

test('over a saved screen a pane that waits for its turn says Connecting, and that it waits once the screen is gone', async ({ page, context }) => {
  const words = await kept(page);
  await context.route(`${D}/v1/connections`, (r) =>
    r.fulfill({ status: 429, contentType: 'application/problem+json', body: JSON.stringify({ type: 'about:blank', title: 'Too many requests', status: 429, code: 'rate_limited' }) }),
  );
  const turnedAway = page.waitForResponse((r) => r.url() === `${D}/v1/connections` && r.status() === 429);
  const f = await loadedAgain(page);
  await turnedAway;
  await expect(rows(f)).toContainText(words);
  // wait-ok: that the status stays has no event to wait for.
  await page.waitForTimeout(1500);
  await expect(page.getByText('Connecting to')).toBeVisible();
  await expect(page.getByText('Waiting to connect')).toHaveCount(0);
  const other = await context.newPage();
  await other.goto(`${D}/settings/security`);
  await other.getByRole('switch', { name: 'Show the last screen after a refresh' }).click();
  await expect(rows(f)).not.toContainText(words);
  await expect(page.getByTestId('pane-waiting')).toBeVisible();
});

test('a pane restarted for its silence says Connecting for as long as the saved screen is up, and then that it was restarted', async ({ page, context }) => {
  test.setTimeout(120_000);
  // Before the dashboard's own listener: once muted, no pong reaches it, as from a frame that is stuck.
  await context.addInitScript((d) => {
    if (window.top !== window || location.origin !== d) return;
    window.addEventListener(
      'message',
      (e: MessageEvent<{ t?: unknown } | null>) => {
        if ('muted' in window && e.data?.t === 'pong') e.stopImmediatePropagation();
      },
      true,
    );
  }, D);
  const words = await kept(page);
  let connect = () => {};
  const held = new Promise<void>((r) => (connect = r));
  await context.route(`${D}/v1/connections`, async (r) => {
    await held;
    await r.continue();
  });
  const RESTARTED = 'This pane stopped and was restarted';
  await page.evaluate(() => Object.assign(window, { muted: true }));
  await expect(page.getByText('Connecting to')).toBeVisible({ timeout: 40_000 });
  const f = await resourceFrame(page, T);
  await expect(rows(f)).toContainText(words);
  await expect(terminal(f)).toHaveClass(/lem-kept/);
  // wait-ok: that the status stays has no event to wait for.
  await page.waitForTimeout(1500);
  await expect(page.getByText('Connecting to')).toBeVisible();
  await expect(page.getByText(RESTARTED)).toHaveCount(0);
  connect();
  await expect(page.getByText(RESTARTED)).toBeVisible({ timeout: 30_000 });
  await expect(terminal(f)).not.toHaveClass(/lem-kept/);
  await expect(page.getByText('Connecting to')).toHaveCount(0);
});

test('one that takes long to open is not drawn over the live screen', { tag: '@security' }, async ({ page, context }) => {
  const words = await kept(page);
  await context.addInitScript(() => {
    if (location.pathname !== '/__bb/term') return;
    const w = window as unknown as { __open: () => void; __opened: boolean };
    const held = new Promise<void>((r) => (w.__open = r));
    const { subtle } = crypto;
    const decrypt = subtle.decrypt.bind(subtle);
    subtle.decrypt = async (how, ...rest) => {
      const { additionalData } = how as AesGcmParams;
      const isScreen = additionalData !== undefined && /^\d{13}$/.test(new TextDecoder().decode(additionalData as Uint8Array<ArrayBuffer>));
      if (isScreen) await held;
      const text = await decrypt(how, ...rest);
      if (isScreen) w.__opened = true;
      return text;
    };
  });
  const f = await loadedAgain(page);
  await expect(tab(page, T)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  await hostPrint(T, '\x1b[2J\x1b[Hthe live screen');
  await expect(rows(f)).toContainText('the live screen');
  await expect(rows(f)).not.toContainText(words);
  await f.evaluate(() => (window as unknown as { __open: () => void }).__open());
  await f.waitForFunction(() => (window as unknown as { __opened?: boolean }).__opened === true);
  await f.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  await expect(rows(f)).toContainText('the live screen');
  await expect(rows(f)).not.toContainText(words);
  await expect(terminal(f)).not.toHaveClass(/lem-kept/);
});

test.describe('the live screen held back', () => {
  const host = async (q: string) => expect((await fetch(`${HOST_API}/snapshot?${q}`)).status).toBe(200);
  test.afterEach(() => host('do=off'));

  /** The saved screen up, then connected, with nothing drawn yet of what the terminal shows now. */
  async function heldBack(page: Page, words: string): Promise<Frame> {
    await host('do=hold');
    let connect = () => {};
    const held = new Promise<void>((r) => (connect = r));
    // A saved screen that opens after the machine is reached is not drawn.
    await page.route(`${D}/v1/connections`, async (r) => {
      await held;
      await r.continue();
    });
    const t0 = Date.now();
    const f = await loadedAgain(page);
    await expect(rows(f)).toContainText(words);
    connect();
    await expect.poll(async () => (await hostLog('syn')).filter((l) => l.at >= t0 && l.resource === T.id).length, { timeout: 30_000 }).toBeGreaterThan(0);
    return f;
  }

  test('the saved one is not taken again as if it were new: its hour goes on', { tag: '@security' }, async ({ page }) => {
    const words = await kept(page);
    const f = await heldBack(page, words);
    await expect(rows(f)).toContainText(words);
    const [was] = await onDisk(page);
    await f.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    // wait-ok: as above.
    await page.waitForTimeout(1500);
    expect((await onDisk(page))[0]?.at).toBe(was?.at);
  });

  for (const [name, width, height] of [['phone', 390, 844], ['desktop', 1280, 800]] as const)
    test.describe(name, () => {
      test.use({ viewport: { width, height } });

      test('Connecting is said for as long as a saved screen is up, from the first frame that shows it', async ({ page, context }) => {
        const words = await kept(page);
        await context.addInitScript(() => {
          const w = window as unknown as { __seen: [number, boolean][] };
          w.__seen = [];
          const isUp = () =>
            window === window.top
              ? [...document.querySelectorAll('[role=status]')].some((e) => e.checkVisibility() && e.textContent?.includes('Connecting to'))
              : document.querySelector('#terminal.lem-kept') !== null;
          const look = () => {
            const up = isUp();
            if (w.__seen.at(-1)?.[1] !== up) w.__seen.push([Date.now(), up]);
          };
          look();
          // As it changes, which is before either is painted.
          new MutationObserver(look).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
        });
        const f = await heldBack(page, words);
        await expect(rows(f)).toContainText(words);
        await expect(terminal(f)).toHaveClass(/lem-kept/);
        // wait-ok: that the status stays has no event to wait for.
        await page.waitForTimeout(1500);
        await expect(page.getByText('Connecting to')).toBeVisible();
        await hostPrint(T, 'the live screen');
        await expect(terminal(f)).not.toHaveClass(/lem-kept/);
        await expect(page.getByText('Connecting to')).toBeHidden();
        const seen = (on: Page | Frame) => on.evaluate(() => (window as unknown as { __seen: [number, boolean][] }).__seen);
        const [said, up] = [await seen(page), await seen(f)];
        expect(up.map(([, is]) => is), 'the saved screen came and went once').toEqual([false, true, false]);
        const [from, to] = [up[1]?.[0] ?? 0, up[2]?.[0] ?? 0];
        const then = said.filter(([at]) => at <= from).at(-1);
        expect(then?.[1], 'said as it first showed').toBe(true);
        expect(said.filter(([at]) => at > from && at < to), 'and until it went').toEqual([]);
      });
    });
});

test('a tab of its own shows no saved screen, as it loads or loads again', { tag: '@security' }, async ({ page, context, browserName }) => {
  test.fixme(browserName === 'firefox', 'Firefox: a second connection in one origin gathers no candidates in this harness (web/tests-runtime/README.md, Skips)');
  await setGlobalHooks(['own-tab', 'lem-shell']);
  try {
    await tabRt('reset');
    await context.addInitScript(() => {
      if (location.pathname !== '/__bb/term') return;
      const w = window as unknown as { __kept: boolean };
      new MutationObserver(() => {
        if (document.querySelector('.lem-kept') !== null) w.__kept = true;
      }).observe(document, { subtree: true, childList: true, attributes: true });
    });
    await kept(page);
    const p = await shellAt(context, T);
    for (const again of [false, true]) {
      if (again) await p.reload();
      await live(p);
      const frameOf = () => p.frames().find((x) => x.url().endsWith('/__bb/term'));
      await expect.poll(() => frameOf() !== undefined).toBe(true);
      const f = frameOf() as Frame;
      await expect(rows(f)).toContainText('$');
      expect(await f.evaluate(() => (window as unknown as { __kept?: boolean }).__kept)).toBeUndefined();
    }
    expect(await onDisk(page)).toHaveLength(1);
  } finally {
    await setGlobalHooks([]);
  }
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
