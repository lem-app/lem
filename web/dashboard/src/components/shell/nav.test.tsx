// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { WorkspaceCount } from './nav';

afterEach(cleanup);

function badge(n: number): string | null {
  const { container } = render(<WorkspaceCount n={n} />);
  const text = container.textContent;
  cleanup();
  return text === '' ? null : text;
}

describe('the Workspaces badge', () => {
  it('counts workspaces; none, no badge', () => {
    expect(badge(1)).toBe('(1 workspace)');
    expect(badge(2)).toBe('(2 workspaces)');
    expect(badge(0)).toBeNull();
  });
});
