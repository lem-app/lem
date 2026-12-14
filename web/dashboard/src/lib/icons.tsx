// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
// The build keeps only the bold and regular weights (vite.config.ts), and eslint refuses any other.
// Every icon is decorative: a control's name comes from its text or aria-label.
import { IconContext, type IconProps } from '@phosphor-icons/react';
import type { ReactNode } from 'react';

export const ICON_DEFAULTS: IconProps = { weight: 'bold', size: '1em', 'aria-hidden': true };

export function IconDefaults({ children }: { children: ReactNode }) {
  return <IconContext.Provider value={ICON_DEFAULTS}>{children}</IconContext.Provider>;
}
