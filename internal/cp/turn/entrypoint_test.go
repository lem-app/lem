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

package turn_test

import (
	"os"
	"os/exec"
	"strings"
	"testing"
)

// The TURN instance's coturn entrypoint and total-quota (PR #250 review
// S3-4). With two relay handles per person (ADR-0015 §8.4) one person
// holds up to 2 x user-quota = 32 allocations, so total-quota should be at
// least 96 for one person never to deny the rest. A self-hosted
// configuration from before, at 48-95, still starts (the quota is the
// operator's, and refusing it would take relay away on an update), with a
// warning that says what to set; below 48 or above 840 it is refused as
// before. The entrypoint is run as far as its quota check: the secret it
// reads next is absent here, so it stops there.
func TestEntrypointTotalQuota(t *testing.T) {
	sh, err := exec.LookPath("sh")
	if err != nil {
		t.Skip("no sh")
	}
	if _, err := os.Stat("/run/secrets/turn-secret"); err == nil {
		t.Skip("a TURN secret is installed here")
	}
	run := func(total string) string {
		t.Helper()
		cmd := exec.Command(sh, "../../../deploy/turn/coturn-entrypoint.sh", "/nonexistent/turnserver.conf")
		cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "LEM_TURN_REALM=turn.lem.test",
			"LEM_TURN_PUBLIC_IP=192.0.2.1", "LEM_TURN_PRIVATE_IP=192.0.2.1", "LEM_TURN_TOTAL_QUOTA=" + total}
		out, err := cmd.CombinedOutput()
		if err == nil {
			t.Fatalf("total-quota %s: the entrypoint went on without a TURN secret: %s", total, out)
		}
		return string(out)
	}
	const warning = "below 96"
	for _, c := range []struct {
		total          string
		warns, refused bool
	}{
		{"160", false, false}, {"96", false, false}, {"840", false, false},
		{"95", true, false}, {"64", true, false}, {"48", true, false},
		{"47", false, true}, {"841", false, true},
	} {
		out := run(c.total)
		refused := strings.Contains(out, "LEM_TURN_TOTAL_QUOTA must be")
		if refused != c.refused {
			t.Errorf("total-quota %s: refused %v, want %v: %s", c.total, refused, c.refused, out)
		}
		if c.refused {
			continue
		}
		if !strings.Contains(out, "/run/secrets/turn-secret is missing") {
			t.Errorf("total-quota %s: did not reach the secret: %s", c.total, out)
		}
		if got := strings.Contains(out, warning); got != c.warns {
			t.Errorf("total-quota %s: warning %v, want %v: %s", c.total, got, c.warns, out)
		}
	}
}
