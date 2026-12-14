// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package server

import "net/http"

// f sees each request after the label host's own rules applied.
func (c *Core) OnLabelRequest(f func(*http.Request)) { c.labelRequest.Store(&f) }
