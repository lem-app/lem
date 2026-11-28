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

import type { MeResponse } from '@/api/types';

/**
 * The labels (ADR-0003 §3) and the host proof (ADR-0002 §9) are computed
 * over cp_origin, which the dashboard takes from its own location. The
 * control plane says which origin it is; a dashboard served from any other
 * origin refuses to start rather than compute labels the frames will refuse.
 */
export function assertOwnOrigin(me: MeResponse, cpOrigin: string): void {
  if (me.cp_origin !== cpOrigin) throw new Error('This dashboard is served from the wrong origin.');
}
