// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"strings"
	"testing"
)

// The planted attack: a program prints its last line and the shell exits at once, while its
// subscriber of frames waits to draw. The control: the screen as the shell left it is made
// before the screen goes, and sent before the exit, every time.
func TestTheLastOutputBeforeAnExit(t *testing.T) {
	h := realHolder(t, nil)
	missed := 0
	for i := range 12 {
		id := termID()
		h.create(id)
		ty, err := h.c.TypeRows(ctx(t), id, false, 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		r := readRows(t, &ty.View, true)
		waitFor(t, "the first frame", func() bool { n, _, _ := r.state(); return n > 0 })
		_ = ty.Input([]byte("exec sh -c 'for i in 1 2 3 4 5 6 7 8 9; do echo n$i; done; sleep 0.3; echo a; echo LAST$((6*7))'\r"))
		waitFor(t, "the exit", func() bool { _, ex, e := r.state(); return ex || e != nil })
		if !strings.Contains(r.text(), "LAST42") {
			missed++
			if missed == 1 {
				t.Logf("run %d ended with:\n%s", i, r.text())
			}
		}
		ty.Close()
	}
	if missed > 0 {
		t.Errorf("%d of 12 exits: the last output never reached the reader", missed)
	}
}
