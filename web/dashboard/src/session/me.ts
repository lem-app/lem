// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import type { MeResponse } from '@/api/types';

/**
 * The labels and the host proof are computed
 * over cp_origin, which the dashboard takes from its own location. The
 * control plane says which origin it is; a dashboard served from any other
 * origin refuses to start rather than compute labels the frames will refuse.
 */
export function assertOwnOrigin(me: MeResponse, cpOrigin: string): void {
  if (me.cp_origin !== cpOrigin) throw new Error('This dashboard is served from the wrong origin.');
}
