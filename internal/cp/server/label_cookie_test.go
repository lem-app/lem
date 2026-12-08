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

package server_test

import (
	"net/http"
	"strings"
	"sync"
	"testing"

	"github.com/lem-app/lem/internal/cp/cptest"
)

// SECURE (ADR-0003 §8.3, ADR-0014 §4.3; OT-05, review S2-5): no label host
// (a, r or t) hands a Cookie header on to what serves it, whatever the
// edge passed, so nothing there can ever read one.
func TestLabelHostsDropCookie(t *testing.T) {
	h := cptest.New(t, func(s *cptest.Setup) {
		s.Config.OwnTabsEnabled = true
		s.Config.OriginSuffix = cptest.CrossSiteSuffix
	})
	var mu sync.Mutex
	seen := map[string]string{}
	h.Core.OnLabelRequest(func(r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		seen[r.Host] = strings.Join(r.Header.Values("Cookie"), "; ")
	})
	core := strings.Repeat("a", 20)
	for _, prefix := range []string{"a", "r", "t"} {
		host := prefix + core + "." + cptest.CrossSiteSuffix
		for _, path := range []string{"/", "/__lem/tab/me", "/__bb/term"} {
			h.Do(cptest.Request{Method: http.MethodGet, Path: path, Host: host,
				Header: http.Header{"Cookie": {"lem_session=x; __Host-lem=y"}, "Sec-Fetch-Site": {"same-origin"}}})
		}
		mu.Lock()
		got, reached := seen[host]
		mu.Unlock()
		if !reached {
			t.Fatalf("%s: the request never reached the label host's handler", host)
		}
		if got != "" {
			t.Fatalf("SECURE: OT-05: a %s host's handler saw Cookie %q", prefix, got)
		}
	}
}
