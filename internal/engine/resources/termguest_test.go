// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"bytes"
	"fmt"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// drawn is how many snapshots the collector was sent to their end.
func (c *collector) drawn() int {
	n := 0
	end := wire.EncodeSnapshot(wire.Snapshot{Op: wire.SnapshotEnd})
	for _, p := range c.tagged(wire.TagSnapshot) {
		if bytes.Equal(p, end) {
			n++
		}
	}
	return n
}

// A guest who can type sizes a shared terminal to the largest the holder takes and fills it
// with cells whose colours and styles alternate, its history too, so that each of its snapshots is some fifteen megabytes. The
// owner's tabs on it are on a slow line and take nothing. The owner's other terminal is drawn
// all the same, at once: what a guest makes a terminal's snapshots cost is never paid in the
// owner's other terminals' time.
func TestAGuestCannotKeepTheOwnersOtherTerminalsWaiting(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id, other := e.createTerminal("shared"), e.createTerminal("other")
	typist := protocol.Principal{Issuer: owner.Issuer, Subject: "u_typist", Tenant: owner.Tenant}
	if e.grantShare(shrB, id, typist.Subject, protocol.RoleTerminalTypist, time.Hour, "Grace").State != resource.OpSucceeded {
		t.Fatal("share.grant")
	}
	g := e.guestAttach(id, shrB, typist, provider.AttachControl)
	gc := collect(g)
	// The largest the holder takes: past its memory for one screen a size is refused.
	var size [2]uint16
	for n := uint16(1000); n >= 300 && size[0] == 0; n -= 100 {
		g.Resize(n, n)
		if eventually(3*time.Second, func() bool { return e.size(id) == [2]uint16{n, n} }) {
			size = [2]uint16{n, n}
		}
		time.Sleep(150 * time.Millisecond)
	}
	if size[0] == 0 {
		t.Fatalf("the guest's size was not taken: %v", e.size(id))
	}
	_, _ = g.Write(fmt.Appendf(nil, `awk 'BEGIN{a="\033[1;3;4;38;2;1;2;3;48;2;4;5;6;58;2;7;8;9mx";b="\033[22;23;24;38;2;7;8;9;48;2;10;11;12;58;2;13;14;15my";r="";`+
		`for(i=0;i<%d;i++)r=r a b;for(j=0;j<3*%d;j++)printf "%%s",r;print "\033[0mpainted-" 6*7}'`+"\r", size[0]/2, size[1]))
	if !eventually(3*time.Minute, func() bool { return gc.has("painted-42") }) {
		t.Fatal("the guest's program never painted the screen")
	}
	// As many tabs of the owner's on the shared terminal as it takes beside the guest's, on a
	// line that takes nothing.
	for range 7 {
		e.attachAt(id, provider.AttachView, 80, 24)
	}
	time.Sleep(time.Second)
	began := time.Now()
	c := collect(e.attachAt(other, provider.AttachControl, 80, 24))
	if !eventually(15*time.Second, func() bool { return c.drawn() == 1 }) {
		t.Fatalf("the owner's other terminal was not drawn in %v beside a guest's terminal of %v", time.Since(began), size)
	}
	t.Logf("the owner's other terminal was drawn in %v beside a guest's terminal of %v", time.Since(began), size)
}
