// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { expect, it } from 'vitest';
import type { AgentBar } from '@/api/types';
import { inView, otherView } from './agent-bar';

it('the switch and its key take a question over the terminal for the Agent view', () => {
  const seen = (layout: AgentBar['layout']) => [
    inView(layout, 'agent'),
    inView(layout, 'terminal'),
    otherView(layout),
  ];
  expect(seen('agent')).toEqual([true, false, 'terminal']);
  expect(seen('asking')).toEqual(seen('agent'));
  expect(seen('terminal')).toEqual([false, true, 'agent']);
  expect(seen('both')).toEqual([true, true, 'terminal']);
});
