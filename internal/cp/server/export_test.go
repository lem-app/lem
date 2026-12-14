// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package server

import "net/http"

// OnLabelRequest calls f with each label host's request as routing hands
// it on, after the label host's own rules applied.
func (c *Core) OnLabelRequest(f func(*http.Request)) { c.labelRequest.Store(&f) }
