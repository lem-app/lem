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
// The build keeps only the bold and regular weights (vite.config.ts), and eslint refuses any other.
// Every icon is decorative: a control's name comes from its text or aria-label.
import { IconContext, type IconProps } from '@phosphor-icons/react';
import type { ReactNode } from 'react';

export const ICON_DEFAULTS: IconProps = { weight: 'bold', size: '1em', 'aria-hidden': true };

export function IconDefaults({ children }: { children: ReactNode }) {
  return <IconContext.Provider value={ICON_DEFAULTS}>{children}</IconContext.Provider>;
}
