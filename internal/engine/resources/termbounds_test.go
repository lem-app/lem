// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"bytes"
	"context"
	"fmt"
	"reflect"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// A frame shows one notice at a time and, of those that wait, keeps the last. So that a guest
// who can type cannot have "can type" put aside by something else it causes, a frame is sent
// one notice in the time it shows one, and that one says who can type first.
func TestWhoCanTypeIsNeverPutAsideByAnotherNotice(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	const every = 1500 * time.Millisecond
	e.m.hooks.noticeEvery = every
	id := e.createTerminal("t")
	typist := protocol.Principal{Issuer: owner.Issuer, Subject: "u_typist", Tenant: owner.Tenant}
	if e.grantShare(shrA, id, guest.Subject, protocol.RoleTerminalViewer, time.Hour, "Ada").State != resource.OpSucceeded ||
		e.grantShare(shrB, id, typist.Subject, protocol.RoleTerminalTypist, time.Hour, "Grace").State != resource.OpSucceeded {
		t.Fatal("share.grant")
	}
	own := collect(e.attachAt(id, provider.AttachControl, 80, 24))
	// When each notice came.
	var at []time.Time
	stop := make(chan struct{})
	defer close(stop)
	go func() {
		for {
			select {
			case <-stop:
				return
			case <-time.After(2 * time.Millisecond):
			}
			if n := len(own.notices()); n > len(at) {
				own.mu.Lock()
				for len(at) < n {
					at = append(at, time.Now())
				}
				own.mu.Unlock()
			}
		}
	}()
	// The frame is showing a notice: a viewer came.
	e.guestAttach(id, shrA, guest, provider.AttachView)
	if !eventually(10*time.Second, func() bool { return len(own.notices()) == 1 }) {
		t.Fatal("the owner was not told of the viewer")
	}
	// Now the guest who can type comes, and has the terminal sized away from the owner's
	// frame, which the owner's frame is told as well.
	g := e.guestAttach(id, shrB, typist, provider.AttachControl)
	g.Resize(100, 30)
	if !eventually(10*time.Second, func() bool {
		return own.noticed(wire.NoticeJoinedTyping) == 1 && own.noticed(wire.NoticeSizeOff) == 1
	}) {
		t.Fatalf("the owner was told %v", own.notices())
	}
	ns := own.notices()
	own.mu.Lock()
	defer own.mu.Unlock()
	for i := 1; i < len(ns) && i < len(at); i++ {
		if d := at[i].Sub(at[i-1]); d < every-200*time.Millisecond {
			t.Errorf("notice %d (%v) came %v after the one before it: the frame would still be showing that, and keep only the last that waits", i, ns[i], d)
		}
	}
	for _, items := range ns {
		for i, it := range items {
			if it.Kind == wire.NoticeJoinedTyping && i != 0 {
				t.Errorf("who can type is not first in its notice: %v", items)
			}
		}
	}
}

func (e *env) fill(id string) {
	e.t.Helper()
	s, _ := e.attach(id)
	c := collect(s)
	_, _ = s.Write([]byte("head -c 3000000 /dev/zero | tr '\\0' x | fold -w 150; echo filled-$((6*7))\r"))
	if !eventually(60*time.Second, func() bool { return c.has("filled-42") }) {
		e.t.Fatal("the terminal was not filled")
	}
	_ = s.Close()
	<-c.eof
}

// A snapshot is held whole for a browser that takes it. One that takes none of it has its
// attachment ended, and what was held for it let go.
func TestSnapshotIsNotHeldForABrowserThatTakesNone(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	e.m.hooks.snapshotStall = 700 * time.Millisecond
	id := e.createTerminal("t")
	e.fill(id)
	s := e.attachAt(id, provider.AttachControl, 80, 24)
	// Nothing reads it.
	select {
	case <-s.Done():
	case <-time.After(10 * time.Second):
		t.Fatal("an attachment whose browser took nothing of its snapshot was kept")
	}
	if !eventually(5*time.Second, func() bool {
		e.m.tsMu.Lock()
		defer e.m.tsMu.Unlock()
		return e.m.snapHeld == 0
	}) {
		t.Fatal("the snapshot is still counted as held")
	}
	waitClients(t, e, id, 0, 5*time.Second)
}

// The snapshots fed to browsers at once are bounded, and none of the owner's is refused for
// it: an attachment past the bound waits, and is drawn once there is room. One closed while
// it waits takes no room with it.
func TestOwnersSnapshotWaitsForRoom(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	e.m.hooks.snapshotStall = 5 * time.Minute
	e.m.hooks.snapshotBudget = 1 << 20
	id, other := e.createTerminal("t"), e.createTerminal("other")
	e.fill(id)
	at := func() (held int64, waiting int) {
		e.m.tsMu.Lock()
		defer e.m.tsMu.Unlock()
		return e.m.snapHeld, len(e.m.snapWait)
	}
	first := e.attachAt(id, provider.AttachView, 80, 24)
	if !eventually(5*time.Second, func() bool { held, _ := at(); return held > 1<<20 }) {
		t.Fatal("the terminal's snapshot is smaller than the test needs")
	}
	waits := func(n int) {
		t.Helper()
		if !eventually(5*time.Second, func() bool { _, w := at(); return w == n }) {
			_, w := at()
			t.Fatalf("%d snapshots wait for room, want %d", w, n)
		}
	}
	second := e.attachAt(id, provider.AttachView, 80, 24)
	c := collect(second)
	waits(1)
	third := e.attachAt(id, provider.AttachView, 80, 24)
	waits(2)
	select {
	case <-second.Done():
		t.Fatal("the owner's attachment was refused for want of room")
	case <-time.After(300 * time.Millisecond):
	}
	if c.snapshots() != 0 {
		t.Fatal("a snapshot was fed past the bound")
	}
	// Nothing anyone needs is held while they wait: a terminal is sized and typed in, and the
	// one already being fed goes on.
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = e.size(other)
		_ = third.Close()
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("a waiting snapshot keeps others from the manager")
	}
	waits(1)
	collect(first)
	if !eventually(10*time.Second, func() bool { return c.snapshots() == 1 }) {
		t.Fatal("the owner's attachment that waited was not drawn once there was room")
	}
	if !eventually(5*time.Second, func() bool { held, w := at(); return held == 0 && w == 0 }) {
		held, w := at()
		t.Fatalf("%d bytes are still held and %d wait", held, w)
	}
	waitClients(t, e, id, 2, 5*time.Second)
}

// An attachment that ended while it was taking a new subscription for its size keeps none:
// nothing can be typed through a subscription of an attachment that is over.
func TestEndedAttachmentKeepsNoNewSubscription(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id := e.createTerminal("t")
	other := e.attachAt(id, provider.AttachControl, 80, 24)
	collect(other)
	s := e.attachAt(id, provider.AttachControl, 80, 24)
	c := collect(s)
	if !eventually(10*time.Second, func() bool { return c.snapshots() == 1 }) {
		t.Fatal("no snapshot")
	}
	waitClients(t, e, id, 2, 5*time.Second)
	// The attachment's reader has ended it, while a key typed in a frame drawn at another
	// size had it asking for its size and a subscription to be drawn again with: the size
	// was taken, and the new subscription is made after the end.
	s.mu.Lock()
	sub := s.sub
	s.mu.Unlock()
	_ = sub.Close()
	<-c.eof
	nt, err := e.m.terminals.(subscriber).Type(context.Background(), id)
	if err != nil {
		t.Fatal(err)
	}
	s.mu.Lock()
	s.typ, s.asked, s.misdrawn = nt, [2]uint16{80, 24}, true
	s.mu.Unlock()
	// The reader closed the subscription it knew; this one stands for it here.
	defer nt.Close()
	s.imu.Lock()
	s.reassert(true)
	s.imu.Unlock()
	s.mu.Lock()
	next := s.next
	s.mu.Unlock()
	if next != nil {
		t.Fatal("an attachment that is over holds a new subscription")
	}
	_ = nt.Close()
	waitClients(t, e, id, 1, 5*time.Second)
}

// A size the holder did not take is asked for once: keys typed after it do not each wait for
// it again.
func TestRefusedSizeDoesNotHoldInput(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id := e.createTerminal("t")
	s := e.attachAt(id, provider.AttachControl, 80, 24)
	c := collect(s)
	if !eventually(10*time.Second, func() bool { return c.snapshots() == 1 }) {
		t.Fatal("no snapshot")
	}
	s.mu.Lock()
	s.asked, s.misdrawn, s.refused = [2]uint16{100, 30}, true, [2]uint16{100, 30}
	s.mu.Unlock()
	began := time.Now()
	for range 5 {
		if _, err := s.Write([]byte("x")); err != nil {
			t.Fatal(err)
		}
	}
	if d := time.Since(began); d > time.Second {
		t.Fatalf("five keys took %v behind a size the holder had refused", d)
	}
	if got := e.size(id); got != [2]uint16{80, 24} {
		t.Fatalf("the refused size was asked for again and taken: %v", got)
	}
}

// A frame just opened is the window in use: the terminal takes its size though another was
// typed in a moment ago, and its first snapshot is of the terminal at that size. A frame that
// only resizes does not take it back. Opening frames in a loop gains no more than one size in
// a turn.
func TestOpeningAFrameSizesTheTerminal(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	e.m.hooks.reassertGap = time.Hour
	id := e.createTerminal("t")
	first := e.attachAt(id, provider.AttachControl, 80, 24)
	c := collect(first)
	_, _ = first.Write([]byte("echo first-$((6*7))\r"))
	if !eventually(10*time.Second, func() bool { return c.has("first-42") }) {
		t.Fatal("the shell never answered")
	}
	second := e.attachAt(id, provider.AttachControl, 100, 30)
	collect(second)
	if cols, rows := second.Size(); cols != 100 || rows != 30 || e.size(id) != [2]uint16{100, 30} {
		t.Fatalf("a frame opened at 100x30 is shown the terminal at %dx%d; it is at %v", cols, rows, e.size(id))
	}
	first.Resize(70, 20)
	third := e.attachAt(id, provider.AttachControl, 60, 20)
	collect(third)
	time.Sleep(300 * time.Millisecond)
	if got := e.size(id); got != [2]uint16{100, 30} {
		t.Fatalf("the size was taken over twice in one turn: %v", got)
	}
}

// What guests hold of their snapshots, and how slowly they take them, keeps none from the
// owner: an attachment of the owner's is made and drawn afresh beside them, at that terminal
// and at one that is not shared. A guest that takes a piece now and then has its attachment
// ended, though it never stops for long.
func TestGuestsSnapshotsDoNotKeepTheOwnersOut(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	e.m.hooks.snapshotBudget = 2 << 20
	e.m.hooks.snapshotFirst, e.m.hooks.snapshotRate = time.Minute, 1<<20
	id, alone := e.createTerminal("t"), e.createTerminal("alone")
	e.fill(id)
	e.fill(alone)
	if e.grantShare(shrA, id, guest.Subject, protocol.RoleTerminalViewer, time.Hour, "Ada").State != resource.OpSucceeded {
		t.Fatal("share.grant")
	}
	held := func() int64 {
		e.m.tsMu.Lock()
		defer e.m.tsMu.Unlock()
		return e.m.snapHeldGuests
	}
	// One guest's is always let in; it is past the guests' share by itself, and past what
	// would be left of one bound for everyone.
	g := e.guestAttach(id, shrA, guest, provider.AttachView)
	if !eventually(5*time.Second, func() bool { return held() > 1<<20 }) {
		t.Fatalf("the guest holds %d bytes: less than the test needs", held())
	}
	second := e.guestAttach(id, shrA, guest, provider.AttachView)
	select {
	case <-second.Done():
	case <-time.After(5 * time.Second):
		t.Fatal("guests held more than their share")
	}
	for _, at := range []string{alone, id} {
		s := e.attachAt(at, provider.AttachControl, 80, 24)
		c := collect(s)
		if !eventually(10*time.Second, func() bool { return c.snapshots() == 1 && len(c.tagged(wire.TagSnapshot)) > 40 }) {
			t.Fatal("the owner's attachment was kept out for what a guest holds")
		}
		// Typed in at a size of its own, it is drawn afresh.
		s.mu.Lock()
		s.misdrawn = true
		s.mu.Unlock()
		_, _ = s.Write([]byte("echo back-$((6*7))\r"))
		if !eventually(10*time.Second, func() bool { return c.snapshots() == 2 && c.has("back-42") }) {
			t.Fatalf("the owner's frame was not drawn afresh beside a guest: %d snapshots", c.snapshots())
		}
	}
	if held() == 0 {
		t.Fatal("the guest held nothing any more: the test shows nothing")
	}
	_ = g.Close()
}

// A guest's browser has so long for the whole of a snapshot, and one that takes a piece now
// and then is ended at that. The owner's has not: a tab on a slow line is drawn in the end.
func TestASnapshotTakenInDripsIsEndedForAGuestOnly(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	e.m.hooks.snapshotFirst, e.m.hooks.snapshotRate = time.Second, 8<<20
	id := e.createTerminal("t")
	e.fill(id)
	if e.grantShare(shrA, id, guest.Subject, protocol.RoleTerminalViewer, time.Hour, "Ada").State != resource.OpSucceeded {
		t.Fatal("share.grant")
	}
	// Whether the snapshot was taken to its end, a piece at a time.
	whole := func(s *TermStream) bool {
		for {
			select {
			case <-s.Done():
				return false
			case <-time.After(300 * time.Millisecond):
			}
			p, err := s.NextDAT()
			if err != nil {
				return false
			}
			if bytes.Equal(p, wire.EncodeSnapshot(wire.Snapshot{Op: wire.SnapshotEnd})) {
				return true
			}
		}
	}
	theirs := make(chan bool, 1)
	g := e.guestAttach(id, shrA, guest, provider.AttachView)
	go func() { theirs <- whole(g) }()
	own := e.attachAt(id, provider.AttachView, 80, 24)
	began := time.Now()
	if !whole(own) {
		t.Fatal("the owner's slow tab was ended before it was drawn")
	}
	if d := time.Since(began); d < 2*time.Second {
		t.Fatalf("the owner's tab was drawn in %v: the test shows nothing", d)
	}
	if <-theirs {
		t.Fatal("a guest took its snapshot a piece now and then, and was kept to the end of it")
	}
}

// A person who could type, left, and is back before the owner could be told, is told of as
// they are: here, and able to type.
func TestTheLastWordOnAPersonIsWhatTheyAre(t *testing.T) {
	note := func(name string, prev, cur level, saw bool) personNote {
		return personNote{sub: "u_" + name, name: name, prev: prev, cur: cur, sawType: saw}
	}
	item := func(k byte, name string) wire.NoticeItem { return wire.NoticeItem{Kind: k, Name: name} }
	for _, tc := range []struct {
		what  string
		notes []personNote
		want  []wire.NoticeItem
	}{
		{"told as typing, left, back", []personNote{note("G", typing, gone, true), note("G", gone, typing, true)}, []wire.NoticeItem{item(wire.NoticeJoinedTyping, "G")}},
		{"came, left, back", []personNote{note("G", gone, typing, true), note("G", typing, gone, true), note("G", gone, typing, true)}, []wire.NoticeItem{item(wire.NoticeJoinedTyping, "G")}},
		{"came and left", []personNote{note("G", gone, typing, true), note("G", typing, gone, true)}, []wire.NoticeItem{item(wire.NoticeLeftTyped, "G")}},
		{"now views, types again", []personNote{note("G", typing, viewing, true), note("G", viewing, typing, true)}, nil},
		{"left, back to view", []personNote{note("G", typing, gone, true), note("G", gone, viewing, false)}, []wire.NoticeItem{item(wire.NoticeJoinedViewing, "G")}},
		// Two people of one name are two people.
		{"one of two leaves", []personNote{{sub: "u_1", name: "Sam", cur: typing, sawType: true}, {sub: "u_2", name: "Sam", prev: viewing, cur: gone}},
			[]wire.NoticeItem{item(wire.NoticeJoinedTyping, "Sam"), item(wire.NoticeLeft, "Sam")}},
	} {
		s := &TermStream{}
		for _, n := range tc.notes {
			s.tellLocked([]personNote{n})
		}
		if got := s.noticeLocked(); !reflect.DeepEqual(got, tc.want) {
			t.Errorf("%s: told %v, want %v", tc.what, got, tc.want)
		}
	}
	// Past what one notice holds, those who can type come first and no one is lost.
	s := &TermStream{fixed: []byte{wire.NoticeCopyPaused}}
	for i := range 10 {
		s.tellLocked([]personNote{{sub: fmt.Sprint(i), name: fmt.Sprint(i), cur: typing, sawType: true}})
	}
	s.tellLocked([]personNote{note("L", viewing, gone, false)})
	told := map[string]byte{}
	for range 4 {
		for _, it := range s.noticeLocked() {
			told[it.Name] = it.Kind
		}
	}
	if len(told) != 12 || told["L"] != wire.NoticeLeft || told["9"] != wire.NoticeJoinedTyping {
		t.Errorf("told of %v", told)
	}
}

// The same through a guest's own attachments: gone and back inside the time one notice is
// shown, the guest is at last said to be able to type, and is not said to have left.
func TestGuestBackBeforeTheOwnerIsToldIsNotSaidToHaveLeft(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	e.m.hooks.noticeEvery = 6 * time.Second
	id := e.createTerminal("t")
	typist := protocol.Principal{Issuer: owner.Issuer, Subject: "u_typist", Tenant: owner.Tenant}
	if e.grantShare(shrB, id, typist.Subject, protocol.RoleTerminalTypist, time.Hour, "Grace").State != resource.OpSucceeded {
		t.Fatal("share.grant")
	}
	os := e.attachAt(id, provider.AttachControl, 80, 24)
	own := collect(os)
	g := e.guestAttach(id, shrB, typist, provider.AttachControl)
	gone1 := collect(g)
	if !eventually(5*time.Second, func() bool { return own.noticed(wire.NoticeJoinedTyping) == 1 }) {
		t.Fatal("the owner was not told of the guest")
	}
	waits := func(l level) func() bool {
		return func() bool {
			os.mu.Lock()
			defer os.mu.Unlock()
			return len(os.people) == 1 && os.people[0].cur == l
		}
	}
	_ = g.Close()
	<-gone1.eof
	if !eventually(5*time.Second, waits(gone)) {
		t.Fatal("that the guest left does not wait to be told: the test shows nothing")
	}
	collect(e.guestAttach(id, shrB, typist, provider.AttachControl))
	if !eventually(15*time.Second, func() bool { return own.noticed(wire.NoticeJoinedTyping) == 2 }) {
		t.Fatalf("the owner was told %v", own.notices())
	}
	if n := own.noticed(wire.NoticeLeft) + own.noticed(wire.NoticeLeftTyped); n != 0 {
		t.Fatalf("the owner was told that a guest who is there and can type left: %v", own.notices())
	}
}

// A size that holds after all is not a refused one: the answer to an earlier size can come
// before it. The frame, drawn at another size until then, is drawn afresh at the next key.
func TestASizeTakenLateIsNotRefused(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id := e.createTerminal("t")
	s := e.attachAt(id, provider.AttachControl, 80, 24)
	c := collect(s)
	if !eventually(10*time.Second, func() bool { return c.snapshots() == 1 }) {
		t.Fatal("no snapshot")
	}
	s.mu.Lock()
	s.asked, s.misdrawn, s.refused = [2]uint16{100, 30}, true, [2]uint16{100, 30}
	ty := s.typ
	s.mu.Unlock()
	if err := ty.Resize(100, 30); err != nil {
		t.Fatal(err)
	}
	if !eventually(10*time.Second, func() bool { cols, _ := s.Size(); return cols == 100 }) {
		t.Fatal("the size was not taken")
	}
	_, _ = s.Write([]byte(" "))
	if !eventually(10*time.Second, func() bool { return c.snapshots() == 2 }) {
		t.Fatal("the frame stays as it was drawn at the other size")
	}
}
