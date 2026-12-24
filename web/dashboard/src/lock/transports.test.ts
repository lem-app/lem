// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeAuthenticator } from '@/test-lock';
import { passkeys } from './keeper';
import { createdPasskey, getOptions } from './passkey';
import type { Passkey } from './statements';
import { keepTransports, keptTransports, madeHere } from './transports';

const id = Uint8Array.from({ length: 16 }, (_, i) => i);
const asked = (...only: Pick<Passkey, 'credentialId' | 'transports'>[]) =>
  getOptions('app.lem.test', new Uint8Array(32), only).allowCredentials;

async function made(said?: string[]): Promise<Passkey> {
  const user = { id: new Uint8Array(32), name: 'Lem', displayName: 'Lem' };
  const c = await new FakeAuthenticator().create({
    rp: { id: 'app.lem.test', name: 'Lem' },
    user,
  } as unknown as PublicKeyCredentialCreationOptions);
  const response = Object.assign(c.response, said === undefined ? {} : { getTransports: () => said });
  return createdPasskey({ ...c, response }, 1);
}

beforeEach(() => localStorage.clear());
afterEach(() => vi.unstubAllGlobals());

describe('how a passkey is reached', () => {
  it('is what the browser said when it made it, and nothing that Lem does not know', async () => {
    const { transports } = await made(['hybrid', 'internal', 'cable-v9']);
    expect(transports).toBe(48);
    expect(asked({ credentialId: id, transports })).toEqual([
      { type: 'public-key', id, transports: ['hybrid', 'internal'] },
    ]);
    for (const said of [undefined, []])
      expect(asked({ credentialId: id, transports: (await made(said)).transports })).toEqual([
        { type: 'public-key', id },
      ]);
  });

  it('is what this browser kept, under a lock whose history has no room for it', () => {
    const other = new Uint8Array(16).fill(9);
    keepTransports({ credentialId: id, transports: 48 } as Passkey);
    expect(asked({ credentialId: id }, { credentialId: other })).toEqual([
      { type: 'public-key', id, transports: ['hybrid', 'internal'] },
      { type: 'public-key', id: other },
    ]);
    // The history has the last word, also where it says that nobody knows.
    expect(asked({ credentialId: id, transports: 0 })).toEqual([{ type: 'public-key', id }]);
  });

  it('is kept for each passkey made here, whatever its lock has room for', async () => {
    const create = vi.fn(() =>
      Promise.resolve({ rawId: id.slice().buffer, response: { getTransports: () => ['internal'] } }),
    );
    vi.stubGlobal('navigator', { credentials: { create } });
    expect(madeHere(id)).toBe(false);
    await passkeys().create({} as PublicKeyCredentialCreationOptions);
    expect(madeHere(id)).toBe(true);
    expect(keptTransports(id)).toBe(32);
  });

  it('is left out where what was kept cannot be read', () => {
    for (const kept of ['{', '7', '[["AAECAwQFBgcICQoLDA0ODw","usb"]]']) {
      localStorage.setItem('lem.passkey-transports.v1', kept);
      expect(keptTransports(id)).toBe(0);
      expect(asked({ credentialId: id })).toEqual([{ type: 'public-key', id }]);
    }
  });

  it('names nobody where any passkey may answer', () => {
    expect(asked()).toEqual([]);
  });
});
