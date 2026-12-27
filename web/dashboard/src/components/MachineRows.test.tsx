// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { MachineRows } from '@/components/MachineRows';
import { machine, renderSignedIn } from '@/test-utils';

afterEach(cleanup);

it('a machine that removed itself says so; one its owner removed does not', async () => {
  renderSignedIn(
    <MachineRows
      machines={[
        machine('m_1', 'build-vm', { status: 'revoked', online: false, removed_by: 'machine' }),
        machine('m_2', 'old-laptop', { status: 'revoked', online: false }),
      ]}
    />,
    { api: {} },
  );
  const rows = await screen.findAllByRole('listitem');
  expect(rows.map((r) => r.textContent?.includes('by itself'))).toEqual([true, false]);
});
