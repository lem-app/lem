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

package main

import (
	"os/exec"
	"strings"
	"testing"
)

// skipIfTmuxMangesTabs skips a test of share code that splits tmux format
// output on tabs, when the tmux client this process would run turns those
// tabs into "_". tmux 3.3a does that whenever the client has no UTF-8
// locale (LANG/LC_* unset or not UTF-8, no -u, TMUX unset), as in the
// scripts/go-test.sh container. The share code is wrong there, not the
// test: it is an upstream bug, recorded in docs/fork/UPSTREAM.md ("Known
// upstream bugs"). The test runs wherever tmux keeps the tab.
func skipIfTmuxMangesTabs(t *testing.T, tmux func(args ...string) *exec.Cmd) {
	t.Helper()
	out, err := tmux("display-message", "-p", "a\tb").Output()
	if err != nil {
		t.Fatalf("tmux display-message: %v", err)
	}
	if strings.TrimSpace(string(out)) == "a_b" {
		t.Skip("upstream bug: this tmux prints tabs in format output as _ without a UTF-8 locale, " +
			"and the share code splits on tabs (docs/fork/UPSTREAM.md, Known upstream bugs)")
	}
}
