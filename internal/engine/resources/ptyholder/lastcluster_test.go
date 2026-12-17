// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"strings"
	"testing"
)

// The last character a program prints at the end of a row, and then nothing more, through the
// holder: a reader of frames is shown it at rest, as a reader of the bytes is, and a snapshot
// made then has it too.
func TestTheLastCharacterReachesEveryReader(t *testing.T) {
	h := realHolder(t, nil)
	id := termID()
	h.create(id)
	ty, err := h.c.TypeRows(ctx(t), id, false, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer ty.Close()
	r := readRows(t, &ty.View, true)
	bt, f := h.typist(id)
	waitFor(t, "the first frame", func() bool { n, _, _ := r.state(); return n > 0 })
	// The shell's own line is cleared, and the program writes at the last columns.
	_ = bt.Input([]byte(`clear; printf '\033[3;78Hx o\314\202'; sleep 0.05; printf '\314\243'; sleep 100` + "\n"))
	waitFor(t, "the frame", func() bool { return strings.Contains(r.text(), "x ộ") })
	waitFor(t, "the bytes", func() bool { return f.saw("x ộ") })
	_, g := h.typist(id)
	waitFor(t, "a snapshot with it", func() bool { return g.sawInSnapshot("x ộ") })
}
