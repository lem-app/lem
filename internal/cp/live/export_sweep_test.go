// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live

import "context"

func (h *Hub) SweepShares() { h.sweepShares(context.Background()) }
