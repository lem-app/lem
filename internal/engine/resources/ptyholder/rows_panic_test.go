// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/engine/resources/screen"
)

// The planted attack: making a frame, or answering a page, panics. The control: that
// terminal is lost and no other; the holder and its other terminals go on.
func TestAFramePanicEndsItsTerminalAlone(t *testing.T) {
	for _, what := range []string{"frame", "page"} {
		t.Run(what, func(t *testing.T) {
			h := realHolder(t, nil)
			other := termID()
			h.create(other)
			oty, of := h.typist(other)
			id := termID()
			h.create(id)
			ty, err := h.c.TypeRows(ctx(t), id, false, 0, 0)
			if err != nil {
				t.Fatal(err)
			}
			defer ty.Close()
			r := readAnswers(t, &ty.View, true)
			mark := "PANIC1FR''AMES"
			if what == "page" {
				mark = "PANIC1PA''GES"
			}
			if err := ty.Input([]byte("echo " + mark + "; echo armed$((6*7))\r")); err != nil {
				t.Fatal(err)
			}
			if what == "page" {
				waitFor(t, "the line's output", func() bool { return r.shows("armed42") || r.ended() })
				_ = ty.Ask(screen.EncodeAsk(screen.Ask{Kind: screen.AskPage, ID: 1, From: 0, Count: 5}))
			}
			waitFor(t, "the terminal lost", func() bool { return r.ended() })
			run(t, oty, of, `echo still$((6*7))`, "still42")
			if strings.Contains(r.failure(), "unreachable") {
				t.Fatalf("the holder went: %v", r.failure())
			}
		})
	}
}
