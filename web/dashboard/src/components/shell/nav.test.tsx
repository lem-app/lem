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

import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { WorkspaceCount, workspaceCount } from './nav';

afterEach(cleanup);

function badge(n: number): string | null {
  const { container } = render(<WorkspaceCount n={n} />);
  const text = container.textContent;
  cleanup();
  return text === '' ? null : text;
}

describe('the Workspaces badge', () => {
  it('counts workspaces, not panes or tabs', () => {
    // Tiled: one workspace holding four panes is 1; two workspaces, 2.
    const one = workspaceCount(4, 1);
    expect(one).toBe(1);
    expect(badge(one)).toBe('(1 workspace)');
    const two = workspaceCount(4, 2);
    expect(two).toBe(2);
    expect(badge(two)).toBe('(2 workspaces)');
    // Tabbed: the one Workspace, while a tab is open in it; none, no badge.
    expect(workspaceCount(4, null)).toBe(1);
    expect(badge(workspaceCount(0, null))).toBeNull();
  });
});
