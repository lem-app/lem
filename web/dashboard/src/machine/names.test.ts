// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { decodeBase64Url, encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceState } from '@/api/types';
import { FakeIdb } from '@/test-idb';
import { fromHex, must, toHex } from '@/test-machine';
import {
  addWrap,
  docKey,
  dropWrap,
  encodeNames,
  encodeWraps,
  hasWrap,
  keyId,
  nameKey,
  nameKeyBytes,
  newAccountKey,
  openName,
  openNames,
  openWorkspace,
  placeholder,
  sealDoc,
  sealName,
  sealNames,
  sealWorkspace,
  standing,
  unlock,
  wrapFor,
  type Account,
  type DocKind,
  type HeldAccount,
  type HeldMachine,
  type MachineNames,
  type NameKind,
} from './names';
import { forgetAccounts, keepAccount, loadAccount, NAMES_DB } from './names-store';

interface Entry {
  machine_id: string;
  key_version: number;
  epoch: number;
  name_key_hex: string;
  pub_hex: string;
  name: string;
}
interface One {
  a_hex: string;
  generation: number;
  wraps_b64: string;
  names_b64: string;
}
interface Vectors {
  cp_origin: string;
  account: string;
  machines: {
    machine_id: string;
    key_version: number;
    epoch: number;
    km_hex: string;
    name_key_hex: string;
  }[];
  names: {
    id: string;
    machine: number;
    kind: NameKind;
    resource: string;
    name: string;
    nonce_hex: string;
    sealed_b64: string;
  }[];
  names_refused: {
    id: string;
    account: string;
    machine_id: string;
    key_version: number;
    epoch: number;
    kind: NameKind;
    resource: string;
    sealed_b64: string;
  }[];
  account_key: { a_hex: string; generation: number; id_hex: string };
  wraps: { nonces_hex: string[]; wraps_b64: string };
  wraps_refused: {
    id: string;
    account: string;
    machine: number;
    key_version: number;
    epoch: number;
    wraps_b64: string;
  }[];
  documents: {
    id: string;
    doc: DocKind;
    version: number;
    machines?: Entry[];
    workspace?: string;
    plaintext_hex: string;
    nonce_hex: string;
    blob_b64: string;
  }[];
  documents_refused: {
    id: string;
    account: string;
    doc: DocKind;
    seen_version: number;
    seen_sum_hex: string;
    blob_b64: string;
  }[];
  two_first_browsers: { winner: One; loser: One };
  rotated: One;
}

const v = JSON.parse(
  readFileSync(resolve(process.cwd(), '../../protocol/names-v1-vectors.json'), 'utf8'),
) as Vectors;

const acct: Account = { cpOrigin: v.cp_origin, id: v.account };
const { generation } = v.account_key;
const wraps = decodeBase64Url(v.wraps.wraps_b64);
const hkdfKey = (raw: Uint8Array) =>
  crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey', 'deriveBits']);
const machines: HeldMachine[] = await Promise.all(
  v.machines.map(async (m) => ({
    machineId: m.machine_id,
    keyVersion: m.key_version,
    epoch: m.epoch,
    // As openSecret gives it.
    km: await crypto.subtle.importKey('raw', fromHex(m.km_hex), 'HKDF', false, ['deriveKey']),
  })),
);
const [m0, m1] = [must(machines[0]), must(machines[1])];
const entry = (e: Entry): MachineNames => ({
  machineId: e.machine_id,
  keyVersion: e.key_version,
  epoch: e.epoch,
  nameKey: e.epoch === 0 ? null : fromHex(e.name_key_hex),
  pub: fromHex(e.pub_hex),
  name: e.name,
});
const docOf = (id: string) => must(v.documents.find((d) => d.id === id));
const entries = must(docOf('names-second').machines).map(entry);
const layout = JSON.parse(must(docOf('workspace').workspace)) as WorkspaceState;
const held = async (from: Uint8Array = wraps, m = m0, had: HeldAccount | null = null) =>
  must(await unlock(acct, m, from, had), 'an unlocked account');

async function machine(machineId: string, epoch = 1): Promise<HeldMachine> {
  const km = await crypto.subtle.importKey('raw', crypto.getRandomValues(new Uint8Array(32)), 'HKDF', false, [
    'deriveKey',
  ]);
  return { machineId, keyVersion: 1, epoch, km };
}

describe('sealed names (protocol/names-v1-vectors.json)', () => {
  it('derives each machine its key, and seals and opens as the engine does', async () => {
    for (const c of v.names) {
      const m = must(machines[c.machine]);
      const raw = await nameKeyBytes(acct, m);
      expect(toHex(raw)).toBe(must(v.machines[c.machine]).name_key_hex);
      const sealed = await sealName(
        await nameKey(raw, 'encrypt'),
        acct,
        m,
        c.kind,
        c.resource,
        c.name,
        fromHex(c.nonce_hex),
      );
      expect(sealed, c.id).toBe(c.sealed_b64);
      expect(await openName(await nameKey(raw), acct, m, c.kind, c.resource, c.sealed_b64), c.id).toBe(
        c.name,
      );
    }
  });

  it('refuses every refused name', async () => {
    const k = await nameKey(fromHex(must(v.machines[0]).name_key_hex));
    for (const c of v.names_refused) {
      const ref = { machineId: c.machine_id, keyVersion: c.key_version, epoch: c.epoch };
      const a = { ...acct, id: c.account };
      expect(await openName(k, a, ref, c.kind, c.resource, c.sealed_b64), c.id).toBeNull();
    }
  });

  it('seals no text that could pass for another', async () => {
    const k = await nameKey(new Uint8Array(32), 'encrypt');
    for (const bad of ['', 'x'.repeat(65), 'a#b', 'a\nb', '\u202eexe', 'a\u200bb', '\ud800'])
      await expect(sealName(k, acct, m0, 'app', 'app_1', bad), JSON.stringify(bad)).rejects.toThrow();
  });

  it('names what it cannot name', () => {
    expect(placeholder('machine', 'm_01JDX5Q0Z8K3M4N5P6R7SA1B2')).toBe('Machine · a1b2');
    expect(placeholder('terminal', 'trm_9XYZ')).toBe('Terminal · 9xyz');
    expect(placeholder('app', 'app_9XYZ')).toBe('App · 9xyz');
  });
});

describe('the account key (protocol/names-v1-vectors.json)', () => {
  it('has the id, wraps and documents the Go side makes', async () => {
    const raw = fromHex(v.account_key.a_hex);
    const hk = await hkdfKey(raw);
    const id = await keyId(acct, generation, hk);
    expect(toHex(id)).toBe(v.account_key.id_hex);
    const a = await crypto.subtle.importKey('raw', raw, 'AES-GCM', true, ['encrypt']);
    const mine = await Promise.all(
      machines.map((m, i) => wrapFor(acct, generation, id, a, m, fromHex(must(v.wraps.nonces_hex[i])))),
    );
    expect(encodeBase64Url(encodeWraps({ generation, id, wraps: mine.reverse() }))).toBe(v.wraps.wraps_b64);
    for (const d of v.documents) {
      const plain = fromHex(d.plaintext_hex);
      if (d.machines !== undefined)
        expect(toHex(encodeNames(d.machines.map(entry).reverse())), d.id).toBe(d.plaintext_hex);
      const k = await docKey(acct, generation, hk, d.doc);
      const blob = await sealDoc(k, acct, id, d.doc, d.version, plain, fromHex(d.nonce_hex));
      expect(encodeBase64Url(blob), d.id).toBe(d.blob_b64);
    }
  });

  it('opens everything through any one machine, with no key that can be exported', async () => {
    for (const m of machines) {
      const h = await held(wraps, m);
      expect(toHex(h.id)).toBe(v.account_key.id_hex);
      for (const k of [h.names, h.workspace, h.own.key]) expect(k.extractable).toBe(false);
      for (const d of v.documents) {
        const blob = decodeBase64Url(d.blob_b64);
        const got = d.doc === 'names' ? await openNames(h, blob) : await openWorkspace(h, blob);
        expect(got?.value, d.id).toEqual(d.machines?.map(entry) ?? JSON.parse(must(d.workspace)));
        expect(got?.held.seen[d.doc]?.version).toBe(d.version);
      }
    }
  });

  it('refuses every refused set of wraps', async () => {
    for (const c of v.wraps_refused) {
      const m = { ...must(machines[c.machine]), keyVersion: c.key_version, epoch: c.epoch };
      expect(
        await unlock({ ...acct, id: c.account }, m, decodeBase64Url(c.wraps_b64), null),
        c.id,
      ).toBeNull();
    }
  });

  it('refuses every refused document', async () => {
    const h = await held();
    for (const c of v.documents_refused) {
      const seen = c.seen_version === 0 ? null : { version: c.seen_version, sum: fromHex(c.seen_sum_hex) };
      const reader = { ...h, account: { ...acct, id: c.account }, seen: { names: seen, workspace: seen } };
      expect(await openNames(reader, decodeBase64Url(c.blob_b64)), c.id).toBeNull();
    }
  });

  it('refuses a layout that is not one, though sealed under the key', async () => {
    const h = await held();
    for (const bad of ['{"v":2}', '{"v":9}', '[]', '{"v":2,"v":2}', 'x']) {
      const blob = await sealDoc(h.workspace, acct, h.id, 'workspace', 1, new TextEncoder().encode(bad));
      expect(await openWorkspace(h, blob), bad).toBeNull();
    }
  });

  it('opens a document again, and none older once it saw a newer', async () => {
    const [first, second] = ['names-first', 'names-second'].map((x) => decodeBase64Url(docOf(x).blob_b64));
    const one = must(await openNames(await held(), must(first)));
    const two = must(await openNames(one.held, must(second)));
    expect(await openNames(two.held, must(second))).not.toBeNull();
    expect(await openNames(two.held, must(first))).toBeNull();
  });

  it('writes the next version of each document, padded to a step', async () => {
    const h = must(await openNames(await held(), decodeBase64Url(docOf('names-second').blob_b64))).held;
    const n = must(await sealNames(h, wraps, entries));
    expect(n.held.seen.names?.version).toBe(3);
    expect(n.blob.length).toBe(4096);
    expect((await openNames(h, n.blob))?.value).toEqual(entries);
    const w = must(await sealWorkspace(h, wraps, layout));
    expect(w.held.seen.workspace?.version).toBe(1);
    expect((await openWorkspace(h, w.blob))?.value).toEqual(layout);
    expect(await openNames(h, w.blob), 'the layout given as the names').toBeNull();
    const again = must(await sealNames(h, wraps, entries));
    expect(toHex(again.blob.slice(20, 32)), 'the same nonce twice').not.toBe(toHex(n.blob.slice(20, 32)));
  });
});

// The control plane's side of a document: it takes a write made against what it has, and no other.
class Stored {
  revision = 0;
  wraps: Uint8Array = new Uint8Array(0);
  names: Uint8Array = new Uint8Array(0);

  put(revision: number, w: Uint8Array, names: Uint8Array): boolean {
    if (revision !== this.revision) return false;
    this.revision++;
    this.wraps = w;
    this.names = names;
    return true;
  }
}

describe('one account key for every browser', () => {
  it('is the stored one when two first browsers each made one', async () => {
    const cp = new Stored();
    // Neither knows of the other; the second reached one machine only.
    const a = await newAccountKey(acct, [m0, m1], entries, layout);
    const b = await newAccountKey(acct, [m1], entries.slice(1), null);
    expect(b.workspace).toBeNull();
    expect(cp.put(0, a.wraps, a.names)).toBe(true);
    expect(cp.put(0, b.wraps, b.names)).toBe(false);
    const [one, two] = [await held(cp.wraps, m0), await held(cp.wraps, m1)];
    expect(toHex(one.id)).toBe(toHex(two.id));
    expect((await openNames(two, cp.names))?.value).toEqual(entries);
    expect((await openWorkspace(two, must(a.workspace)))?.value).toEqual(layout);
    expect(await openNames(two, b.names), 'what the loser made').toBeNull();
    expect(standing(two, b.wraps)).toBe('refused');
    expect(await unlock(acct, m1, b.wraps, two), 'the loser offered later').toBeNull();
  });

  it('is the same in the shared vectors', async () => {
    const { winner, loser } = v.two_first_browsers;
    const h = await held(decodeBase64Url(winner.wraps_b64), m1);
    expect(await openNames(h, decodeBase64Url(winner.names_b64))).not.toBeNull();
    expect(await openNames(h, decodeBase64Url(loser.names_b64))).toBeNull();
    expect(await unlock(acct, m0, decodeBase64Url(loser.wraps_b64), null), 'no wrap for it').toBeNull();
  });
});

describe('a machine met later gets its wrap from this browser', () => {
  it('added while the first is off: it alone then unlocks a new browser', async () => {
    const first = await newAccountKey(acct, [m0], entries.slice(0, 1), null);
    const h = await held(first.wraps, m0);
    // From here on nothing uses m0.
    const added = await machine('m_added');
    expect(hasWrap(first.wraps, added)).toBe(false);
    const next = must(await addWrap(h, first.wraps, added));
    expect(hasWrap(next, added) && hasWrap(next, m0)).toBe(true);
    const fresh = await held(next, added);
    expect((await openNames(fresh, first.names))?.value).toEqual(entries.slice(0, 1));
    // And that browser gives wraps in turn.
    expect(hasWrap(must(await addWrap(fresh, next, m1)), m1)).toBe(true);
  });

  it('the only machine lost its secret: its new one takes the place of the old', async () => {
    const first = await newAccountKey(acct, [m0], entries.slice(0, 1), null);
    const h = await held(first.wraps, m0);
    const again = await machine(m0.machineId, m0.epoch + 1);
    expect(await unlock(acct, again, first.wraps, null)).toBeNull();
    const next = must(await addWrap(h, first.wraps, again));
    expect(hasWrap(next, m0), 'the old secret').toBe(false);
    expect((await openNames(await held(next, again), first.names))?.value).toEqual(entries.slice(0, 1));
  });

  it('the last machine removed, another added after', async () => {
    const h = await held();
    const none = must(dropWrap(h, must(dropWrap(h, wraps, m0.machineId)), m1.machineId));
    expect(await unlock(acct, m0, none, null)).toBeNull();
    const added = await machine('m_added');
    const fresh = await held(must(await addWrap(h, none, added)), added);
    expect(toHex(fresh.id)).toBe(v.account_key.id_hex);
  });

  it('never as bytes script could read, but for the call that makes the wrap', async () => {
    const h = await held();
    const exported = vi.spyOn(crypto.subtle, 'exportKey');
    await addWrap(h, wraps, await machine('m_added'));
    expect(exported).not.toHaveBeenCalled();
    exported.mockRestore();
    await expect(crypto.subtle.exportKey('raw', h.own.key)).rejects.toThrow();
  });

  it("this browser's own wrap opens nothing as a machine's, nor for another account", async () => {
    const h = await held();
    const other = { ...h, account: { ...acct, id: 'u_other' } };
    expect(await addWrap(other, wraps, await machine('m_added'))).toBeNull();
    // Offered as m0's wrap in the set.
    const posed = encodeWraps({ generation, id: h.id, wraps: [{ ...m0, sealed: h.own.sealed }] });
    expect(await unlock(acct, { ...m0, km: h.own.key }, posed, null)).toBeNull();
  });
});

describe('a replaced account key', () => {
  const rotated = decodeBase64Url(v.rotated.wraps_b64);
  const rotatedNames = decodeBase64Url(v.rotated.names_b64);

  it('cannot be put back by a browser that still holds it', async () => {
    const old = await held();
    expect(standing(old, rotated)).toBe('replaced');
    expect(await addWrap(old, rotated, await machine('m_added'))).toBeNull();
    expect(dropWrap(old, rotated, m0.machineId)).toBeNull();
    expect(await sealNames(old, rotated, entries)).toBeNull();
    expect(await sealWorkspace(old, rotated, layout)).toBeNull();
    expect(await openNames(old, rotatedNames)).toBeNull();
  });

  it('gives way to the newer one, which takes no older set back', async () => {
    const old = await held();
    const now = await held(rotated, m1, old);
    expect(now.generation).toBe(2);
    expect(now.seen).toEqual({ names: null, workspace: null });
    expect((await openNames(now, rotatedNames))?.value).toEqual(entries);
    // The set of the old key, whose wraps are still good.
    expect(standing(now, wraps)).toBe('refused');
    expect(await unlock(acct, m0, wraps, now)).toBeNull();
    expect(await sealNames(now, wraps, entries)).toBeNull();
    expect(await addWrap(now, wraps, m0)).toBeNull();
  });

  it('a newer one said and not proved is not taken', async () => {
    const old = await held();
    const said = wraps.slice();
    said[3] = 9;
    expect(await unlock(acct, m0, said, old)).toBeNull();
    expect(standing(old, wraps)).toBe('current');
  });

  it('is replaced by a next key made here', async () => {
    const old = await held();
    const next = await newAccountKey(acct, [m0], entries, layout, { generation: 2, version: 8 });
    const now = await held(next.wraps, m0, old);
    expect((await openNames(now, next.names))?.held.seen.names?.version).toBe(8);
    expect(await unlock(acct, m1, next.wraps, old), 'a machine given no wrap').toBeNull();
  });
});

describe('what this browser keeps (names-store.ts)', () => {
  let idb: FakeIdb;
  beforeEach(() => {
    idb = new FakeIdb();
    vi.stubGlobal('indexedDB', idb.asFactory());
  });
  afterEach(() => vi.unstubAllGlobals());

  it('is there on the next page, and enough to give a machine its wrap', async () => {
    await keepAccount(await held());
    const h = must(await loadAccount(acct));
    expect(await openNames(h, decodeBase64Url(docOf('names-second').blob_b64))).not.toBeNull();
    expect(await addWrap(h, wraps, await machine('m_added'))).not.toBeNull();
  });

  it('goes at sign-out', async () => {
    await keepAccount(await held());
    await forgetAccounts();
    expect(idb.dbs.has(NAMES_DB)).toBe(false);
    expect(await loadAccount(acct)).toBeNull();
  });

  it('goes when another account signs in', async () => {
    await keepAccount(await held());
    expect(await loadAccount({ ...acct, id: 'u_other' })).toBeNull();
    expect(idb.value(NAMES_DB, 'accounts', acct.id)).toBeUndefined();
    expect(await loadAccount(acct)).toBeNull();
  });

  it('missing, broken or not allowed, is as if nothing was kept', async () => {
    expect(await loadAccount(acct)).toBeNull();
    await keepAccount({ ...(await held()), names: undefined as unknown as CryptoKey });
    expect(await loadAccount(acct)).toBeNull();
    vi.stubGlobal('indexedDB', {
      open: () => {
        throw new Error('denied');
      },
      deleteDatabase: () => {
        throw new Error('denied');
      },
    });
    await keepAccount(await held());
    expect(await loadAccount(acct)).toBeNull();
    await forgetAccounts();
    vi.stubGlobal('indexedDB', undefined);
    await keepAccount(await held());
    expect(await loadAccount(acct)).toBeNull();
    await forgetAccounts();
  });

  it('a tab that is behind takes back neither a version seen nor a newer key', async () => {
    const h = await held();
    const second = must(await openNames(h, decodeBase64Url(docOf('names-second').blob_b64))).held;
    await keepAccount(second);
    await keepAccount(h);
    expect((await loadAccount(acct))?.seen.names?.version).toBe(2);
    await keepAccount(await held(decodeBase64Url(v.rotated.wraps_b64)));
    await keepAccount(second);
    expect((await loadAccount(acct))?.generation).toBe(2);
  });
});
