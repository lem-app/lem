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
/**
 * The icon defaults, set once at the root. Icons are Phosphor
 * (@phosphor-icons/react), as on lem.gg, imported by name (`PlusIcon`), so
 * only the icons used are bundled.
 *
 * Weight follows lem.gg's rule, which keeps the drawn stroke near 1.3 to
 * 1.5 px at every size: bold at text and control sizes (up to 18 px; most
 * icons here are size-3.5 or size-4), regular at 20 to 24 px (size-5,
 * size-6: pass weight="regular"); lem.gg's light, from 28 px, has no use
 * here. The build keeps only these two weights (vite.config.ts), and eslint
 * refuses any other. Sizes come from the Tailwind size-* classes (or a
 * parent's [&_svg]:size-*), which override the 1em default.
 *
 * Every icon is decorative (aria-hidden): a control's name comes from its
 * text or aria-label, never from the icon.
 */
import { IconContext, type IconProps } from '@phosphor-icons/react';
import type { ReactNode } from 'react';

export const ICON_DEFAULTS: IconProps = { weight: 'bold', size: '1em', 'aria-hidden': true };

export function IconDefaults({ children }: { children: ReactNode }) {
  return <IconContext.Provider value={ICON_DEFAULTS}>{children}</IconContext.Provider>;
}
