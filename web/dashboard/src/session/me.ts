// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import type { MeResponse } from '@/api/types';

// Labels and the host proof are computed over cp_origin, taken from this page's location: served
// from any other origin,
// the dashboard refuses to start rather than compute labels the frames will refuse.
export function assertOwnOrigin(me: MeResponse, cpOrigin: string): void {
  if (me.cp_origin !== cpOrigin) throw new Error('This dashboard is served from the wrong origin.');
}
