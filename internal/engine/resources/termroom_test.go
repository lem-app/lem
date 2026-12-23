// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/ptyholder"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// A viewer's page on a slow link takes the first megabyte of a snapshot, and nothing more until
// it grants more. A typist that comes meanwhile is live at once, though there is no room for
// its history. The viewer is neither ended nor told that the terminal is lost: it has the rest
// once it takes it, and what came after.
func TestASlowPageIsKeptWhileATypistIsDrawn(t *testing.T) {
	parallel(t)
	e := newEnvLimits(t, ptyholder.Limits{Snapshots: 6 << 20})
	id := e.createTerminal("t")
	ts, _ := e.attach(id)
	c := collect(ts)
	_, _ = ts.Write([]byte("L=$(for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16; do printf '\\033[31mab\\033[32mcd'; done); yes \"$L\" | head -n 20000; echo flood-$((6*7))\n"))
	if !eventually(60*time.Second, func() bool { return c.has("flood-42") }) {
		t.Fatal("no flood")
	}
	v := e.attachAt(id, provider.AttachView, 80, 24)
	for n := 0; n < 1<<20; {
		p, err := v.NextDAT()
		if err != nil {
			t.Fatal(err)
		}
		n += len(p)
	}
	_, _ = ts.Write([]byte("echo more-$((6*7))\n"))
	if !eventually(10*time.Second, func() bool { return c.has("more-42") }) {
		t.Fatal("the terminal does not answer")
	}
	late := e.attachAt(id, provider.AttachControl, 80, 24)
	lc := collect(late)
	_, _ = late.Write([]byte("echo live-$((6*7))\n"))
	if !eventually(10*time.Second, func() bool { return lc.has("live-42") }) {
		t.Fatal("the typist that came beside a slow page is not live")
	}
	if n := lc.drawn(); n != 1 {
		t.Fatalf("the typist was drawn %d times: there was room for its history, and the test shows nothing", n)
	}
	slow := collect(v)
	if !eventually(20*time.Second, func() bool { return slow.has("live-42") && lc.drawn() == 2 }) {
		t.Errorf("the slow page has what was typed: %v; the typist was drawn %d times, 2 with its history", slow.has("live-42"), lc.drawn())
	}
	if n := slow.noticed(wire.NoticeLost) + lc.noticed(wire.NoticeLost); n != 0 {
		t.Errorf("a live terminal was called lost %d times", n)
	}
}
