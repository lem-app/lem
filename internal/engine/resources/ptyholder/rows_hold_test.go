// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"strings"
	"testing"
)

// The planted attack: a program begins synchronized output and writes nothing more. The
// control: the hold ends of itself, and the screen is sent then, with no output to wake it.
func TestAHoldWithNothingAfterIsShown(t *testing.T) {
	h := realHolder(t, nil)
	id := termID()
	h.create(id)
	ty, err := h.c.TypeRows(ctx(t), id, false, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer ty.Close()
	r := readRows(t, &ty.View, true)
	waitFor(t, "the first frame", func() bool { n, _, _ := r.state(); return n > 0 })
	_ = ty.Input([]byte("printf '\\033[?2026hHELD%s' $((6*7)); sleep 100\r"))
	waitFor(t, "the held output", func() bool { return strings.Contains(r.text(), "HELD42") })
}
