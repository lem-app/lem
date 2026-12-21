// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// One browser per person for the whole run. A machine admits only browsers on the roster of the
// browser that added it, and a roster holds 32 at most, so every context of a person is
// made the same browser: its key and roster (from e2e/devseed, the Go the probe's come from) and
// the machine keys the enroll phase pinned go into the context's IndexedDB before any page of a
// test loads, written as the dashboard writes them (web/dashboard/src/device/store.ts).

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { Browser, BrowserContext, Page } from '@playwright/test';

export const D = 'https://app.lem.test';
/** Built into the image: the fixed browser of each person, by name. */
const SEEDS_FILE = '/e2e/device-seeds.json';
/** Who is which user id: learnt at each person's first sign-in. */
export const USERS_FILE = '/logs/device-users.json';
/** The machine keys the approved browser pinned, as the dashboard's rows: the probe reads them too. */
export const PINS_FILE = '/logs/device-pins.json';

export interface Seed {
  jwk: { kty: string; crv: string; d: string; x: string; y: string };
  /** The box key, an ECDH JWK of the same shape: every browser on a roster has one. */
  box_jwk: { kty: string; crv: string; d: string; x: string; y: string };
  dk: string;
  fingerprint: string;
  root: string;
  seq: number;
  head: string;
  entries: string[];
}

export interface PinRow {
  user: string;
  machine: string;
  pub: string;
  key_version: number;
  hostname: string;
}

export const SEEDS = JSON.parse(readFileSync(SEEDS_FILE, 'utf8')) as Record<string, Seed>;

export function seedOf(person: string): Seed {
  const s = SEEDS[person];
  if (s === undefined) throw new Error(`no test browser for ${person} in ${SEEDS_FILE}`);
  return s;
}

function readJSON<T>(file: string, empty: T): T {
  if (!existsSync(file)) return empty;
  return JSON.parse(readFileSync(file, 'utf8')) as T;
}

function writeJSON(file: string, v: unknown): void {
  writeFileSync(`${file}.tmp`, JSON.stringify(v, null, 2));
  renameSync(`${file}.tmp`, file);
}

export const knownUsers = (): Record<string, string> => readJSON<Record<string, string>>(USERS_FILE, {});

export function rememberUser(person: string, userId: string): void {
  const users = knownUsers();
  if (users[person] === userId) return;
  users[person] = userId;
  writeJSON(USERS_FILE, users);
}

export const knownPins = (): PinRow[] => readJSON<PinRow[]>(PINS_FILE, []);

export function savePins(rows: PinRow[]): void {
  writeJSON(PINS_FILE, rows);
}

// The suffix the seeded keys were made under, as lem.ts reads it (not imported: lem.ts imports this).
const SUFFIX = process.env.LEM_E2E_SUFFIX ?? 'lemhost.test';

const seeded = new WeakSet<BrowserContext>();

/** Makes the context every known person's one browser, with the pins known so far. */
export async function seedContext(context: BrowserContext, { again = false } = {}): Promise<void> {
  if (seeded.has(context) && !again) return;
  seeded.add(context);
  const users = knownUsers();
  // One browser per user: two people who are one user (alice-gh, once Alice connects her GitHub
  // account) are the browser of the one first in SEEDS. Writing both would leave the user's record
  // to whichever came last, and its roster would be no machine's.
  const byUser = new Map<string, Seed>();
  for (const person of Object.keys(SEEDS)) {
    const user = users[person];
    if (user !== undefined && !byUser.has(user)) byUser.set(user, SEEDS[person] as Seed);
  }
  const ids = [...byUser].map(([user, seed]) => ({ user, seed }));
  if (ids.length === 0) return;
  const pins = knownPins();
  const page = await context.newPage();
  const at = `${D}/__e2e-seed-${Date.now()}`;
  // Never on the wire: the page is the dashboard's origin, and nothing of it is fetched.
  await page.route(at, (r) => r.fulfill({ contentType: 'text/html', body: '<!doctype html><title>seed</title>' }));
  try {
    await page.goto(at);
    await page.evaluate(seedInPage, { ids, pins, suffix: SUFFIX });
  } finally {
    await page.close();
  }
}

async function seedInPage({
  ids,
  pins,
  suffix,
}: {
  ids: { user: string; seed: Seed }[];
  pins: PinRow[];
  suffix: string;
}): Promise<void> {
  const b64 = (s: string): Uint8Array => {
    const t = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
    return Uint8Array.from(t, (c) => c.charCodeAt(0));
  };
  const ALG = { name: 'ECDSA', namedCurve: 'P-256' };
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const r = indexedDB.open('lem-device', 3);
    // Exactly the dashboard's upgrade.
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
    r.onblocked = () => reject(new Error('lem-device is blocked'));
  });
  const rows: { user: string; value: unknown }[] = [];
  for (const { user, seed } of ids) {
    const privateKey = await crypto.subtle.importKey('jwk', { ...seed.jwk, ext: false }, ALG, false, ['sign']);
    const { kty, crv, x, y } = seed.jwk;
    const publicKey = await crypto.subtle.importKey('jwk', { kty, crv, x, y, ext: true }, ALG, true, ['verify']);
    const ECDH = { name: 'ECDH', namedCurve: 'P-256' };
    const bj = seed.box_jwk;
    const box = {
      privateKey: await crypto.subtle.importKey('jwk', { ...bj, ext: false }, ECDH, false, ['deriveBits']),
      publicKey: await crypto.subtle.importKey('jwk', { kty: bj.kty, crv: bj.crv, x: bj.x, y: bj.y, ext: true }, ECDH, true, []),
    };
    rows.push({
      user,
      value: { keys: { privateKey, publicKey }, box, entries: seed.entries, root: b64(seed.root), seq: seed.seq, head: b64(seed.head), suffix },
    });
  }
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(['identity', 'pins', 'counters'], 'readwrite');
    for (const r of rows) tx.objectStore('identity').put(r.value, r.user);
    for (const p of pins) tx.objectStore('pins').put(p);
    // Every context of a user holds that user's one browser key, which a real browser keeps in one
    // profile: each context counts on from where the ones seeded before it can have got to, or the
    // machine would take its first operations for replays.
    const from = Date.now();
    for (const p of pins) tx.objectStore('counters').put(from, [p.user, p.machine]);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('seeding failed'));
    tx.onabort = () => reject(tx.error ?? new Error('seeding aborted'));
  });
  db.close();
}

/** The machine keys a page of this context pinned, every user's. */
export async function pinsOf(page: Page): Promise<PinRow[]> {
  return page.evaluate(
    () =>
      new Promise<PinRow[]>((resolve, reject) => {
        // Whatever version the dashboard made it.
        const r = indexedDB.open('lem-device');
        r.onsuccess = () => {
          const g = r.result.transaction('pins').objectStore('pins').getAll();
          g.onsuccess = () => {
            r.result.close();
            resolve(g.result as PinRow[]);
          };
          g.onerror = () => reject(g.error);
        };
        r.onerror = () => reject(r.error);
      }),
  );
}

const raw = new WeakMap<Browser, Browser['newContext']>();

/** Every context the browser makes from now on is seeded, until the returned undo. */
export function seedNewContexts(browser: Browser): () => void {
  const make = browser.newContext.bind(browser);
  raw.set(browser, make);
  browser.newContext = async (o) => {
    const c = await make(o);
    await seedContext(c);
    return c;
  };
  return () => {
    browser.newContext = make;
    raw.delete(browser);
  };
}

/** A context that is no browser of the run's: the dashboard makes it its own key. */
export async function unseededContext(browser: Browser, o?: Parameters<Browser['newContext']>[0]): Promise<BrowserContext> {
  const make = raw.get(browser) ?? browser.newContext.bind(browser);
  const c = await make(o);
  seeded.add(c);
  return c;
}
