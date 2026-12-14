// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { describe, expect, it } from 'vitest';
import { strikeText } from './keys';

const shared = {
  label: 'media',
  machineAlias: 'nas',
  ref: { kind: 'app' as const, id: 'app_2' },
  guest: { shareId: 's', role: 'app.user' as const, ownerName: 'nas-owner', ownerId: 'u_2' },
};

describe('the focus guard’s notes', () => {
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
