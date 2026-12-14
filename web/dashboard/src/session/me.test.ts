// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { describe, expect, it } from 'vitest';
import type { MeResponse } from '@/api/types';
import { assertOwnOrigin } from './me';

const me = (cp_origin: string): MeResponse => ({
  user: { id: 'u_1', issuer: 'https://id.example', name: 'Ada' },
  tenant: { id: 't_1', name: 'Ada' },
  step_up_fresh: true,
  cp_origin,
});

describe('/v1/me origin check', () => {
  it('starts only when the CP names this origin', () => {
    expect(() => assertOwnOrigin(me('https://app.lem.test'), 'https://app.lem.test')).not.toThrow();
    expect(() => assertOwnOrigin(me('https://app.lem.gg'), 'https://app.lem.test')).toThrow(/wrong origin/);
  });
});
