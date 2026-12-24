// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultName } from './passkey-kind';
import type { Passkey } from './statements';
import { transportBits } from './transports';

const APPLE = 'fbfc3007-154e-4ecc-8c0b-6e020557d7bd';
const CHROME = 'adce0002-35bc-c60a-648b-0b25f1f05503';
const EDGE = '771b48fd-d3d4-4f74-9232-fc157ab0507a';
const CHROMIUM = 'b5397666-4885-aa6b-cebf-e52262a439a2';
const HELLO = '08987058-cadc-4b81-b6e1-30de50dcbe96';
const NONE = '00000000-0000-0000-0000-000000000000';

const named = (
  aaguid: string,
  syncable: boolean,
  from: string | null,
  via: string[] = [],
  taken: string[] = [],
) =>
  defaultName(
    {
      aaguid: Uint8Array.from(Buffer.from(aaguid.replaceAll('-', ''), 'hex')),
      syncable,
      transports: transportBits(via),
    } as Passkey,
    { authenticatorAttachment: from },
    taken,
  );

describe('what a new passkey is called', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    [APPLE, true, 'platform', [], 'Apple Passwords'],
    [APPLE, true, 'cross-platform', ['hybrid', 'internal'], 'Apple Passwords'],
    [CHROME, false, 'platform', [], 'Mac · Chrome'],
    [CHROME, false, 'cross-platform', [], 'Chrome on a Mac'],
    [EDGE, false, 'platform', [], 'Mac · Edge'],
    [CHROMIUM, false, 'platform', [], 'Browser on a Mac'],
    [HELLO, false, 'platform', [], 'Windows PC'],
    [NONE, false, 'cross-platform', ['usb', 'nfc'], 'Security key'],
    [NONE, true, 'cross-platform', ['hybrid', 'usb'], 'Another device'],
    [NONE, true, 'cross-platform', [], 'Another device'],
    [NONE, false, 'platform', [], 'Passkey'],
    [NONE, true, null, [], 'Passkey'],
  ])('%s, syncs %s, made on %s by %j: %s', async (aaguid, syncable, from, via, name) => {
    expect(await named(aaguid, syncable, from, via)).toBe(name);
  });

  it('says Brave only of one that Brave keeps itself', async () => {
    vi.stubGlobal('navigator', { brave: { isBrave: async () => true } });
    expect(await named(CHROMIUM, false, 'platform')).toBe('Mac · Brave');
    // It syncs, so it is on the phone as well.
    expect(await named(APPLE, true, 'platform')).toBe('Apple Passwords');
    expect(await named(CHROMIUM, true, 'platform')).toBe('Passkey');
    expect(await named(CHROMIUM, false, 'cross-platform')).toBe('Browser on a Mac');
  });

  it('has a number where the name is taken', async () => {
    expect(await named(APPLE, true, 'platform', [], ['apple passwords'])).toBe('Apple Passwords 2');
  });
});
