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
    expect(() => assertOwnOrigin(me('https://app.lem.gg'), 'https://app.lem.test'), '[secure]').toThrow(
      /wrong origin/,
    );
  });
});
