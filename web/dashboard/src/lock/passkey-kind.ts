// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { nextName } from '@/lib/names';
import type { Created } from './passkey';
import type { Passkey } from './statements';
import { transportBits } from './transports';

// Who keeps a passkey, by the ID its maker gives itself. A label that the browser reported and nothing
// proves: one that is not here, or is all zeros, is simply a passkey.
const KEEPERS: Readonly<Record<string, string>> = {
  'fbfc3007-154e-4ecc-8c0b-6e020557d7bd': 'Apple Passwords',
  'dd4ec289-e01d-41c9-bb89-70fa845d4bf2': 'Apple Passwords',
  'ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4': 'Google Password Manager',
  'adce0002-35bc-c60a-648b-0b25f1f05503': 'Chrome on a Mac',
  // Every build of Chromium but Google's and Microsoft's own, such as Brave.
  'b5397666-4885-aa6b-cebf-e52262a439a2': 'Browser on a Mac',
  '771b48fd-d3d4-4f74-9232-fc157ab0507a': 'Edge on a Mac',
  'd3452668-01fd-4c12-926c-83a4204853aa': 'Microsoft Password Manager',
  '08987058-cadc-4b81-b6e1-30de50dcbe96': 'Windows Hello',
  '9ddd1817-af5a-4672-a2b9-3e3dd95000a9': 'Windows Hello',
  '6028b017-b1d4-4c02-b4b3-afcdafc96bb2': 'Windows Hello',
  'bada5566-a7aa-401f-bd96-45619a55120d': '1Password',
  'd548826e-79b4-db40-a3d8-11116f7e8349': 'Bitwarden',
  '531126d6-e717-415c-9320-3d9aa6981239': 'Dashlane',
  '50726f74-6f6e-5061-7373-50726f746f6e': 'Proton Pass',
  'fdb141b2-5d84-443e-8a35-4698c205a502': 'KeePassXC',
  '53414d53-554e-4700-0000-000000000000': 'Samsung Pass',
};

// These keep it in one browser's profile or one computer, where no phone or other browser reaches it.
const STAY: readonly string[] = ['Chrome on a Mac', 'Browser on a Mac', 'Edge on a Mac', 'Windows Hello'];

export const UNKNOWN = 'Passkey';

export function knownKeeper(p: Pick<Passkey, 'aaguid'>): string | undefined {
  const hex = Array.from(p.aaguid, (b) => b.toString(16).padStart(2, '0')).join('');
  return KEEPERS[hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5')];
}

export const keeperName = (p: Pick<Passkey, 'aaguid'>): string => knownKeeper(p) ?? UNKNOWN;

export const staysPut = (p: Pick<Passkey, 'aaguid' | 'syncable'>): boolean =>
  !p.syncable && STAY.includes(keeperName(p));

export const addedOn = (p: Pick<Passkey, 'addedAt'>): string =>
  new Date(p.addedAt * 1000).toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });

// With the time: two passkeys of one day are told apart by it, in the password manager too.
export const addedAt = (p: Pick<Passkey, 'addedAt'>): string =>
  new Date(p.addedAt * 1000).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export const called = (p: Pick<Passkey, 'aaguid'> & { name: string }): string => p.name || keeperName(p);

const ON_THE_MAC: Readonly<Record<string, string>> = {
  'Chrome on a Mac': 'Mac · Chrome',
  'Edge on a Mac': 'Mac · Edge',
};
const WIRED = transportBits(['usb', 'nfc', 'ble']);
const HYBRID = transportBits(['hybrid']);

// Only what a page can know. A passkey that syncs is one on every device, so it is never called after one,
// and no browser says which computer it runs on.
function baseName(p: Passkey, here: boolean, brave: boolean): string {
  const keeper = keeperName(p);
  if (keeper !== UNKNOWN && !STAY.includes(keeper)) return keeper;
  if (STAY.includes(keeper) && !p.syncable) {
    if (keeper === 'Windows Hello') return 'Windows PC';
    if (!here) return keeper;
    return ON_THE_MAC[keeper] ?? (brave ? 'Mac · Brave' : keeper);
  }
  if (here) return UNKNOWN;
  const by = p.transports ?? 0;
  return (by & WIRED) !== 0 && (by & HYBRID) === 0 ? 'Security key' : 'Another device';
}

async function isBrave(): Promise<boolean> {
  const { brave } = navigator as { brave?: { isBrave?: () => Promise<boolean> } };
  try {
    return (await brave?.isBrave?.()) === true;
  } catch {
    return false;
  }
}

// What a passkey just made is called unless the person says otherwise.
export async function defaultName(
  p: Passkey,
  made: Pick<Created, 'authenticatorAttachment'>,
  taken: readonly string[],
): Promise<string> {
  const from = made.authenticatorAttachment;
  // A browser that does not say where it was made leaves nothing to say of another device.
  const here = from !== 'cross-platform';
  return nextName(baseName(p, here, from === 'platform' && (await isBrave())), taken);
}
