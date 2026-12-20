// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The names people give terminals and apps are theirs, not the control plane's: from control
// version 8 the engine reports each one sealed under the machine's labels key, which only the
// engine and the owner's browsers hold, and opens the labels of the operations that carry them only
// when they come sealed under it. The browser asks the engine for the key once (labels.key, the
// answer sealed to this request alone) and keeps it non-extractable in IndexedDB, per user and
// machine, until sign-out.

import { decodeBase64Url, encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { parseStrictJSON, validateType } from '@lem/runtime/lem-wire.js';
import { opKey } from '@/lib/ids';
import type { Api } from './client';
import { askSealed, concat, subtle } from './reply';
import type { Signaling } from './signaling';
import type { InventoryItem, OpError, OperationDoc, ProblemCode, ResourceListResponse } from './types';
import { SCHEMA } from './wire';

export const LABELS_KEY_INFO = 'lem-labels-key-v1';
export const LABELS_DB = 'lem-labels';
export const NAME_BYTES = 92;
const NAME_AAD = 'lem-labels-v1 name';
const ARGS_AAD = 'lem-labels-v1 args';
const NONCE_BYTES = 12;
const NAME_PAD = 64;
const ARGS_BLOCK = 256;
const KEY_BYTES = 32;
const KEYS = 'keys';
const ASK_TIMEOUT_MS = 20_000;
const BACKOFF_FIRST_MS = 5_000;
const BACKOFF_MAX_MS = 5 * 60_000;
const FORGET_WAIT_MS = 3_000;

const enc = new TextEncoder();
const NUL = new Uint8Array([0]);

function crypto(): SubtleCrypto {
  const s = subtle();
  if (s === null) throw new Error('this browser has no Web Crypto here');
  return s;
}

export async function importLabelsKey(raw: Uint8Array): Promise<CryptoKey> {
  if (raw.length !== KEY_BYTES) throw new Error('a labels key is 32 bytes');
  // Not extractable: script on this page can use the key, never read it out.
  return crypto().importKey('raw', concat(raw), 'AES-GCM', false, ['encrypt', 'decrypt']);
}

async function seal(key: CryptoKey, aad: Uint8Array, plain: Uint8Array, nonce?: Uint8Array): Promise<string> {
  const iv = nonce ?? globalThis.crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  if (iv.length !== NONCE_BYTES) throw new Error('a nonce is 12 bytes');
  const ct = await crypto().encrypt(
    { name: 'AES-GCM', iv: concat(iv), additionalData: aad },
    key,
    concat(plain),
  );
  return encodeBase64Url(concat(iv, new Uint8Array(ct)));
}

async function open(key: CryptoKey, aad: Uint8Array, sealed: string): Promise<Uint8Array> {
  const b = decodeBase64Url(sealed);
  if (b.length < NONCE_BYTES + 16) throw new Error('too short');
  const pt = await crypto().decrypt(
    { name: 'AES-GCM', iv: b.slice(0, NONCE_BYTES), additionalData: aad },
    key,
    b.slice(NONCE_BYTES),
  );
  return new Uint8Array(pt);
}

function unpad(b: Uint8Array): Uint8Array {
  let n = b.length;
  while (n > 0 && b[n - 1] === 0) n--;
  return b.slice(0, n);
}

const nameAad = (resourceId: string) => concat(enc.encode(NAME_AAD), NUL, enc.encode(resourceId));
const argsAad = (kind: string, targetId: string, docKey: string) =>
  concat(enc.encode(ARGS_AAD), NUL, enc.encode(kind), NUL, enc.encode(targetId), NUL, enc.encode(docKey));

export async function sealName(
  key: CryptoKey,
  resourceId: string,
  label: string,
  nonce?: Uint8Array,
): Promise<string> {
  const b = enc.encode(label);
  if (b.length === 0 || b.length > NAME_PAD) throw new Error('a label is 1 to 64 bytes');
  const padded = new Uint8Array(NAME_PAD);
  padded.set(b);
  return seal(key, nameAad(resourceId), padded, nonce);
}

export async function openName(key: CryptoKey, resourceId: string, sealed: string): Promise<string> {
  if (decodeBase64Url(sealed).length !== NAME_BYTES) throw new Error('a sealed name is 92 bytes');
  const pt = await open(key, nameAad(resourceId), sealed);
  if (pt.length !== NAME_PAD) throw new Error('a name opens to 64 bytes');
  const label = new TextDecoder('utf-8', { fatal: true }).decode(unpad(pt));
  // The same checks a plain label always had: what opened is still display text, never markup.
  validateType(SCHEMA, 'label', label);
  return label;
}

export async function sealArgs(
  key: CryptoKey,
  kind: string,
  targetId: string,
  docKey: string,
  args: object,
  nonce?: Uint8Array,
): Promise<string> {
  const b = enc.encode(JSON.stringify(args));
  // Padded so the length tells little about the label or the directory.
  const padded = new Uint8Array(Math.ceil(b.length / ARGS_BLOCK) * ARGS_BLOCK);
  padded.set(b);
  return seal(key, argsAad(kind, targetId, docKey), padded, nonce);
}

export async function openArgs(
  key: CryptoKey,
  kind: string,
  targetId: string,
  docKey: string,
  sealed: string,
): Promise<unknown> {
  const pt = await open(key, argsAad(kind, targetId, docKey), sealed);
  if (pt.length === 0 || pt.length % ARGS_BLOCK !== 0) throw new Error('sealed arguments are whole blocks');
  return parseStrictJSON(new TextDecoder('utf-8', { fatal: true }).decode(unpad(pt)), SCHEMA.max_depth);
}

export function carriesLabel(doc: OperationDoc): boolean {
  return (
    (doc.kind === 'terminal.create' ||
      doc.kind === 'app.create' ||
      doc.kind === 'terminal.rename' ||
      doc.kind === 'app.rename') &&
    'label' in doc.args
  );
}

export async function sealDoc(key: CryptoKey, doc: OperationDoc): Promise<OperationDoc> {
  const s = (args: object) => sealArgs(key, doc.kind, doc.target.id, doc.key, args);
  switch (doc.kind) {
    case 'terminal.create': {
      if (!('label' in doc.args)) return doc;
      const { label, cwd, cols, rows } = doc.args;
      return {
        ...doc,
        args: { sealed: await s(cwd === undefined ? { label } : { label, cwd }), cols, rows },
      };
    }
    case 'app.create': {
      if (!('label' in doc.args)) return doc;
      const { label, ...rest } = doc.args;
      return { ...doc, args: { sealed: await s({ label }), ...rest } };
    }
    case 'terminal.rename':
      return 'label' in doc.args ? { ...doc, args: { sealed: await s({ label: doc.args.label }) } } : doc;
    case 'app.rename':
      return 'label' in doc.args ? { ...doc, args: { sealed: await s({ label: doc.args.label }) } } : doc;
    default:
      return doc;
  }
}

export function labelsKey(machineId: string, replyKey: string): OperationDoc {
  return {
    kind: 'labels.key',
    key: opKey(),
    target: { kind: 'machine', id: machineId },
    args: { reply_key: replyKey },
  };
}

// Neutral, and marked so nothing takes it for the name: the kind and the ID's last four.
export function placeholder<T extends InventoryItem>(item: T): T {
  const out = {
    ...item,
    label: `${item.ref.kind === 'terminal' ? 'Terminal' : 'App'} ${item.ref.id.slice(-4)}`,
    unnamed: true as const,
  };
  delete out.name;
  return out;
}

function named<T extends InventoryItem>(item: T, label: string): T {
  const out = { ...item, label };
  delete out.name;
  delete out.unnamed;
  return out;
}

// Without a key: every sealed name shows as its placeholder. An engine below 8 sends `label` and
// no `name`, and its items pass as they are.
export function unopened(list: ResourceListResponse): ResourceListResponse {
  if (!list.resources.some((r) => r.name !== undefined)) return list;
  return { ...list, resources: list.resources.map((r) => (r.name === undefined ? r : placeholder(r))) };
}

export interface KeyStore {
  get(scope: string): Promise<CryptoKey | null>;
  put(scope: string, key: CryptoKey): Promise<void>;
  delete(scope: string): Promise<void>;
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

// One short-lived connection per use, so sign-out's deleteDatabase is never held up by this tab.
export function idbKeyStore(idb: IDBFactory | undefined = globalThis.indexedDB): KeyStore | null {
  if (idb === undefined) return null;
  const connect = () =>
    new Promise<IDBDatabase>((resolve, reject) => {
      const r = idb.open(LABELS_DB, 1);
      r.onupgradeneeded = () => r.result.createObjectStore(KEYS);
      r.onsuccess = () => {
        r.result.onversionchange = () => r.result.close();
        resolve(r.result);
      };
      r.onerror = () => reject(r.error ?? new Error('lem-labels did not open'));
      r.onblocked = () => reject(new Error('lem-labels is blocked'));
    });
  const run = async (mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest): Promise<unknown> => {
    const db = await connect();
    try {
      const tx = db.transaction(KEYS, mode);
      const req = fn(tx.objectStore(KEYS));
      await done(tx);
      return req.result;
    } finally {
      db.close();
    }
  };
  return {
    get: async (scope) => {
      const v = await run('readonly', (s) => s.get(scope));
      return typeof v === 'object' && v !== null && (v as CryptoKey).type === 'secret'
        ? (v as CryptoKey)
        : null;
    },
    put: async (scope, key) => {
      await run('readwrite', (s) => s.put(key, scope));
    },
    delete: async (scope) => {
      await run('readwrite', (s) => s.delete(scope));
    },
  };
}

// Every user's keys in this browser go at sign-out. Another tab's open connection closes on
// versionchange; the wait is capped so sign-out never hangs on it.
export function forgetLabelKeys(
  idb: IDBFactory | undefined = globalThis.indexedDB,
  waitMs = FORGET_WAIT_MS,
): Promise<void> {
  if (idb === undefined) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, waitMs);
    const end = () => {
      clearTimeout(timer);
      resolve();
    };
    try {
      const r = idb.deleteDatabase(LABELS_DB);
      r.onsuccess = end;
      r.onerror = end;
    } catch {
      end();
    }
  });
}

export type KeyOutcome =
  { kind: 'key'; key: CryptoKey } | { kind: 'unsupported' } | { kind: 'error'; message: string };

// Only the control plane's "this engine is older than labels.key" means a plain label is right.
const UNSUPPORTED = {
  problem: new Set<ProblemCode>(['engine_outdated']),
  result: new Set<OpError['code']>(),
};

export interface LabelsDeps {
  api: Pick<Api, 'createOperation'>;
  signaling: Signaling;
  userId: string;
  store: KeyStore | null;
  now?: () => number;
  timeoutMs?: number;
}

export class Labels {
  // null: looked for in the store and not there.
  private readonly keys = new Map<string, CryptoKey | null>();
  private readonly asking = new Map<string, Promise<KeyOutcome>>();
  private readonly waits = new Map<string, { n: number; next: number }>();
  private readonly refetched = new Set<string>();
  private readonly listeners = new Set<(machineId: string) => void>();
  private online: (machineId: string) => boolean = () => true;
  private closed = false;
  private readonly deps: LabelsDeps;

  constructor(deps: LabelsDeps) {
    this.deps = deps;
  }

  // Told when a machine's key arrives on its own, so its list is read again and the names appear.
  subscribe(fn: (machineId: string) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  setOnline(fn: (machineId: string) => boolean): void {
    this.online = fn;
  }

  close(): void {
    this.closed = true;
    this.keys.clear();
    this.listeners.clear();
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  // Scoped to the user too: another account signed in to this browser never reads it.
  private scope(machineId: string): string {
    return `${this.deps.userId} ${machineId}`;
  }

  private async cached(machineId: string): Promise<CryptoKey | null> {
    if (this.keys.has(machineId)) return this.keys.get(machineId) ?? null;
    let k: CryptoKey | null;
    try {
      k = (await this.deps.store?.get(this.scope(machineId))) ?? null;
    } catch {
      k = null;
    }
    if (this.closed) return null;
    if (!this.keys.has(machineId)) this.keys.set(machineId, k);
    return this.keys.get(machineId) ?? null;
  }

  private async drop(machineId: string): Promise<void> {
    this.keys.set(machineId, null);
    try {
      await this.deps.store?.delete(this.scope(machineId));
    } catch {
      // The next key put overwrites it anyway.
    }
  }

  private ask(machineId: string): Promise<KeyOutcome> {
    const inFlight = this.asking.get(machineId);
    if (inFlight !== undefined) return inFlight;
    const p = (async (): Promise<KeyOutcome> => {
      const out = await askSealed(this.deps.api, this.deps.signaling, machineId, {
        info: LABELS_KEY_INFO,
        doc: (replyKey) => labelsKey(machineId, replyKey),
        unsupported: UNSUPPORTED,
        failed: 'The machine did not give its labels key.',
        timeoutMs: this.deps.timeoutMs ?? ASK_TIMEOUT_MS,
      });
      if (out.kind !== 'opened') return out;
      let key: CryptoKey;
      try {
        key = await importLabelsKey(out.plain);
      } catch {
        return { kind: 'error', message: 'The answer could not be read.' };
      }
      if (this.closed) return { kind: 'error', message: 'Signed out.' };
      this.keys.set(machineId, key);
      this.waits.delete(machineId);
      try {
        await this.deps.store?.put(this.scope(machineId), key);
      } catch {
        // Kept for this page only: asked again on the next.
      }
      return { kind: 'key', key };
    })().finally(() => this.asking.delete(machineId));
    this.asking.set(machineId, p);
    return p;
  }

  // For an action the person took: the cached key, or asked for now whatever the backoff.
  async key(machineId: string): Promise<KeyOutcome> {
    const k = await this.cached(machineId);
    if (k !== null) return { kind: 'key', key: k };
    return this.ask(machineId);
  }

  // At most one request in flight per machine, none while it is offline, and a failed one waits
  // longer each time before the next list read asks again.
  private want(machineId: string): void {
    if (this.closed || this.asking.has(machineId) || !this.online(machineId)) return;
    const w = this.waits.get(machineId);
    if (w !== undefined && w.next > this.now()) return;
    void this.ask(machineId).then((out) => {
      if (this.closed) return;
      if (out.kind === 'key') {
        for (const fn of this.listeners) fn(machineId);
        return;
      }
      const n = (this.waits.get(machineId)?.n ?? 0) + 1;
      this.waits.set(machineId, {
        n,
        next: this.now() + Math.min(BACKOFF_FIRST_MS * 2 ** (n - 1), BACKOFF_MAX_MS),
      });
    });
  }

  async reveal(machineId: string, list: ResourceListResponse): Promise<ResourceListResponse> {
    if (!list.resources.some((r) => r.name !== undefined)) return list;
    const key = await this.cached(machineId);
    if (key === null) {
      this.want(machineId);
      return unopened(list);
    }
    let failed = false;
    const resources = await Promise.all(
      list.resources.map(async (r) => {
        if (r.name === undefined) return r;
        try {
          return named(r, await openName(key, r.ref.id, r.name));
        } catch {
          failed = true;
          return placeholder(r);
        }
      }),
    );
    if (!failed) this.refetched.delete(machineId);
    else if (!this.refetched.has(machineId)) {
      // The machine may have made a new key: this one goes, and the new one is asked for once.
      this.refetched.add(machineId);
      this.waits.delete(machineId);
      await this.drop(machineId);
      this.want(machineId);
    }
    return { ...list, resources };
  }

  // A label goes sealed whenever the machine has a key; plain only to an engine the control plane
  // says is older than labels (and which refuses sealed).
  async seal(machineId: string, doc: OperationDoc): Promise<OperationDoc> {
    if (!carriesLabel(doc)) return doc;
    const out = await this.key(machineId);
    if (out.kind === 'unsupported') return doc;
    if (out.kind === 'error') throw new Error(`The name could not be sent to the machine: ${out.message}`);
    return sealDoc(out.key, doc);
  }
}
