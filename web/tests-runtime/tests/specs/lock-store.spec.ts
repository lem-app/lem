// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What the dashboard keeps of Lock (web/dashboard/src/lock/store.ts), as two pages of one browser write
// it at the same time: the module itself over each engine's own IndexedDB, with no page of Lem around it.

import { readFileSync } from 'node:fs';
import type { BrowserContext, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D } from '../lib/rt.ts';

const AT = `${D}/lock-store`;
const ROUNDS = 25;

async function pages(context: BrowserContext): Promise<[Page, Page]> {
  await context.route(`${AT}/**`, (route) =>
    route.request().url().endsWith('/store.js')
      ? route.fulfill({ contentType: 'text/javascript', body: readFileSync('/rt/lock-store.js', 'utf8') })
      : route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>store</title>' }),
  );
  const two: [Page, Page] = [await context.newPage(), await context.newPage()];
  for (const p of two) {
    await p.goto(`${AT}/`);
    await p.evaluate(async (at) => {
      const { IdbLockStore } = await import(`${at}/store.js`);
      const bytes = (...b: number[]) => Uint8Array.from(b);
      const w = window as unknown as Record<string, unknown>;
      w['store'] = new IdbLockStore();
      // The history of a lock after n Changes.
      w['lockAfter'] = (lock: number, n: number, account = 'u_1') => ({
        account,
        lockId: bytes(lock),
        first: bytes(1),
        genesis: bytes(2),
        changes: Array.from({ length: n }, (_, i) => bytes(3, i)),
      });
      // Both pages go at the same moment, by the clock they share.
      w['moment'] = async (ms: number) => {
        while (Date.now() < ms) if (ms - Date.now() > 5) await new Promise((r) => setTimeout(r, 1));
      };
    }, AT);
  }
  return two;
}

interface Kept {
  account: string;
  lockId: Uint8Array;
  first: Uint8Array;
  genesis: Uint8Array;
  changes: Uint8Array[];
}
interface Me {
  key: CryptoKey;
  browserKey: Uint8Array;
  pass: Uint8Array;
  outs: string;
}
declare const store: {
  chain(a: string): Promise<Kept | null>;
  me(a: string): Promise<Me | null>;
  pending(a: string): Promise<Uint8Array | null>;
  ended(a: string): Promise<Kept[]>;
  keepChain(c: Kept, me?: Me): Promise<Kept>;
  replaceChain(c: Kept, over: Uint8Array | null): Promise<Kept>;
  keepPending(a: string, change: Uint8Array, on: Kept): Promise<string>;
  keepMe(a: string, me: Me, on: Kept): Promise<boolean>;
};
declare const lockAfter: (lock: number, n: number, account?: string) => Kept;
declare const moment: (ms: number) => Promise<void>;

const soon = () => Date.now() + 40;

test('a history that both make longer is never made shorter', async ({ context }) => {
  const two = await pages(context);
  const when = soon();
  const seen = await Promise.all(
    two.map((p, i) =>
      p.evaluate(
        async ([when, i, rounds]) => {
          await moment(when);
          const lengths: number[] = [];
          for (let n = i; n <= rounds * 2; n += 2) {
            await store.keepChain(lockAfter(7, n));
            lengths.push((await store.chain('u_1'))?.changes.length ?? -1);
          }
          return lengths;
        },
        [when, i, ROUNDS] as const,
      ),
    ),
  );
  for (const [i, lengths] of seen.entries()) {
    expect(lengths, 'in order').toEqual([...lengths].sort((a, b) => a - b));
    for (const [k, n] of lengths.entries()) expect(n, 'at least what it kept itself').toBeGreaterThanOrEqual(i + 2 * k);
  }
  expect(await two[0].evaluate(async () => (await store.chain('u_1'))?.changes.length)).toBe(ROUNDS * 2);
});

test('of two locks made at once one is kept, and both pages are told which', async ({ context }) => {
  const two = await pages(context);
  for (let n = 0; n < ROUNDS; n++) {
    const when = soon();
    const kept = await Promise.all(
      two.map((p, i) =>
        p.evaluate(
          async ([when, lock, account]) => {
            await moment(when);
            return (await store.replaceChain(lockAfter(lock, 0, account), null)).lockId[0];
          },
          [when, i + 1, `u_${n}`] as const,
        ),
      ),
    );
    expect(kept[0]).toBe(kept[1]);
    expect(await two[0].evaluate((a) => store.ended(a), `u_${n}`), 'none was in force before').toEqual([]);
  }
});

test('of two Changes signed at once one waits, and the other is told so', async ({ context }) => {
  const two = await pages(context);
  for (let n = 0; n < ROUNDS; n++) {
    const account = `u_${n}`;
    await two[0].evaluate((a) => store.keepChain(lockAfter(7, 1, a)), account);
    const when = soon();
    const said = await Promise.all(
      two.map((p, i) =>
        p.evaluate(
          async ([when, i, account]) => {
            await moment(when);
            return store.keepPending(account, Uint8Array.of(9, i), lockAfter(7, 1, account));
          },
          [when, i, account] as const,
        ),
      ),
    );
    expect([...said].sort()).toEqual(['kept', 'other']);
    const pending = await two[0].evaluate(async (a) => (await store.pending(a))?.[1], account);
    expect(pending).toBe(said.indexOf('kept'));
  }
});

test('a pass renewed in one page never takes the place of the one that came with a Change in the other', async ({
  context,
}) => {
  const [changes, renews] = await pages(context);
  for (let n = 0; n < ROUNDS; n++) {
    const account = `u_${n}`;
    await changes.evaluate((a) => store.keepChain(lockAfter(7, 0, a)), account);
    const when = soon();
    const keep = async ([when, account, after, times]: readonly [number, string, number, number]) => {
      const { privateKey } = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
      const me = { key: privateKey, browserKey: Uint8Array.of(1), pass: Uint8Array.of(after), outs: '0' };
      await moment(when);
      const said: boolean[] = [];
      if (after > 0) said.push((await store.keepChain(lockAfter(7, after, account), me)).changes.length === after);
      for (let i = 0; i < times; i++) said.push(await store.keepMe(account, me, lockAfter(7, after, account)));
      return said;
    };
    const [came] = await Promise.all([
      changes.evaluate(keep, [when, account, 1, 0] as const),
      renews.evaluate(keep, [when, account, 0, 4] as const),
    ]);
    expect(came).toEqual([true]);
    const me = await renews.evaluate(async (a) => {
      const m = await store.me(a);
      return { pass: m?.pass[0], extractable: m?.key.extractable };
    }, account);
    expect(me).toEqual({ pass: 1, extractable: false });
  }
});

test('a pass is written in the transaction that looks at the history it goes with', async ({ context }) => {
  const [page] = await pages(context);
  const seen = await page.evaluate(async () => {
    const { privateKey } = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
    const me = (pass: number) => ({ key: privateKey, browserKey: Uint8Array.of(1), pass: Uint8Array.of(pass), outs: '0' });
    const opened: string[] = [];
    const real = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (names, ...rest) {
      opened.push([...(typeof names === 'string' ? [names] : names)].join());
      return real.call(this, names, ...rest);
    };
    const during = async (run: () => Promise<unknown>) => {
      opened.length = 0;
      await run();
      const all = [...opened];
      return { all, pass: (await store.me('u_1'))?.pass[0] };
    };
    return {
      both: await during(() => store.keepChain(lockAfter(7, 1), me(1))),
      renewed: await during(() => store.keepMe('u_1', me(2), lockAfter(7, 1))),
      over: await during(() => store.keepMe('u_1', me(3), lockAfter(7, 0))),
      behind: await during(() => store.keepChain(lockAfter(7, 0), me(4))),
    };
  });
  const all = ['chains,me'];
  expect(seen).toEqual({
    both: { all, pass: 1 },
    renewed: { all, pass: 2 },
    over: { all, pass: 2 },
    behind: { all, pass: 2 },
  });
});

test('a pass that came with a Change leaves one that was renewed on the same state since', async ({ context }) => {
  const [page] = await pages(context);
  const kept = await page.evaluate(async (at) => {
    const { encodePass, signedStatement } = await import(`${at}/store.js`);
    const { privateKey } = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
    const none = new Uint8Array();
    const browserKey = new Uint8Array(65).fill(4);
    const me = (epoch: number, issuedAt: number) => {
      const pass = encodePass({
        lockId: new Uint8Array(32).fill(7),
        accountId: 'u_1',
        browserKey,
        issuedAt,
        notAfter: issuedAt + 60,
        epoch: new Uint8Array(32).fill(epoch),
      });
      const response = { authenticatorData: none, clientDataJSON: none, signature: none };
      return { key: privateKey, browserKey, pass: signedStatement(pass, { rawId: none, response }), outs: '0' };
    };
    const came = me(2, 1000);
    const after = async (before: Me) => {
      await store.keepMe('u_1', before, lockAfter(7, 1));
      await store.keepChain(lockAfter(7, 1), came);
      const { pass } = (await store.me('u_1')) ?? before;
      return pass.join() === came.pass.join() ? 'came' : 'stayed';
    };
    await store.keepChain(lockAfter(7, 1));
    return {
      renewed: await after(me(2, 1001)),
      earlier: await after(me(2, 999)),
      ended: await after(me(1, 1001)),
      signedOut: await after({ ...me(2, 1001), outs: '1' }),
    };
  }, AT);
  expect(kept).toEqual({ renewed: 'stayed', earlier: 'came', ended: 'came', signedOut: 'came' });
});
