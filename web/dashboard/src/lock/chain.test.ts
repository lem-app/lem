// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { readFileSync } from 'node:fs';
import { decodeBase64Url as bytes, encodeBase64Url as b64 } from '@lem/runtime/lem-protocol.js';
import { describe, expect, it, vi } from 'vitest';
import { compare, extend, newLock, openChain, type Chain } from './chain';
import { concat, LockError } from './codec';
import { apply, decodeState, genesisMessage, lockIdOf, verifyPass, type State } from './state';
import {
  decodeChange,
  decodeChangeWithPass,
  decodeFirst,
  decodePass,
  decodeTrustState,
  encodeState,
  head,
} from './statements';
import {
  checkMachine,
  delegate,
  delegationMessage,
  endorse,
  endorsementMessage,
  tabMessage,
  verifyEndorsement,
  type Delegation,
} from './vouch';
import { signProof, verifyBrowser } from './proof';

interface Case {
  id: string;
  do: string;
  state: string;
  now?: number;
  signed: string;
  want: string;
  after?: string;
}

interface VouchCase {
  id: string;
  do: 'endorsement' | 'tab';
  state: string;
  now: number;
  pass: string;
  fields: {
    cp_origin: string;
    account_id: string;
    machine_id: string;
    key_version: number;
    machine_key: string;
    resource?: string;
    action?: string;
    tab_key?: string;
    connection_id?: string;
    permit_hash?: string;
    host_fingerprint?: string;
    browser_fingerprint?: string;
  };
  vouch: string;
  blob: string;
  message?: string;
  sig?: string;
  want: string;
}

const corpus = JSON.parse(
  readFileSync(new URL('../../../../protocol/lock-corpus-v1.json', import.meta.url), 'utf8'),
) as {
  statements: { id: string; kind: string; want: string; engine_only?: boolean; encoding: string }[];
  states: Record<string, string>;
  cases: Case[];
  runs: { id: string; state: string; changes: string[]; head: string; want: string; after?: string }[];
  files: {
    id: string;
    do: 'start' | 'state';
    input: string;
    lock_id?: string;
    genesis?: string;
    changes?: string[];
    head?: string;
    want: string;
    after?: string;
  }[];
  vouches: VouchCase[];
};

async function refusal(f: () => unknown): Promise<string> {
  try {
    await f();
  } catch (e) {
    if (e instanceof LockError) return e.code;
    throw e;
  }
  return '';
}

function named<T extends { id: string }>(all: readonly T[], id: string): T {
  const c = all.find((x) => x.id === id);
  if (!c) throw new Error(`the corpus has no ${id}`);
  return c;
}

const stateOf = (name: string): Promise<State> => decodeState(bytes(corpus.states[name] ?? ''));

const DECODE: Record<string, (b: Uint8Array) => unknown> = {
  pass: decodePass,
  first: decodeFirst,
  change: decodeChange,
  state: decodeTrustState,
  'change-with-pass': decodeChangeWithPass,
};

describe('a lock as a machine sees it (protocol/lock-corpus-v1.json)', () => {
  it.each(corpus.statements.filter((c) => !c.engine_only).map((c) => [c.id, c] as const))(
    'decodes %s',
    async (_, c) => {
      expect(await refusal(() => DECODE[c.kind]?.(bytes(c.encoding)))).toBe(c.want);
    },
  );

  it('refuses a state with a passkey that is off its curve', async () => {
    const c = named(corpus.statements, 'change-key-off-curve');
    const state = encodeState(decodeChange(bytes(c.encoding)));
    expect(await refusal(() => decodeState(state))).toBe('public-key');
  });

  it.each(corpus.cases.map((c) => [c.id, c] as const))('%s', async (_, c) => {
    const s = await stateOf(c.state);
    if (c.do === 'pass') {
      expect(await refusal(() => verifyPass(s, bytes(c.signed), c.now ?? 0))).toBe(c.want);
      return;
    }
    let after = '';
    expect(await refusal(async () => (after = b64(encodeState(await apply(s, bytes(c.signed))))))).toBe(
      c.want,
    );
    expect(after).toBe(c.after ?? '');
  });

  it.each(corpus.runs.map((c) => [c.id, c] as const))('%s', async (_, c) => {
    const from = await heldAs(c.state);
    let end: Chain | undefined;
    const why = await refusal(async () => (end = await extend(from, c.changes.map(bytes))));
    // A browser is given no head to reach: it works out its own, and compares.
    if (end && c.want === 'head') expect(b64(end.heads.at(-1) ?? new Uint8Array())).not.toBe(c.head);
    else expect(why).toBe(c.want);
    if (c.after) {
      expect(end && b64(encodeState(end.state))).toBe(c.after);
      expect(b64(end?.heads.at(-1) ?? new Uint8Array())).toBe(c.head);
    }
    expect(from.changes).toEqual([]);
    expect(from.heads.length).toBe(1);
  });

  it.each(corpus.files.map((c) => [c.id, c] as const))('%s', async (_, c) => {
    let after: State | undefined;
    const why = await refusal(async () => {
      if (c.do === 'state') after = await decodeState(bytes(c.input));
      else after = (await openChain(bytes(c.lock_id ?? ''), history(c))).state;
    });
    if (after && c.want === 'head') expect(b64(await head(after))).not.toBe(c.head);
    else expect(why).toBe(c.want);
    if (c.after) expect(after && b64(encodeState(after))).toBe(c.after);
  });
});

const history = (c: (typeof corpus.files)[number]) => ({
  first: bytes(c.input),
  genesis: bytes(c.genesis ?? ''),
  changes: (c.changes ?? []).map(bytes),
});

describe('histories', () => {
  const later = named(corpus.files, 'start-later');
  const lockId = bytes(later.lock_id ?? '');
  const open = (n: number) =>
    openChain(lockId, { ...history(later), changes: history(later).changes.slice(0, n) });

  it('says where another stands beside ours', async () => {
    const [one, three] = [await open(1), await open(3)];
    expect(compare(three, await open(3))).toBe('same');
    expect(compare(three, one)).toBe('behind');
    expect(compare(one, three)).toBe('ahead');
    // What theirs lacks brings it to ours.
    const caught = await extend(one, three.changes.slice(one.heads.length - 1));
    expect(compare(three, caught)).toBe('same');
    expect(caught.changes).toEqual(three.changes);
  });

  it('tells a branch from a machine that is behind, however long each is', async () => {
    const off = await openChain(lockId, history(named(corpus.files, 'start-up-to-lock-off')));
    expect(compare(await open(1), off)).toBe('fork');
    expect(compare(await open(3), off)).toBe('fork');
    expect(compare(off, await open(3))).toBe('fork');
    expect(compare(await open(0), off)).toBe('ahead');
  });

  it('compares nothing across locks', async () => {
    const ours = await open(0);
    const theirs = { ...ours, state: { ...ours.state, lockId: new Uint8Array(32).fill(1) } };
    expect(await refusal(() => compare(ours, theirs))).toBe('other-lock');
  });

  it('makes a lock whose ID only its own first state fits', async () => {
    const [a, b] = [await newLock(), await newLock()];
    expect(a.lockId.length).toBe(32);
    expect(a.lockId).not.toEqual(b.lockId);
    const first = bytes('Zmlyc3Q');
    const made = await a.genesis(first);
    expect(await refusal(() => a.genesis(first))).toBe('genesis');
    expect(made.length).toBe(129);
    expect(await lockIdOf(made.subarray(0, 65))).toEqual(a.lockId);
    expect(await verifyBrowser(made.subarray(0, 65), await genesisMessage(first), made.subarray(65))).toBe(
      true,
    );
    expect(await verifyBrowser(made.subarray(0, 65), await genesisMessage(a.lockId), made.subarray(65))).toBe(
      false,
    );
  });

  it('makes that key so that nothing can take it out', async () => {
    const made = vi.spyOn(crypto.subtle, 'generateKey');
    await newLock();
    const pair = (await made.mock.results[0]?.value) as CryptoKeyPair;
    made.mockRestore();
    expect(pair.privateKey.extractable).toBe(false);
  });

  it('keeps what it verified when the caller uses its buffers again', async () => {
    const h = history(later);
    const chain = await openChain(lockId, h);
    const was = [b64(encodeState(chain.state)), chain.first, chain.genesis, ...chain.changes].map(String);
    for (const b of [h.first, h.genesis, ...h.changes]) b.fill(0);
    expect([b64(encodeState(chain.state)), chain.first, chain.genesis, ...chain.changes].map(String)).toEqual(
      was,
    );
    const stored = bytes(corpus.states.base ?? '');
    const s = await decodeState(stored);
    stored.fill(0);
    expect(b64(encodeState(s))).toBe(corpus.states.base);
    const c = named(corpus.vouches, 'endorsement-valid');
    const shown = bytes(c.pass);
    const pass = await verifyPass(s, shown, c.now);
    const key = b64(pass.browserKey);
    shown.fill(0);
    expect(b64(pass.browserKey)).toBe(key);
  });

  it('takes a clock that is no number for one that refuses', async () => {
    const c = named(corpus.vouches, 'endorsement-valid');
    const s = await stateOf(c.state);
    expect(await refusal(() => verifyPass(s, bytes(c.pass), NaN))).toBe('issued-ahead');
    expect(await refusal(() => verifyPass(s, bytes(c.pass), Infinity))).toBe('expired');
  });

  it('takes no signature of another length, whatever WebCrypto says', async () => {
    const verify = vi.spyOn(crypto.subtle, 'verify').mockResolvedValue(true);
    const key = bytes(named(corpus.vouches, 'tab-valid').fields.tab_key ?? '');
    const said = [];
    for (const n of [63, 64, 65]) said.push(await verifyBrowser(key, new Uint8Array(1), new Uint8Array(n)));
    verify.mockRestore();
    expect(said).toEqual([false, true, false]);
  });
});

const delegation = (c: VouchCase): Delegation => ({
  cpOrigin: c.fields.cp_origin,
  accountId: c.fields.account_id,
  machineId: c.fields.machine_id,
  keyVersion: c.fields.key_version,
  machineKey: bytes(c.fields.machine_key),
  resource: c.fields.resource ?? '',
  action: c.fields.action ?? '',
  tabKey: bytes(c.fields.tab_key ?? ''),
});

const connection = (c: VouchCase) => ({
  connectionId: c.fields.connection_id ?? '',
  permitHash: bytes(c.fields.permit_hash ?? ''),
  hostFingerprint: bytes(c.fields.host_fingerprint ?? ''),
  browserFingerprint: bytes(c.fields.browser_fingerprint ?? ''),
});

const heldAs = async (name: string): Promise<Chain> => {
  const s = await stateOf(name);
  return {
    first: new Uint8Array(),
    genesis: new Uint8Array(),
    changes: [],
    state: s,
    heads: [await head(s)],
  };
};

describe('vouching', () => {
  const endorsements = corpus.vouches.filter((c) => c.do === 'endorsement');
  const tabs = corpus.vouches.filter((c) => c.do === 'tab');
  const good = named(endorsements, 'endorsement-valid');
  const tab = named(tabs, 'tab-valid');

  it.each(endorsements.map((c) => [c.id, c] as const))('%s', async (_, c) => {
    const s = await heldAs(c.state);
    const [m, pass] = [delegation(c), bytes(c.pass)];
    if (c.want !== 'binding') expect(b64(await endorsementMessage(m, pass))).toBe(c.vouch);
    expect(await refusal(() => verifyEndorsement(s, bytes(c.blob), m, c.now))).toBe(c.want);
  });

  it.each(tabs.map((c) => [c.id, c] as const))('%s: the messages', async (_, c) => {
    const [d, pass] = [delegation(c), bytes(c.pass)];
    if (c.want === 'binding') {
      expect(await refusal(() => tabMessage(d, pass, connection(c)))).toBe('binding');
      return;
    }
    expect(b64(await delegationMessage(d, pass))).toBe(c.vouch);
    expect(b64(await tabMessage(d, pass, connection(c)))).toBe(c.message);
  });

  it('refuses an endorsement for another account, one too long, and a tab key of another form', async () => {
    const s = await heldAs('base');
    const m = delegation(good);
    const other = { ...m, accountId: 'u_other' };
    expect(await refusal(() => verifyEndorsement(s, bytes(good.blob), other, good.now))).toBe('not-endorsed');
    const long = concat(bytes(good.blob), new Uint8Array(23200));
    expect(await refusal(() => verifyEndorsement(s, long, m, good.now))).toBe('size');
    const d = delegation(tab);
    for (const tabKey of [d.tabKey.subarray(0, 64), Uint8Array.of(5, ...d.tabKey.subarray(1))])
      expect(await refusal(() => delegationMessage({ ...d, tabKey }, bytes(tab.pass)))).toBe('browser-key');
  });

  it('signs what a machine and another browser check', async () => {
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
    const pub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
    const pass = bytes(tab.pass);
    const d = delegation(tab);
    // The corpus's blob, with this key's signature in the place of its own.
    const e = await endorse(pair.privateKey, d, pass);
    expect(e.subarray(0, -64)).toEqual(bytes(good.blob).subarray(0, -64));
    expect(await verifyBrowser(pub, await endorsementMessage(d, pass), e.subarray(-64))).toBe(true);
    const t = await delegate(pair.privateKey, d, pass);
    expect(t.subarray(0, -64)).toEqual(bytes(tab.blob).subarray(0, -64));
    expect(await verifyBrowser(pub, await delegationMessage(d, pass), t.subarray(-64))).toBe(true);
    const sig = await signProof(pair.privateKey, await tabMessage(d, pass, connection(tab)));
    expect(await verifyBrowser(pub, bytes(tab.message ?? ''), sig)).toBe(true);
  });

  it('knows a machine by its pin, or by an endorsement of a newer key', async () => {
    const s = await heldAs('base');
    const m = delegation(good);
    const blob = bytes(good.blob);
    const check = (pin: { machineKey: Uint8Array; keyVersion: number } | null, e: Uint8Array | null) =>
      refusal(() => checkMachine(s, m, pin, e, good.now));
    const old = new Uint8Array(32).fill(9);
    expect(await check(m, null)).toBe('');
    expect(await check(null, blob)).toBe('');
    expect(await check(null, null)).toBe('not-endorsed');
    expect(await check({ machineKey: old, keyVersion: 1 }, blob)).toBe('');
    expect(await check({ machineKey: old, keyVersion: 1 }, null)).toBe('not-endorsed');
    // An endorsement counts for what it is, not for being there.
    const over = bytes(good.blob);
    const later = good.now + 30 * 24 * 60 * 60;
    expect(await refusal(() => checkMachine(s, m, null, over, later))).toBe('not-endorsed');
    const another = { ...m, machineKey: bytes(tab.fields.machine_key).slice(), machineId: 'm_other' };
    expect(await refusal(() => checkMachine(s, another, null, blob, good.now))).toBe('not-endorsed');
    // Another key under the same number, or a number that went back.
    expect(await check({ machineKey: old, keyVersion: 2 }, blob)).toBe('machine-key');
    expect(await check({ machineKey: m.machineKey, keyVersion: 3 }, blob)).toBe('machine-key');
  });
});
