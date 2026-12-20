// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { decodeBase64Url, encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { describe, expect, it, vi } from 'vitest';
import { createResource } from '@/components/dialogs/create';
import { operate } from '@/components/dialogs/operate';
import { FakeIdb } from '@/test-idb';
import { ProblemError, type Api } from './client';
import {
  idbKeyStore,
  importLabelsKey,
  LABELS_DB,
  LABELS_KEY_INFO,
  Labels,
  NAME_BYTES,
  openArgs,
  openName,
  sealName,
  type KeyStore,
} from './labels';
import { appCreate, resourceRename, terminalCreate } from './operations';
import { concat, openReply } from './reply';
import type { OperationResult, Signaling } from './signaling';
import type { InventoryItem, OperationDoc, ResourceListResponse } from './types';
import { decodeHttp, encodeOperation } from './wire';

interface Vectors {
  key_info: string;
  labels_key: string;
  names: { id: string; resource_id: string; label: string; nonce: string; sealed: string }[];
  name_rejects: { id: string; resource_id: string; sealed: string }[];
  args: {
    id: string;
    kind: string;
    target_id: string;
    key: string;
    plaintext: string;
    nonce: string;
    sealed: string;
  }[];
  args_rejects: { id: string; kind: string; target_id: string; key: string; sealed: string }[];
  key_replies: {
    id: string;
    recipient_d: string;
    recipient_pub: string;
    key: string;
    plaintext: string;
    sealed: string;
  }[];
  key_reply_rejects: {
    id: string;
    recipient_d: string;
    recipient_pub: string;
    key: string;
    sealed: string;
  }[];
}

const vectors = JSON.parse(
  readFileSync(resolve(process.cwd(), '../../protocol/labels-v1-vectors.json'), 'utf8'),
) as Vectors;

const vectorKey = () => importLabelsKey(decodeBase64Url(vectors.labels_key));

async function recipient(d: string, pubRaw: Uint8Array): Promise<CryptoKey> {
  const jwk: JsonWebKey = {
    kty: 'EC',
    crv: 'P-256',
    d,
    x: encodeBase64Url(pubRaw.slice(1, 33)),
    y: encodeBase64Url(pubRaw.slice(33, 65)),
  };
  return crypto.subtle.importKey('jwk', jwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
}

describe('the labels seals (protocol/labels-v1-vectors.json)', () => {
  it('opens every name, and seals each again to the same bytes with its nonce', async () => {
    const k = await vectorKey();
    expect(vectors.names.length).toBeGreaterThan(0);
    for (const c of vectors.names) {
      expect(await openName(k, c.resource_id, c.sealed), c.id).toBe(c.label);
      expect(await sealName(k, c.resource_id, c.label, decodeBase64Url(c.nonce)), c.id).toBe(c.sealed);
    }
  });

  it('opens no rejected name', async () => {
    const k = await vectorKey();
    expect(vectors.name_rejects.length).toBeGreaterThan(0);
    for (const r of vectors.name_rejects)
      await expect(openName(k, r.resource_id, r.sealed), r.id).rejects.toThrow();
  });

  it('opens every sealed argument object', async () => {
    const k = await vectorKey();
    expect(vectors.args.length).toBeGreaterThan(0);
    for (const c of vectors.args)
      expect(await openArgs(k, c.kind, c.target_id, c.key, c.sealed), c.id).toEqual(JSON.parse(c.plaintext));
  });

  it('opens no rejected arguments', async () => {
    const k = await vectorKey();
    expect(vectors.args_rejects.length).toBeGreaterThan(0);
    for (const r of vectors.args_rejects)
      await expect(openArgs(k, r.kind, r.target_id, r.key, r.sealed), r.id).rejects.toThrow();
  });

  it('opens every labels.key answer to the key, and no rejected one', async () => {
    expect(vectors.key_info).toBe(LABELS_KEY_INFO);
    expect(vectors.key_replies.length).toBeGreaterThan(0);
    for (const c of vectors.key_replies) {
      const pub = decodeBase64Url(c.recipient_pub);
      const plain = await openReply(
        LABELS_KEY_INFO,
        await recipient(c.recipient_d, pub),
        pub,
        c.key,
        decodeBase64Url(c.sealed),
      );
      expect(encodeBase64Url(plain), c.id).toBe(c.plaintext);
    }
    expect(vectors.key_reply_rejects.length).toBeGreaterThan(0);
    for (const r of vectors.key_reply_rejects) {
      const pub = decodeBase64Url(r.recipient_pub);
      const priv = await recipient(r.recipient_d, pub);
      await expect(
        openReply(LABELS_KEY_INFO, priv, pub, r.key, decodeBase64Url(r.sealed)),
        r.id,
      ).rejects.toThrow();
    }
  });

  it('a sealed name is 92 bytes whatever the label', async () => {
    const k = await vectorKey();
    for (const label of ['a', 'build server', 'é'.repeat(32), 'x'.repeat(64)]) {
      const s = await sealName(k, 'trm_01J0000000000000000000ABCD', label);
      expect(decodeBase64Url(s), label).toHaveLength(NAME_BYTES);
      expect(await openName(k, 'trm_01J0000000000000000000ABCD', s)).toBe(label);
    }
  });

  it('a name sealed for one resource does not open as another', async () => {
    const k = await vectorKey();
    const s = await sealName(k, 'trm_01J0000000000000000000AAAA', 'build');
    await expect(openName(k, 'trm_01J0000000000000000000BBBB', s)).rejects.toThrow();
  });

  it('the labels key is not extractable, in memory or out of the store', async () => {
    const k = await vectorKey();
    expect(k.extractable).toBe(false);
    await expect(crypto.subtle.exportKey('raw', k)).rejects.toThrow();
    const idb = new FakeIdb();
    const store = idbKeyStore(idb.asFactory());
    await store?.put('u_1 m_1', k);
    const back = await store?.get('u_1 m_1');
    expect(back?.extractable).toBe(false);
    await expect(crypto.subtle.exportKey('raw', back as CryptoKey)).rejects.toThrow();
  });
});

const MACHINE = 'm_0000000000001';
const TRM = 'trm_01J00000000000000000009T9V';
const APP = 'app_01J00000000000000000004XYZ';

// The engine's side of labels.key: seal K to the request's reply key.
async function sealReply(replyKey: string, docKey: string, plain: Uint8Array): Promise<string> {
  const s = crypto.subtle;
  const R = decodeBase64Url(replyKey);
  const eph = await s.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const E = new Uint8Array(await s.exportKey('raw', eph.publicKey));
  const pub = await s.importKey('raw', concat(R), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const z = await s.deriveBits({ name: 'ECDH', public: pub }, eph.privateKey, 256);
  const hk = await s.importKey('raw', z, 'HKDF', false, ['deriveBits']);
  const te = new TextEncoder();
  const okm = new Uint8Array(
    await s.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: concat(E, R),
        info: concat(te.encode(LABELS_KEY_INFO), new Uint8Array([0]), te.encode(docKey)),
      },
      hk,
      44 * 8,
    ),
  );
  const aes = await s.importKey('raw', okm.slice(0, 32), 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await s.encrypt({ name: 'AES-GCM', iv: okm.slice(32, 44) }, aes, concat(plain)));
  return encodeBase64Url(concat(E, ct));
}

function signaling(): Signaling & { emit: (m: OperationResult) => void } {
  const byKey = new Map<string, (m: OperationResult) => void>();
  return {
    ready: async () => {},
    onOpen: () => () => {},
    onOperation: (key: string, fn: (m: OperationResult) => void) => {
      byKey.set(key, fn);
      return () => byKey.delete(key);
    },
    emit: (m: OperationResult) => byKey.get(m.key)?.(m),
  } as unknown as Signaling & { emit: (m: OperationResult) => void };
}

function memoryStore(): KeyStore & { map: Map<string, CryptoKey> } {
  const map = new Map<string, CryptoKey>();
  return {
    map,
    get: async (s) => map.get(s) ?? null,
    put: async (s, k) => {
      map.set(s, k);
    },
    delete: async (s) => {
      map.delete(s);
    },
  };
}

type Answer = 'key' | 'outdated' | 'fail';

// A machine at control version 8 (or older, answering engine_outdated through the CP), whose
// operations are captured as the bytes the control plane would see.
function machine(raw: Uint8Array, answer: { now: Answer } = { now: 'key' }) {
  const sig = signaling();
  const sent: string[] = [];
  const asked = vi.fn();
  const createOperation = vi.fn(async (_m: string, request: string) => {
    sent.push(request);
    const doc = JSON.parse(new TextDecoder().decode(decodeBase64Url(request))) as OperationDoc;
    if (doc.kind === 'labels.key') {
      asked();
      if (answer.now === 'outdated')
        throw new ProblemError({
          type: 'about:blank',
          title: 'This machine runs an older Lem Engine.',
          status: 409,
          code: 'engine_outdated',
        });
      if (answer.now === 'fail')
        throw new ProblemError({
          type: 'about:blank',
          title: 'Unavailable',
          status: 503,
          code: 'unavailable',
        });
      const sealed = await sealReply(doc.args.reply_key, doc.key, raw);
      setTimeout(() =>
        sig.emit({ machine_id: MACHINE, key: doc.key, state: 'succeeded', sealed } as OperationResult),
      );
    } else {
      const target = doc.kind === 'terminal.create' ? { kind: 'terminal', id: TRM } : undefined;
      setTimeout(() =>
        sig.emit({ machine_id: MACHINE, key: doc.key, state: 'succeeded', target } as OperationResult),
      );
    }
    return { key: doc.key };
  });
  return { sig, sent, asked, api: { createOperation } as unknown as Pick<Api, 'createOperation'> };
}

const raw = crypto.getRandomValues(new Uint8Array(32));

function item(id: string, name: string): InventoryItem {
  return id.startsWith('trm_')
    ? ({
        ref: { kind: 'terminal', id },
        name,
        created_at: 0,
        updated_at: 0,
        state: 'running',
        attached: 0,
      } as unknown as InventoryItem)
    : ({
        ref: { kind: 'app', id },
        name,
        created_at: 0,
        updated_at: 0,
        upstream: { kind: 'loopback', port: 3000, family: 'v4' },
        published: true,
        reachability: 'reachable',
      } as unknown as InventoryItem);
}

async function v8List(key: Uint8Array): Promise<ResourceListResponse> {
  const k = await importLabelsKey(key);
  return {
    machine_id: MACHINE,
    state_id: 'AAAAAAAAAAAAAAAAAAAAAA',
    seq: 1,
    resources: [item(TRM, await sealName(k, TRM, 'build')), item(APP, await sealName(k, APP, 'docs'))],
    unknown: [],
  } as ResourceListResponse;
}

describe('Labels', () => {
  it('shows a marked placeholder without the key, then the names once it arrives, without a reload', async () => {
    const m = machine(raw);
    const store = memoryStore();
    const labels = new Labels({ api: m.api, signaling: m.sig, userId: 'u_1', store });
    const arrived = new Promise<string>((res) => labels.subscribe(res));
    const list = await v8List(raw);
    const first = await labels.reveal(MACHINE, list);
    expect(first.resources.map((r) => [r.label, r.unnamed])).toEqual([
      ['Terminal 9T9V', true],
      ['App 4XYZ', true],
    ]);
    // A second read while the key is on its way asks nothing more.
    await labels.reveal(MACHINE, list);
    expect(await arrived).toBe(MACHINE);
    expect(m.asked).toHaveBeenCalledTimes(1);
    const after = await labels.reveal(MACHINE, list);
    expect(after.resources.map((r) => [r.label, r.unnamed, r.name])).toEqual([
      ['build', undefined, undefined],
      ['docs', undefined, undefined],
    ]);
    expect(store.map.has(`u_1 ${MACHINE}`)).toBe(true);
  });

  it('another user in this browser never reads the key', async () => {
    const store = memoryStore();
    const m = machine(raw);
    await new Labels({ api: m.api, signaling: m.sig, userId: 'u_1', store }).key(MACHINE);
    const other = machine(raw, { now: 'fail' });
    const labels = new Labels({ api: other.api, signaling: other.sig, userId: 'u_2', store });
    const shown = await labels.reveal(MACHINE, await v8List(raw));
    expect(shown.resources.every((r) => r.unnamed === true)).toBe(true);
  });

  it('asks nothing of an offline machine, and backs off after a failure', async () => {
    const m = machine(raw, { now: 'fail' });
    let t = 0;
    let online = false;
    const labels = new Labels({ api: m.api, signaling: m.sig, userId: 'u_1', store: null, now: () => t });
    labels.setOnline(() => online);
    const list = await v8List(raw);
    await labels.reveal(MACHINE, list);
    expect(m.asked).not.toHaveBeenCalled();
    online = true;
    await labels.reveal(MACHINE, list);
    await vi.waitFor(() => expect(m.asked).toHaveBeenCalledTimes(1));
    const settle = () => new Promise((r) => setTimeout(r, 20));
    await settle();
    await labels.reveal(MACHINE, list);
    await settle();
    expect(m.asked).toHaveBeenCalledTimes(1);
    t += 60_000;
    await labels.reveal(MACHINE, list);
    await vi.waitFor(() => expect(m.asked).toHaveBeenCalledTimes(2));
  });

  it('a name that does not open shows the placeholder, and the key is asked for again once', async () => {
    const m = machine(raw);
    const store = memoryStore();
    store.map.set(`u_1 ${MACHINE}`, await importLabelsKey(crypto.getRandomValues(new Uint8Array(32))));
    const labels = new Labels({ api: m.api, signaling: m.sig, userId: 'u_1', store });
    const arrived = new Promise<string>((res) => labels.subscribe(res));
    const list = await v8List(raw);
    const shown = await labels.reveal(MACHINE, list);
    expect(shown.resources.every((r) => r.unnamed === true)).toBe(true);
    await arrived;
    expect((await labels.reveal(MACHINE, list)).resources.map((r) => r.label)).toEqual(['build', 'docs']);
    expect(m.asked).toHaveBeenCalledTimes(1);
  });

  it('an engine below 8 lists plain labels, shown as they are', async () => {
    const m = machine(raw);
    const labels = new Labels({ api: m.api, signaling: m.sig, userId: 'u_1', store: null });
    const list = {
      machine_id: MACHINE,
      state_id: 's_1',
      seq: 1,
      resources: [{ ...item(TRM, ''), name: undefined, label: 'build' }],
      unknown: [],
    } as ResourceListResponse;
    expect(await labels.reveal(MACHINE, list)).toBe(list);
    expect(m.asked).not.toHaveBeenCalled();
  });
});

const text = (b64: string) => new TextDecoder().decode(decodeBase64Url(b64));

describe('create and rename carry the label sealed', () => {
  const deps = (m: ReturnType<typeof machine>, labels: Labels, list: () => ResourceListResponse) => ({
    api: { ...m.api, resources: async () => list() } as unknown as Api,
    signaling: m.sig,
    labels,
    reloadMachine: async () => list(),
  });

  it('terminal.create: no label or cwd in the bytes sent, and the key opens them', async () => {
    const m = machine(raw);
    const labels = new Labels({ api: m.api, signaling: m.sig, userId: 'u_1', store: null });
    const list = () =>
      ({
        machine_id: MACHINE,
        state_id: 's_1',
        seq: 1,
        resources: [{ ...item(TRM, ''), name: undefined, label: 'secret-build' }],
        unknown: [],
      }) as ResourceListResponse;
    const doc = terminalCreate(MACHINE, 'secret-build');
    (doc.args as { cwd?: string }).cwd = '/home/someone/private-dir';
    const out = await createResource(deps(m, labels, list), MACHINE, doc);
    expect(out.kind).toBe('created');
    const op = m.sent.map(text).find((t) => t.includes('"terminal.create"')) ?? '';
    expect(op).not.toContain('secret-build');
    expect(op).not.toContain('private-dir');
    const sent = JSON.parse(op) as { key: string; args: { sealed: string; cols: number; rows: number } };
    expect(Object.keys(sent.args).sort()).toEqual(['cols', 'rows', 'sealed']);
    const k = await importLabelsKey(raw);
    expect(await openArgs(k, 'terminal.create', MACHINE, sent.key, sent.args.sealed)).toEqual({
      label: 'secret-build',
      cwd: '/home/someone/private-dir',
    });
  });

  it('app.create and a rename: sealed, and the schema accepts the sealed forms', async () => {
    const m = machine(raw);
    const labels = new Labels({ api: m.api, signaling: m.sig, userId: 'u_1', store: null });
    const k = await importLabelsKey(raw);
    const app = await labels.seal(MACHINE, appCreate(MACHINE, 'secret-docs', 3000, 'none', '::1'));
    expect(new TextDecoder().decode(encodeOperation(app))).not.toContain('secret-docs');
    if (app.kind !== 'app.create' || !('sealed' in app.args)) throw new Error('not sealed');
    expect(app.args).toMatchObject({ port: 3000, addr: '::1', listener_uid: 'none' });
    expect(await openArgs(k, 'app.create', MACHINE, app.key, app.args.sealed)).toEqual({
      label: 'secret-docs',
    });

    const list = () =>
      ({
        machine_id: MACHINE,
        state_id: 's_1',
        seq: 1,
        resources: [{ ...item(TRM, ''), name: undefined, label: 'renamed-secret' }],
        unknown: [],
      }) as ResourceListResponse;
    const out = await operate(
      deps(m, labels, list),
      MACHINE,
      resourceRename({ kind: 'terminal', id: TRM }, 'renamed-secret'),
    );
    expect(out).toEqual({ ok: true, fresh: true });
    const op = m.sent.map(text).find((t) => t.includes('"terminal.rename"')) ?? '';
    expect(op).not.toContain('renamed-secret');
    const sent = JSON.parse(op) as { key: string; args: { sealed: string } };
    expect(await openArgs(k, 'terminal.rename', TRM, sent.key, sent.args.sealed)).toEqual({
      label: 'renamed-secret',
    });
  });

  it('an engine below 8 (engine_outdated) gets the plain form', async () => {
    const m = machine(raw, { now: 'outdated' });
    const labels = new Labels({ api: m.api, signaling: m.sig, userId: 'u_1', store: null });
    const doc = resourceRename({ kind: 'app', id: APP }, 'docs');
    expect(await labels.seal(MACHINE, doc)).toBe(doc);
  });

  it('with a key held, a downgrade answer is never asked for: the label goes sealed', async () => {
    const m = machine(raw);
    const labels = new Labels({ api: m.api, signaling: m.sig, userId: 'u_1', store: null });
    await labels.key(MACHINE);
    const doc = await labels.seal(MACHINE, resourceRename({ kind: 'app', id: APP }, 'docs'));
    expect('sealed' in doc.args).toBe(true);
  });

  it('any other failure to get the key fails the create with a plain error, and sends no label', async () => {
    const m = machine(raw, { now: 'fail' });
    const labels = new Labels({ api: m.api, signaling: m.sig, userId: 'u_1', store: null });
    const out = await createResource(
      deps(m, labels, () => ({}) as ResourceListResponse),
      MACHINE,
      terminalCreate(MACHINE, 'secret-build'),
    );
    expect(out).toEqual({ kind: 'error', message: 'The name could not be sent to the machine: Unavailable' });
    expect(m.sent.map(text).some((t) => t.includes('terminal.create'))).toBe(false);
  });
});

describe('the key store', () => {
  it('keeps a key per user and machine in IndexedDB', async () => {
    const idb = new FakeIdb();
    const store = idbKeyStore(idb.asFactory());
    const k = await importLabelsKey(raw);
    await store?.put('u_1 m_1', k);
    expect(idb.value(LABELS_DB, 'keys', 'u_1 m_1')).toBe(k);
    expect(await store?.get('u_2 m_1')).toBeNull();
    await store?.delete('u_1 m_1');
    expect(await store?.get('u_1 m_1')).toBeNull();
  });
});

describe('the wire', () => {
  it('a resource list with sealed names decodes, and HttpApi opens it to placeholders without a key', async () => {
    const list = await v8List(raw);
    const decoded = decodeHttp('resource.list.response', JSON.stringify(list));
    expect(decoded.resources[0]?.name).toBe(list.resources[0]?.name);
    const { HttpApi } = await import('./client');
    const api = new HttpApi(
      async () =>
        new Response(JSON.stringify(list), { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    const got = await api.resources(MACHINE);
    expect(got.resources.map((r) => [r.label, r.unnamed])).toEqual([
      ['Terminal 9T9V', true],
      ['App 4XYZ', true],
    ]);
  });
});
