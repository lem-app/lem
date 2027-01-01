// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"bytes"
	"context"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/ptyholder"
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
	// Alone: the guest's program keeps the machine busy for half a minute and more under the race detector.
	alone(t)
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
	// Nothing is written before the guest's second line or after the last cell, so the screen is
	// full, and stays as it is, once the holder has counted that many bytes more.
	const pair = `\033[1;3;4;38;2;1;2;3;48;2;4;5;6;58;2;7;8;9mx\033[22;23;24;38;2;7;8;9;48;2;10;11;12;58;2;13;14;15my`
	_, _ = g.Write(fmt.Appendf(nil, `stty -echo; echo ready-$((6*7)); read go; awk 'BEGIN{for(i=0;i<%d;i++)r=r "%s";for(j=0;j<3*%d;j++)printf "%%s",r}'; read end`+"\r", size[0]/2, pair, size[1]))
	if !eventually(10*time.Second, func() bool { return gc.has("ready-42\r\n") }) {
		t.Fatalf("the guest's program did not start: %q", gc.text())
	}
	full := e.hold.info(id).Output + uint64(size[0]/2)*3*uint64(size[1])*uint64(len(strings.ReplaceAll(pair, `\033`, "\033")))
	_, _ = g.Write([]byte("\r"))
	// The guest's tab goes, and comes back once the screen is full. What a guest is sent of a
	// busy screen is rationed by how long it took to make, minutes on a loaded machine, so it
	// does not say when the screen is full.
	_ = g.Close()
	if !eventually(3*time.Minute, func() bool { return e.hold.info(id).Output >= full }) {
		t.Fatalf("the guest's program painted the screen to byte %d of %d", e.hold.info(id).Output, full)
	}
	// Describing a screen this full can take longer than the engine waits for a tab's first
	// snapshot. A subscription of the owner's that reads no more than the snapshot's head waits
	// for that, and the tabs are given the snapshot it holds.
	first, err := e.hold.Provider().View(context.Background(), id, false)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = first.Close() })
	first.Pieces()
	_ = first.SetReadDeadline(time.Now().Add(2 * time.Minute))
	if ev, err := first.Next(); err != nil || ev.Kind != ptyholder.EventSnapshot {
		t.Fatalf("the shared terminal's snapshot: %v %v", ev.Kind, err)
	}
	// As many tabs of the owner's on the shared terminal as it takes beside the guest's, all on a
	// line that takes nothing.
	for range 7 {
		e.attachAt(id, provider.AttachView, 80, 24)
	}
	// The guest can type and has the terminal's own size, so the snapshot stays the one there is.
	guest := func() *TermStream {
		s, err := e.m.openTerminal(context.Background(), e.guestLease(typist, shrB, trm(id), protocol.ActTerminalAttach), trm(id), provider.AttachControl, size[0], size[1])
		if err != nil {
			t.Fatalf("guest attach: %v", err)
		}
		t.Cleanup(func() { _ = s.Close() })
		return s
	}
	held := func() int64 {
		st, err := e.hold.c.Stats(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		return st.Snapshots
	}
	// A guest that goes gives back the room its snapshot took. One comes again, and stays.
	owners := held()
	_ = guest().Close()
	if !eventually(10*time.Second, func() bool { return held() == owners }) {
		t.Fatalf("the holder counts %d bytes of snapshots once the guest has gone, %d before it came", held(), owners)
	}
	guest()
	if held() <= owners {
		t.Fatal("the guest that stays holds no snapshot: the test shows nothing")
	}
	time.Sleep(time.Second)
	began := time.Now()
	c := collect(e.attachAt(other, provider.AttachControl, 80, 24))
	if !eventually(15*time.Second, func() bool { return c.drawn() == 1 }) {
		t.Fatalf("the owner's other terminal was not drawn in %v beside a guest's terminal of %v", time.Since(began), size)
	}
	t.Logf("the owner's other terminal was drawn in %v beside a guest's terminal of %v", time.Since(began), size)
}

// whose records, for each subscription the manager asks the holder for, whether it said the
// attachment was a guest's.
type whose struct {
	*ptyholder.Provider
	mu     sync.Mutex
	guests []bool
}

func (w *whose) note(guest bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.guests = append(w.guests, guest)
}

func (w *whose) said() []bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return slices.Clone(w.guests)
}

func (w *whose) View(ctx context.Context, id string, guest bool) (*ptyholder.View, error) {
	w.note(guest)
	return w.Provider.View(ctx, id, guest)
}

func (w *whose) Type(ctx context.Context, id string, guest bool) (*ptyholder.Typist, error) {
	w.note(guest)
	return w.Provider.Type(ctx, id, guest)
}

// The holder keeps what guests' subscriptions hold apart from the owner's, and it is the
// engine that knows whose an attachment is: every subscription for a guest's attachment says
// so, and none of the owner's does.
func TestTheHolderIsToldWhichSubscriptionsAreGuests(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	w := &whose{Provider: e.hold.Provider()}
	e.terminals = func() provider.TerminalProvider { return w }
	e.restart()
	id := e.createTerminal("shared")
	viewer := protocol.Principal{Issuer: owner.Issuer, Subject: "u_viewer", Tenant: owner.Tenant}
	if e.grantShare(shrB, id, viewer.Subject, protocol.RoleTerminalViewer, time.Hour, "Grace").State != resource.OpSucceeded {
		t.Fatal("share.grant")
	}
	e.attachAt(id, provider.AttachControl, 80, 24)
	owners := w.said()
	if len(owners) == 0 || slices.Contains(owners, true) {
		t.Fatalf("the owner's attachment asked for subscriptions said to be a guest's: %v", owners)
	}
	e.guestAttach(id, shrB, viewer, provider.AttachView)
	if guests := w.said()[len(owners):]; len(guests) == 0 || slices.Contains(guests, false) {
		t.Fatalf("a guest's attachment asked for subscriptions not said to be a guest's: %v", guests)
	}
}
