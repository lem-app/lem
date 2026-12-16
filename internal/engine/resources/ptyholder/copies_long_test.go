// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"strings"
	"testing"
)

// The planted attack: a program makes copies too long to take, as many as copies are allowed
// in a while, then a real one. The control: the word of one too long costs nothing of what
// real copies are allowed, and the real one is passed on.
func TestCopiesTooLongCostNothing(t *testing.T) {
	h := realHolder(t, nil)
	id := termID()
	h.create(id)
	ty, f := h.typist(id)
	run(t, ty, f, `big=$(head -c 120000 /dev/zero | tr '\0' a | base64 | tr -d '\n'); echo set$((1))`, "set1")
	run(t, ty, f, `for i in 1 2 3 4 5 6; do printf '\033]52;c;%s\a' "$big"; done; printf '\033]52;c;cmVhbCBjb3B5\a'; echo copied$((1))`, "copied1")
	waitFor(t, "the real copy", func() bool { return strings.Contains(strings.Join(f.copied(), "|"), "real copy") })
}
