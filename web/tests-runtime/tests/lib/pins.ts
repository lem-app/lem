// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A browser connects only to a machine whose key it pinned when a person linked the two. The
// harness has no person at a machine, so it stores those pins in each browser context the way the
// link would have, before any page of the test loads: every test user, every fake machine.

import type { BrowserContext, Route } from '@playwright/test';
import { D, U1, U2, cpState } from './rt.ts';

export interface PinRow {
  user: string;
  machine: string;
  pub: string;
  key_version: number;
  hostname: string;
}

let known: Promise<PinRow[]> | null = null;

/** The pins a linked browser holds: each test user's, for each fake machine. */
export function allPins(): Promise<PinRow[]> {
  known ??= cpState().then((s) => {
    const rows = [U1, U2].flatMap((user) => Object.entries(s.machine_keys).map(([machine, k]) => ({ user, machine, ...k })));
    if (rows.length === 0) throw new Error('the fake CP named no machine keys');
    return rows;
  });
  return known;
}

// A blank document of the dashboard's origin, never the dashboard itself: the dashboard reads its
// pins on load, and nothing of it may run before they are stored.
const SEED = `${D}/__rt_seed`;

/** Stores rows in the context's lem-device database, as the dashboard's link ceremony would. */
export async function seedPins(context: BrowserContext, rows?: PinRow[]): Promise<void> {
  const put = rows ?? (await allPins());
  const serve = (r: Route) => r.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>seed</title>' });
  await context.route(SEED, serve);
  const page = await context.newPage();
  try {
    await page.goto(SEED);
    await page.evaluate(async (pins) => {
      // The dashboard's own schema (web/dashboard/src/device/store.ts): a copy would fail its
      // first open if the two drifted, so it is the same upgrade.
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const r = indexedDB.open('lem-device', 3);
        r.onupgradeneeded = (ev) => {
          if (ev.oldVersion < 1) {
            r.result.createObjectStore('identity');
            r.result.createObjectStore('pins', { keyPath: ['user', 'machine'] }).createIndex('user', 'user');
          }
          if (ev.oldVersion < 2) r.result.createObjectStore('counters');
          if (ev.oldVersion < 3) r.result.createObjectStore('secrets');
        };
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error ?? new Error('lem-device did not open'));
      });
      try {
        const tx = db.transaction('pins', 'readwrite');
        for (const p of pins) tx.objectStore('pins').put(p);
        await new Promise<void>((resolve, reject) => {
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error ?? new Error('the pins were not stored'));
          tx.onabort = () => reject(tx.error ?? new Error('the pins were not stored'));
        });
      } finally {
        db.close();
      }
    }, put);
  } finally {
    await page.close();
    await context.unroute(SEED, serve);
  }
}
