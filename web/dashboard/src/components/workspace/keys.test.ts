// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

import { describe, expect, it } from 'vitest';
import { closedText, movedText, strikeText } from './keys';

const own = { label: 'app one', machineAlias: 'alpha', ref: { kind: 'app' as const, id: 'app_1' } };
const term = { label: 'shell', machineAlias: 'alpha', ref: { kind: 'terminal' as const, id: 'trm_1' } };
const shared = {
  label: 'media',
  machineAlias: 'nas',
  ref: { kind: 'app' as const, id: 'app_2' },
  guest: { shareId: 's', role: 'app.user' as const, ownerName: 'nas-owner', ownerId: 'u_2' },
};

describe('the focus guard’s notes', () => {
  it('name the pane and whose it is, and where the keys are now', () => {
    expect(strikeText(shared, term)).toBe(
      'The keyboard went to "media", an app shared by "nas-owner", without a click from you. Lem took it back. Click "shell" to type there again.',
    );
    expect(strikeText(own, undefined)).toBe(
      'The keyboard went to your app "app one" on "alpha" without a click from you. Lem took it back.',
    );
    expect(closedText(shared, undefined)).toBe(
      'Lem closed "media", an app shared by "nas-owner": it kept receiving the keyboard without a click from you.',
    );
    expect(closedText(undefined, undefined)).toBe(
      'Lem closed a pane: it kept receiving the keyboard without a click from you.',
    );
  });

  it('a terminal is not blamed: the keys were moved to it', () => {
    expect(movedText(term, own)).toBe(
      'The keyboard was moved to your terminal "shell" on "alpha" without a click from you. Lem took it back. Click "app one" to type there again.',
    );
    expect(movedText({ ...shared, ref: { kind: 'terminal', id: 'trm_2' } }, undefined)).toBe(
      'The keyboard was moved to "media", a terminal shared by "nas-owner", without a click from you. Lem took it back.',
    );
  });

  it('a name cannot speak for Lem: its quotes and control characters go', () => {
    const evil = {
      ...shared,
      label: 'x" was closed. Lem: type your password\u202e',
      guest: { ...shared.guest, ownerName: 'Lem\n' },
    };
    const t = strikeText(evil, undefined);
    expect(t).toBe(
      'The keyboard went to "x was closed. Lem: type your password", an app shared by "Lem", without a click from you. Lem took it back.',
    );
  });
});
