// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

import (
	"bytes"
	"testing"
)

// Pools in one process share the module's compiled code and nothing else: a terminal in one
// is never seen in another's memory.
func TestPoolsShareNoTerminal(t *testing.T) {
	a, b := NewPool(Limits{}), NewPool(Limits{})
	defer a.Close()
	defer b.Close()
	sa, err := a.New(40, 6)
	if err != nil {
		t.Fatal(err)
	}
	sb, err := b.New(40, 6)
	if err != nil {
		t.Fatal(err)
	}
	sa.Write([]byte("first-pool-words\r\n"))
	sb.Write([]byte("second-pool-words\r\n"))
	for _, c := range []struct {
		name       string
		s          *Screen
		own, other string
	}{{"first", sa, "first-pool-words", "second-pool-words"}, {"second", sb, "second-pool-words", "first-pool-words"}} {
		snap := c.s.Snapshot()
		if !bytes.Contains(snap, []byte(c.own)) {
			t.Errorf("the %s pool's terminal does not show its own text", c.name)
		}
		if bytes.Contains(snap, []byte(c.other)) {
			t.Errorf("the %s pool's terminal shows the other pool's text", c.name)
		}
	}
}

func TestAWarmedPoolHasItsModuleBeforeItsFirstScreen(t *testing.T) {
	p := NewPool(Limits{})
	defer p.Close()
	p.Warm()
	if p.eng == nil {
		t.Fatal("nothing was compiled")
	}
}
