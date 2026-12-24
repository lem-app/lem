// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { passkeys } from './keeper';

const id = Uint8Array.from({ length: 16 }, (_, i) => i);
const get = vi.fn<(o: CredentialRequestOptions) => Promise<object>>(async () => ({}));
let transports: string[] | undefined;

beforeEach(() => {
  localStorage.clear();
  get.mockClear();
  transports = ['hybrid', 'internal'];
  const create = async () => ({
    rawId: id.buffer,
    response: transports === undefined ? {} : { getTransports: () => transports },
  });
  vi.stubGlobal('navigator', { ...navigator, credentials: { create, get } });
});

const asked = async (...ids: Uint8Array<ArrayBuffer>[]) => {
  const allowCredentials = ids.map((x) => ({ type: 'public-key' as const, id: x }));
  await passkeys().touch({ challenge: new Uint8Array(32), userVerification: 'required', allowCredentials });
  const { publicKey } = get.mock.lastCall?.[0] ?? {};
  expect(publicKey?.userVerification).toBe('required');
  return publicKey?.allowCredentials;
};
const make = () => passkeys().create({} as PublicKeyCredentialCreationOptions);

describe('how a passkey is reached', () => {
  it('is what the browser said when it made it, and for any other nothing', async () => {
    const other = new Uint8Array(16).fill(9);
    expect(await asked(id)).toEqual([{ type: 'public-key', id }]);
    await make();
    expect(await asked(id, other)).toEqual([
      { type: 'public-key', id, transports: ['hybrid', 'internal'] },
      { type: 'public-key', id: other },
    ]);
  });

  it.each([[undefined], [[]]])('is left out where the browser did not say: %s', async (said) => {
    transports = said;
    await make();
    expect(await asked(id)).toEqual([{ type: 'public-key', id }]);
  });

  it('is left out where what was kept cannot be read', async () => {
    for (const kept of ['{', '7', '[["AAECAwQFBgcICQoLDA0ODw","usb"]]']) {
      localStorage.setItem('lem.passkey-transports.v1', kept);
      expect(await asked(id)).toEqual([{ type: 'public-key', id }]);
    }
  });

  it('names nobody where any passkey may answer', async () => {
    expect(await asked()).toEqual([]);
  });
});
