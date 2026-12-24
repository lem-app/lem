// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { afterEach, describe, expect, it, vi } from 'vitest';
import { memoryStorage } from '@/test-lock';
import { allMade, dropMade, madeFor, noteMade, othersMade } from './made';
import { readNote, writeNote } from './news';
import {
  flagOf,
  hasAnswered,
  keepAnswer,
  keepOffAt,
  knewAny,
  knowsOther,
  offAt,
  setFlag,
  signOuts,
} from './store';
import { keepTransports, keptTransports } from './transports';

const ID = new Uint8Array(16).fill(7);
const refused = () => {
  throw new DOMException('no', 'SecurityError');
};

afterEach(() => vi.unstubAllGlobals());

/** All of it is there, and the browser closes it to the page. */
function closed(): void {
  const storage = memoryStorage();
  vi.stubGlobal('localStorage', storage);
  setFlag('u_1', 'on');
  setFlag('u_2', 'on');
  keepAnswer('u_1', 'here', ID);
  keepOffAt(ID, 5);
  writeNote('u_1', 'x');
  noteMade('u_1', 'p', { lockId: 'l', machines: [] });
  keepTransports({ credentialId: ID, transports: 48 });
  vi.stubGlobal(
    'localStorage',
    new Proxy(storage, { get: refused, ownKeys: refused, getOwnPropertyDescriptor: refused }),
  );
}

describe('a storage that is closed to the page', () => {
  it('has no lock, no date, no news and no way to reach a passkey', () => {
    closed();
    expect([flagOf('u_1'), offAt(ID), readNote('u_1')]).toEqual([null, null, null]);
    expect([knewAny(), knowsOther('u_1'), othersMade('u_1')]).toEqual([false, false, false]);
    expect([keptTransports(ID), allMade('u_1'), signOuts()]).toEqual([0, [], '0']);
  });

  it('has every offer answered, for one that cannot be sent away is worse than none', () => {
    closed();
    expect(hasAnswered('u_1', 'second', ID)).toBe(true);
  });

  it('never has a flag taken for written, nor the note of a passkey for absent or gone', () => {
    closed();
    for (const fn of [
      () => setFlag('u_1', 'over'),
      () => setFlag('u_1', null),
      () => madeFor('u_1', 'p'),
      () => dropMade('u_1', 'p'),
    ])
      expect(fn).toThrow('no');
  });

  it('takes what may be lost without a word', () => {
    closed();
    expect(writeNote('u_1', 'y')).toBe(false);
    for (const fn of [
      () => keepOffAt(ID, 6),
      () => keepAnswer('u_1', 'here', ID),
      () => keepTransports({ credentialId: ID, transports: 48 }),
    ])
      expect(fn).not.toThrow();
  });
});
