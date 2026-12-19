// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { describe, expect, it } from 'vitest';
import type { MeResponse } from '@/api/types';
import { agentViewOn } from './app-context';

const me: MeResponse = {
  user: { id: 'u_1', issuer: 'https://id.example', name: 'Ada' },
  tenant: { id: 't_1', name: 'Personal' },
  step_up_fresh: true,
  cp_origin: 'https://app.lem.test',
};

describe('agentViewOn', () => {
  it('is on only when the control plane says true', () => {
    expect(agentViewOn(me)).toBe(false);
    expect(agentViewOn({ ...me, agent_view: false })).toBe(false);
    expect(agentViewOn({ ...me, agent_view: 'true' } as unknown as MeResponse)).toBe(false);
    expect(agentViewOn({ ...me, agent_view: true })).toBe(true);
  });
});
