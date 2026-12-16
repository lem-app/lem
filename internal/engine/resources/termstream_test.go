// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"github.com/lem-app/lem/internal/engine/resources/ptyholder"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func (e *env) attachAt(id string, mode provider.AttachMode, cols, rows uint16) *TermStream {
	e.t.Helper()
	act := protocol.ActTerminalAttach
	s, err := e.m.openTerminal(context.Background(), e.lease(trm(id), act), trm(id), mode, cols, rows)
	if err != nil {
		e.t.Fatalf("attach %s: %v", id, err)
	}
	e.t.Cleanup(func() { _ = s.Close() })
	return s
}

func (e *env) guestAttach(id, share string, p protocol.Principal, mode provider.AttachMode) *TermStream {
	e.t.Helper()
	act := protocol.ActTerminalAttach
	if mode == provider.AttachView {
		act = protocol.ActTerminalView
	}
	s, err := e.m.openTerminal(context.Background(), e.guestLease(p, share, trm(id), act), trm(id), mode, 80, 24)
	if err != nil {
		e.t.Fatalf("guest attach %s: %v", id, err)
	}
	e.t.Cleanup(func() { _ = s.Close() })
	return s
}

// notices is every notice that came, decoded.
func (c *collector) notices() [][]wire.NoticeItem {
	var out [][]wire.NoticeItem
	for _, p := range c.tagged(wire.TagNotice) {
		if items, err := wire.DecodeNotice(p); err == nil {
			out = append(out, items)
		}
	}
	return out
}

func (c *collector) noticed(kind byte) int {
	n := 0
	for _, items := range c.notices() {
		for _, it := range items {
			if it.Kind == kind {
				n++
			}
		}
	}
	return n
}

func (c *collector) snapshots() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.snaps
}

func (e *env) size(id string) [2]uint16 {
	ti := e.hold.info(id)
	return [2]uint16{ti.Cols, ti.Rows}
}

// Who came and went is told to the owner's frames by a notice, in the frame's own words
// around a name; a guest's frame is told nothing of the others.
func TestJoinNoticesGoToTheOwnersFrames(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id := e.createTerminal("t")
	typist := protocol.Principal{Issuer: owner.Issuer, Subject: "u_typist", Tenant: owner.Tenant}
	if e.grantShare(shrA, id, guest.Subject, protocol.RoleTerminalViewer, time.Hour, "Ada Lovelace").State != resource.OpSucceeded ||
		e.grantShare(shrB, id, typist.Subject, protocol.RoleTerminalTypist, time.Hour, "Grace").State != resource.OpSucceeded {
		t.Fatal("share.grant")
	}
	own := collect(e.attachAt(id, provider.AttachControl, 80, 24))
	gs := e.guestAttach(id, shrA, guest, provider.AttachView)
	g := collect(gs)
	want := []wire.NoticeItem{{Kind: wire.NoticeJoinedViewing, Name: "Ada Lovelace"}}
	if !eventually(10*time.Second, func() bool { return len(own.notices()) == 1 }) || !reflect.DeepEqual(own.notices()[0], want) {
		t.Fatalf("the owner was told %v, want %v", own.notices(), want)
	}
	collect(e.guestAttach(id, shrB, typist, provider.AttachControl))
	want = []wire.NoticeItem{{Kind: wire.NoticeJoinedTyping, Name: "Grace"}, {Kind: wire.NoticeCopyPaused}}
	if !eventually(10*time.Second, func() bool { return len(own.notices()) == 2 }) || !reflect.DeepEqual(own.notices()[1], want) {
		t.Fatalf("the owner was told %v, want %v", own.notices(), want)
	}
	_ = gs.Close()
	want = []wire.NoticeItem{{Kind: wire.NoticeLeft, Name: "Ada Lovelace"}}
	if !eventually(10*time.Second, func() bool { return len(own.notices()) == 3 }) || !reflect.DeepEqual(own.notices()[2], want) {
		t.Fatalf("the owner was told %v, want %v", own.notices(), want)
	}
	if n := g.notices(); len(n) != 0 {
		t.Fatalf("a guest was told %v", n)
	}
}

// A terminal whose holder is no longer there, as when it was killed and its connections
// broke, ends its attachments, each told once, as the last thing its frame is sent.
func TestLostTerminalIsToldToItsFrames(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id := e.createTerminal("t")
	s, _ := e.attach(id)
	c := collect(s)
	if !eventually(10*time.Second, func() bool { return c.snapshots() == 1 }) {
		t.Fatal("no snapshot")
	}
	// A holder that was killed answers nowhere, and its connections are broken.
	if err := os.Rename(e.hold.sock, e.hold.sock+".gone"); err != nil {
		t.Fatal(err)
	}
	s.mu.Lock()
	sub := s.sub
	s.mu.Unlock()
	_ = sub.Close()
	select {
	case <-c.eof:
	case <-time.After(10 * time.Second):
		t.Fatal("the attachment outlived the holder")
	}
	c.mu.Lock()
	last := c.dats[len(c.dats)-1]
	c.mu.Unlock()
	if items, err := wire.DecodeNotice(last); err != nil || len(items) != 1 || items[0].Kind != wire.NoticeLost || c.noticed(wire.NoticeLost) != 1 {
		t.Fatalf("the last DAT was % x; told lost %d times", last, c.noticed(wire.NoticeLost))
	}
	if s.Exit() != nil {
		t.Fatalf("a lost terminal's stream ended as an exit: %s", s.Exit())
	}
}

// A frame that attaches while the program is far into a string it has not ended is given
// the screen from before it, and told why nothing moves.
func TestHeldSnapshotIsToldToItsFrame(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id := e.createTerminal("t")
	s, _ := e.attach(id)
	first := collect(s)
	_, _ = s.Write([]byte("echo up-$((6*7)); printf '\\033]2;'; head -c 400000 /dev/zero | tr '\\0' t; read x; printf '\\007'; echo ended-$((6*7))\n"))
	if !eventually(20*time.Second, func() bool { return e.hold.info(id).Output > 400000 }) {
		t.Fatalf("the long string never came: %d", e.hold.info(id).Output)
	}
	late := collect(e.attachAt(id, provider.AttachControl, 80, 24))
	if !eventually(10*time.Second, func() bool { return late.noticed(wire.NoticeHeld) == 1 }) {
		t.Fatalf("the late frame was told %v", late.notices())
	}
	if !late.has("up-42") || len(late.tagged(tagStdout)) != 0 {
		t.Fatalf("the late frame has %q and %d DATs of output", late.text(), len(late.tagged(tagStdout)))
	}
	_, _ = s.Write([]byte("\n"))
	if !eventually(10*time.Second, func() bool { return late.has("ended-42") && late.snapshots() == 2 }) {
		t.Fatalf("after the string ended the late frame has %d snapshots and %q", late.snapshots(), late.text()[max(0, len(late.text())-200):])
	}
	if first.noticed(wire.NoticeHeld) != 0 {
		t.Fatal("the frame that was there all along was told its screen is held")
	}
}

// The terminal is the size of the frame that types in it, as the holder says it, and never
// of a frame that views: a view's size is not asked for, and a view is told the terminal's.
func TestTerminalIsSizedByItsTypistNeverByAView(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id := e.createTerminal("t")
	s := e.attachAt(id, provider.AttachControl, 100, 30)
	// At the moment the attachment exists the terminal is that size, and its first
	// snapshot is one of the terminal at that size.
	if c, r := s.Size(); c != 100 || r != 30 || e.size(id) != [2]uint16{100, 30} {
		t.Fatalf("attached at 100x30: the stream says %dx%d, the holder %v", c, r, e.size(id))
	}
	own := collect(s)
	v := e.attachAt(id, provider.AttachView, 33, 11)
	if c, r := v.Size(); c != 100 || r != 30 || e.size(id) != [2]uint16{100, 30} {
		t.Fatalf("a view at 33x11: the stream says %dx%d, the holder %v", c, r, e.size(id))
	}
	view := collect(v)
	v.Resize(40, 12)
	_, _ = v.Write([]byte("echo viewer-$((6*7))\n"))
	s.Resize(120, 40)
	if !eventually(10*time.Second, func() bool { return e.size(id) == [2]uint16{120, 40} }) {
		t.Fatalf("after the typist's resize the holder says %v", e.size(id))
	}
	if !eventually(10*time.Second, func() bool {
		sz := view.tagged(wire.TagSize)
		return len(sz) > 0 && bytes.Equal(sz[len(sz)-1], wire.EncodeSize(120, 40))
	}) {
		t.Fatalf("the view was told % x", view.tagged(wire.TagSize))
	}
	// Out of range: dropped, the terminal keeps its size.
	s.Resize(1, 40)
	s.Resize(120, 1001)
	_, _ = s.Write([]byte("echo owner-$((6*7))\n"))
	if !eventually(10*time.Second, func() bool { return own.has("owner-42") }) {
		t.Fatal("the shell never answered")
	}
	if e.size(id) != [2]uint16{120, 40} || own.has("viewer-42") || len(own.tagged(wire.TagSize)) != 0 {
		t.Fatalf("the holder says %v; viewer's input shown: %v; sizes sent to the typist: %d", e.size(id), own.has("viewer-42"), len(own.tagged(wire.TagSize)))
	}
	if own.noticed(wire.NoticeSizeOff)+view.noticed(wire.NoticeSizeOff) != 0 {
		t.Fatal("a frame at the terminal's size was told it is not")
	}
}

// Two frames of different sizes that can both type: the terminal is the size of the one in
// use. The other is told its size is not the terminal's; when it is typed in, the terminal
// takes its size and it is drawn afresh, and no more often than the gap, however fast the
// two take turns. What is typed goes through meanwhile.
func TestTwoTypistsOfDifferentSizes(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	const gap = 1500 * time.Millisecond
	e.m.hooks.reassertGap = gap
	id := e.createTerminal("t")
	sa := e.attachAt(id, provider.AttachControl, 100, 30)
	a := collect(sa)
	began := time.Now()
	sb := e.attachAt(id, provider.AttachControl, 90, 25)
	b := collect(sb)
	if e.size(id) != [2]uint16{90, 25} {
		t.Fatalf("the second frame attached at 90x25; the holder says %v", e.size(id))
	}
	if !eventually(5*time.Second, func() bool { return a.noticed(wire.NoticeSizeOff) == 1 }) {
		t.Fatalf("the first frame was told %v", a.notices())
	}
	// By turns, fast, for less than the gap: nothing is resized, everything typed arrives.
	turns := 0
	for time.Since(began) < gap-500*time.Millisecond {
		_, _ = sa.Write([]byte(fmt.Sprintf("echo a%d-$((6*7))\n", turns)))
		_, _ = sb.Write([]byte(fmt.Sprintf("echo b%d-$((6*7))\n", turns)))
		turns++
		time.Sleep(50 * time.Millisecond)
	}
	last := fmt.Sprintf("b%d-42", turns-1)
	if !eventually(10*time.Second, func() bool { return b.has(last) && a.has(last) }) {
		t.Fatalf("what was typed by turns did not all arrive: %q", b.text()[max(0, len(b.text())-300):])
	}
	if time.Since(began) < gap && (e.size(id) != [2]uint16{90, 25} || a.snapshots() != 1 || b.snapshots() != 1) {
		t.Fatalf("within the gap: the holder says %v, snapshots %d and %d", e.size(id), a.snapshots(), b.snapshots())
	}
	// By turns for several gaps: the size changes, and a frame is drawn afresh, at most once a gap.
	began = time.Now()
	for time.Since(began) < 3*gap {
		_, _ = sa.Write([]byte("true\n"))
		time.Sleep(40 * time.Millisecond)
		_, _ = sb.Write([]byte("true\n"))
		time.Sleep(40 * time.Millisecond)
	}
	took := time.Since(began) + gap
	redrawn := a.snapshots() + b.snapshots() - 2
	if most := int(took/gap) + 1; redrawn < 1 || redrawn > most {
		t.Fatalf("typed by turns for %s with a gap of %s: frames were drawn afresh %d times, want 1 to %d", took, gap, redrawn, most)
	}
	// The first frame alone, typed in after the gap: the terminal is its size.
	_ = sb.Close()
	time.Sleep(gap)
	_, _ = sa.Write([]byte("echo alone-$((6*7))\n"))
	if !eventually(10*time.Second, func() bool { return e.size(id) == [2]uint16{100, 30} && a.has("alone-42") }) {
		t.Fatalf("typed in alone, the first frame's terminal is %v", e.size(id))
	}
}

// What a program sets as its title and status reaches a frame in the terminal's own bytes,
// live and in a later frame's snapshot, and goes nowhere else: not into what the control
// plane is sent of the machine, and not into what the engine keeps on disk.
func TestTitleAndStatusRideTheStreamAndNothingElse(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id := e.createTerminal("named by its owner")
	s, _ := e.attach(id)
	c := collect(s)
	// Typed in pieces, so the shell's echo of the command is not the title itself.
	_, _ = s.Write([]byte("printf '\\033]2;%s-%s\\007\\033]7501;state=%s\\007' secret title working; echo set-$((6*7))\n"))
	if !eventually(10*time.Second, func() bool { return c.has("set-42") }) {
		t.Fatal("the shell never answered")
	}
	live := false
	for _, p := range c.tagged(tagStdout) {
		live = live || bytes.Contains(p, []byte("\x1b]2;secret-title\x07"))
	}
	if !live || !c.has("\x1b]7501;state=working\x07") {
		t.Fatalf("the title and status did not come in the output: %q", c.text())
	}
	late := collect(e.attachAt(id, provider.AttachControl, 80, 24))
	if !eventually(10*time.Second, func() bool {
		return late.snapshots() == 1 && late.has("\x1b]2;secret-title") && late.has("\x1b]7501;state=working")
	}) {
		t.Fatalf("a later frame's snapshot has no title or status: %q", late.text())
	}
	e.m.Reconcile(context.Background())
	inv, _ := e.m.Snapshot()
	sent, err := json.Marshal(inv)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(sent, []byte("named by its owner")) {
		t.Fatalf("the inventory has no name: %s", sent)
	}
	kept := [][]byte{sent}
	_ = filepath.WalkDir(e.dir, func(path string, d os.DirEntry, err error) error {
		if err == nil && d.Type().IsRegular() {
			if b, err := os.ReadFile(path); err == nil {
				kept = append(kept, b)
			}
		}
		return nil
	})
	for _, b := range kept {
		for _, word := range []string{"secret-title", "state=working", "set-42"} {
			if bytes.Contains(b, []byte(word)) {
				t.Fatalf("%q is in what the engine sends or keeps: %s", word, b[:min(len(b), 400)])
			}
		}
	}
}

// The program runs at the pace of the frame that reads fastest among those that can type.
// A slow frame alone is waited for: it is sent everything, as output, once. A slow frame
// beside one that keeps up is not waited for: it falls behind, and is given the terminal as
// it stands instead of what it missed.
func TestProgramRunsAtThePaceOfTheFastestTypingFrame(t *testing.T) {
	if raceBuild {
		t.Skip("five megabytes through the emulator take too long under the race detector")
	}
	parallel(t)
	// The holder puts a read off for a typist that is behind, for a bounded moment. Here the
	// moment is long, so that what the test sees is whom the program waits for and never
	// how busy the machine is: a lone typist is waited for whatever its pace, and beside one
	// that keeps up a slow one is not waited for at all.
	lim := ptyholder.Limits{Pause: 20 * time.Second}
	// About 5 MB of numbered lines, and a mark at the end.
	const flood = "seq 1 700000; echo flood-$((6*7))\n"
	slowly := func(s *TermStream, rest time.Duration) *collector {
		c := &collector{eof: make(chan struct{})}
		go func() {
			defer close(c.eof)
			for {
				p, err := s.NextDAT()
				if err != nil {
					return
				}
				c.mu.Lock()
				switch {
				case p[0] == tagStdout:
					c.buf.Write(p[1:])
				case p[0] == wire.TagSnapshot && p[1] == wire.SnapshotChunk:
					c.buf.Write(p[wire.SnapshotHead:])
				case p[0] == wire.TagSnapshot && p[1] == wire.SnapshotBegin:
					c.snaps++
				}
				c.mu.Unlock()
				time.Sleep(rest)
			}
		}()
		return c
	}
	t.Run("alone", func(t *testing.T) {
		e := newEnvLimits(t, lim)
		id := e.createTerminal("t")
		s, _ := e.attach(id)
		c := slowly(s, 3*time.Millisecond)
		_, _ = s.Write([]byte(flood))
		if !eventually(120*time.Second, func() bool { return c.has("flood-42") }) {
			t.Fatal("the flood never ended")
		}
		if n := strings.Count(c.text(), "\n"); c.snapshots() != 1 || n < 700000 {
			t.Fatalf("a slow frame alone was sent %d snapshots and %d of 700000 lines", c.snapshots(), n)
		}
	})
	t.Run("beside a frame that keeps up", func(t *testing.T) {
		e := newEnvLimits(t, lim)
		// The stalled frame is this test's to end, however long the flood takes.
		e.m.hooks.snapshotStall = 10 * time.Minute
		id := e.createTerminal("t")
		fs, _ := e.attach(id)
		fast := collect(fs)
		// Nothing reads it until the program is done: it stalled, and so is behind at
		// every moment, whichever of the two the machine runs first.
		ss, _ := e.attach(id)
		_, _ = fs.Write([]byte(flood))
		if !eventually(120*time.Second, func() bool { return fast.has("flood-42") }) {
			t.Fatal("the flood never ended")
		}
		if n := strings.Count(fast.text(), "\n"); fast.snapshots() != 1 || n < 700000 {
			t.Fatalf("the frame that keeps up was sent %d snapshots and %d of 700000 lines", fast.snapshots(), n)
		}
		slow := slowly(ss, 0)
		if !eventually(120*time.Second, func() bool { return slow.has("flood-42") }) {
			t.Fatal("the slow frame never came to the terminal as it stands")
		}
		if n := strings.Count(slow.text(), "\n"); slow.snapshots() < 2 || n >= 700000 {
			t.Fatalf("the slow frame was sent %d snapshots and %d lines: the program waited for it", slow.snapshots(), n)
		}
	})
}

// An attachment whose own connection to the holder broke, while the holder and the terminal
// are there, ends and says nothing of a lost terminal: its frame attaches again and finds it.
func TestBrokenSubscriptionIsNotALostTerminal(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id := e.createTerminal("t")
	s, _ := e.attach(id)
	c := collect(s)
	if !eventually(10*time.Second, func() bool { return c.snapshots() == 1 }) {
		t.Fatal("no snapshot")
	}
	s.mu.Lock()
	sub := s.sub
	s.mu.Unlock()
	_ = sub.Close()
	select {
	case <-c.eof:
	case <-time.After(10 * time.Second):
		t.Fatal("the attachment outlived its subscription")
	}
	if n := c.noticed(wire.NoticeLost); n != 0 {
		t.Fatalf("told lost %d times of a terminal that is there", n)
	}
	again, _ := e.attach(id)
	if c2 := collect(again); !eventually(10*time.Second, func() bool { return c2.snapshots() == 1 }) {
		t.Fatal("the terminal could not be attached again")
	}
}
