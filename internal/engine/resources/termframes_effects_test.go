// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"context"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// effects reads a stream of frames for its copies and bells, and keeps its frames applied.
type effects struct {
	mu     sync.Mutex
	r      *frameReader
	copies []string
	bells  int
}

func readEffects(t *testing.T, s *TermStream) *effects {
	e := &effects{r: &frameReader{}}
	go func() {
		var fb, cb []byte
		for {
			p, err := s.NextDAT()
			if err != nil {
				return
			}
			switch p[0] {
			case wire.TagFrames:
				fb = append(fb, p[2:]...)
				if p[1] != 1 {
					continue
				}
				e.r.mu.Lock()
				err := e.r.v.Apply(fb)
				seq := e.r.v.Seq
				e.r.mu.Unlock()
				fb = nil
				if err != nil {
					t.Errorf("a frame refused: %v", err)
					return
				}
				if s.view {
					s.ViewFrameWritten()
				} else {
					s.AckFrame(seq, 16*time.Millisecond, false)
				}
			case wire.TagFramesCopy:
				if p[1]&wire.FramesCopyTooLong != 0 {
					cb = []byte(tooLongCopy)
				}
				cb = append(cb, p[2:]...)
				if p[1]&1 != 0 {
					e.mu.Lock()
					e.copies = append(e.copies, string(cb))
					e.mu.Unlock()
					cb = nil
				}
			case wire.TagFramesBell:
				e.mu.Lock()
				e.bells++
				e.mu.Unlock()
			}
		}
	}()
	return e
}

// shownTo waits until each reader's frames show the mark: a copy comes before the frame that
// shows the output it came in, so whatever copy its line made has come by then.
func shownTo(t *testing.T, mark string, xs ...*effects) {
	t.Helper()
	for _, x := range xs {
		if !eventually(15*time.Second, func() bool { return x.r.has(mark) }) {
			t.Fatalf("%q never shown", mark)
		}
	}
}

// tooLongCopy stands for word that a copy was too long, among the copies an effects read.
const tooLongCopy = "\x00too long"

func (e *effects) state() ([]string, int) {
	e.mu.Lock()
	defer e.mu.Unlock()
	return append([]string(nil), e.copies...), e.bells
}

func (e *env) guestAttachFrames(id, share string, p protocol.Principal, mode provider.AttachMode) *TermStream {
	e.t.Helper()
	act := protocol.ActTerminalAttach
	if mode == provider.AttachView {
		act = protocol.ActTerminalView
	}
	s, err := e.m.openTerminal(WithFrames(context.Background(), []int{1}, 0, 0), e.guestLease(p, share, trm(id), act), trm(id), mode, 80, 24)
	if err != nil {
		e.t.Fatalf("guest attach %s: %v", id, err)
	}
	e.t.Cleanup(func() { _ = s.Close() })
	return s
}

// A program's copy on streams of frames, under the byte stream's rule. The planted attacks,
// each with a copy the program makes a moment after a key: a view, a second tab of the owner's
// that nobody typed in, a guest that can type and typed the command itself, and a tab that
// attaches again after the copy. The controls: only the owner's tab that typed gets it.
func TestFramesCopyGoesOnlyToTheOwnersTabThatTyped(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id := e.createTerminal("copies")
	mine := e.attachFrames(id, provider.AttachControl)
	other := e.attachFrames(id, provider.AttachControl)
	view := e.attachFrames(id, provider.AttachView)
	me, oe, ve := readEffects(t, mine), readEffects(t, other), readEffects(t, view)
	_, _ = mine.Write([]byte(copyLine("0.1", "mine")))
	if !eventually(15*time.Second, func() bool { c, _ := me.state(); return len(c) == 1 }) {
		t.Fatal("the tab that typed got no copy")
	}
	if c, _ := me.state(); c[0] != "mine" {
		t.Fatalf("the copy is %q", c[0])
	}
	shownTo(t, "copied-42", oe, ve)
	for name, x := range map[string]*effects{"a second tab": oe, "a view": ve} {
		if c, _ := x.state(); len(c) != 0 {
			t.Errorf("%s was sent the copy", name)
		}
	}
	// A tab that attaches again, from the frame it held, is sent no copy made before.
	again := e.attachFrames(id, provider.AttachControl)
	ae := readEffects(t, again)
	shownTo(t, "copied-42", ae)
	if c, _ := ae.state(); len(c) != 0 {
		t.Error("a tab that attached after the copy was sent it")
	}
	// A guest who can type, and typed the line itself.
	guest := protocol.Principal{Issuer: owner.Issuer, Subject: "u_typist", Tenant: owner.Tenant}
	if e.grantShare(shrB, id, guest.Subject, protocol.RoleTerminalTypist, time.Hour, "Grace").State != resource.OpSucceeded {
		t.Fatal("share.grant")
	}
	// A guest is served the byte stream, which never carries a copy to a guest.
	g := e.guestAttachFrames(id, shrB, guest, provider.AttachControl)
	gc := collect(g)
	_, _ = g.Write([]byte(copyLine("0.1", "theirs") + "echo theirs-$((6*7))\r"))
	shownTo(t, "theirs-42", me, oe)
	if !eventually(15*time.Second, func() bool { return gc.has("theirs-42") }) {
		t.Fatal("the guest's output never shown to the guest")
	}
	if c := gc.text(); strings.Contains(c, "\x1b]52;") {
		t.Error("the guest was sent a copy")
	}
	for name, x := range map[string]*effects{"the owner's tab": me, "a second tab": oe} {
		if c, _ := x.state(); len(c) > 0 && strings.Contains(strings.Join(c, ","), "theirs") {
			t.Errorf("%s was sent a copy made after a guest typed", name)
		}
	}
}

// The bell on streams of frames: at most one in 200 ms, to typists and views alike, and none to
// a tab that attaches after it.
func TestFramesBellIsRatedAndNeverReplayed(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id := e.createTerminal("bells")
	ty := e.attachFrames(id, provider.AttachControl)
	vw := e.attachFrames(id, provider.AttachView)
	te, ve := readEffects(t, ty), readEffects(t, vw)
	began := time.Now()
	_, _ = ty.Write([]byte("for i in $(seq 1 50); do printf '\\a'; sleep 0.01; done; echo rung$((6*7))\r"))
	if !eventually(15*time.Second, func() bool { return te.r.has("rung42") }) {
		t.Fatal("the bells did not ring")
	}
	most := 1 + int(time.Since(began)/(200*time.Millisecond))
	time.Sleep(300 * time.Millisecond)
	_, tb := te.state()
	_, vb := ve.state()
	if tb == 0 || vb == 0 || tb > most || vb > most {
		t.Fatalf("bells: %d to the typist, %d to the view, at most %d", tb, vb, most)
	}
	late := readEffects(t, e.attachFrames(id, provider.AttachView))
	time.Sleep(500 * time.Millisecond)
	if _, b := late.state(); b != 0 {
		t.Fatalf("a tab attached after the bells was sent %d", b)
	}
	t.Logf("fifty bells: %d to the typist, %d to the view", tb, vb)
}

// A tab of the owner's that declined copies ("copy":false) types the line itself, alone, and
// is sent no copy: its own choice is the rule, with no guest about to pause copies.
func TestFramesCopyNotToATabThatDeclinedCopies(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id := e.createTerminal("declined")
	act := protocol.ActTerminalAttach
	s, err := e.m.openTerminalCopies(WithFrames(context.Background(), []int{1}, 0, 0), e.lease(trm(id), act), trm(id), provider.AttachControl, 80, 24, false, false)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })
	x := readEffects(t, s)
	_, _ = s.Write([]byte(copyLine("0.1", "declined")))
	shownTo(t, "copied-42", x)
	if c, _ := x.state(); len(c) != 0 {
		t.Fatalf("a tab that declined copies was sent %q", c)
	}
}

// tooLongLine has the shell put a copy of 120 KB of text in the output, past what is taken.
func tooLongLine(wait, mark string) string {
	return "sleep " + wait + "; printf '\\033]52;c;'; head -c 120000 /dev/zero | tr '\\0' a | base64 | tr -d '\\n'; printf '\\a'; echo " + mark + "-$((6*7))\r"
}

// A copy too long to take is not passed on, but the frame is told that nothing was copied,
// under the rule of a copy: only the owner's tab that typed hears of it, never a second tab,
// a view or a guest, nor anyone when a guest typed it.
func TestFramesCopyTooLongIsToldOnlyToTheOwnersTabThatTyped(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id := e.createTerminal("too-long")
	mine := e.attachFrames(id, provider.AttachControl)
	other := e.attachFrames(id, provider.AttachControl)
	view := e.attachFrames(id, provider.AttachView)
	me, oe, ve := readEffects(t, mine), readEffects(t, other), readEffects(t, view)
	_, _ = mine.Write([]byte(tooLongLine("0.1", "copied")))
	if !eventually(15*time.Second, func() bool { return me.r.has("copied-42") }) {
		t.Fatal("the line did not run")
	}
	if !eventually(5*time.Second, func() bool { c, _ := me.state(); return len(c) == 1 }) {
		t.Fatal("the tab that typed was not told")
	}
	if c, _ := me.state(); c[0] != tooLongCopy {
		t.Fatalf("the tab that typed was sent %.40q", c[0])
	}
	shownTo(t, "copied-42", oe, ve)
	for name, x := range map[string]*effects{"a second tab": oe, "a view": ve} {
		if c, _ := x.state(); len(c) != 0 {
			t.Errorf("%s was told of the copy", name)
		}
	}
	guest := protocol.Principal{Issuer: owner.Issuer, Subject: "u_typist", Tenant: owner.Tenant}
	if e.grantShare(shrB, id, guest.Subject, protocol.RoleTerminalTypist, time.Hour, "Grace").State != resource.OpSucceeded {
		t.Fatal("share.grant")
	}
	g := e.guestAttachFrames(id, shrB, guest, provider.AttachControl)
	// A guest is served the byte stream, which never carries a copy to a guest.
	gc := collect(g)
	_, _ = g.Write([]byte(tooLongLine("0.1", "theirs")))
	shownTo(t, "theirs-42", me, oe, ve)
	if !eventually(15*time.Second, func() bool { return gc.has("theirs-42") }) {
		t.Fatal("the guest's output never shown to the guest")
	}
	if strings.Contains(gc.text(), "\x1b]52;") {
		t.Error("the guest was sent a copy")
	}
	for name, x := range map[string]*effects{"the owner's tab": me, "a second tab": oe, "a view": ve} {
		if c, _ := x.state(); len(c) > 1 || name != "the owner's tab" && len(c) > 0 {
			t.Errorf("%s was told of a copy a guest's line made", name)
		}
	}
}

// A program's own empty clipboard write is no copy and no word of one too long: the frame
// that typed it is sent nothing on tag 12.
func TestFramesEmptyCopyIsNotTooLong(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id := e.createTerminal("empty-copy")
	mine := e.attachFrames(id, provider.AttachControl)
	me := readEffects(t, mine)
	_, _ = mine.Write([]byte("sleep 0.1; printf '\\033]52;c;\\a'; printf '\\033]52;;\\a'; echo copied-$((6*7))\r"))
	shownTo(t, "copied-42", me)
	if c, _ := me.state(); len(c) != 0 {
		t.Fatalf("an empty clipboard write was sent as %q", c)
	}
}

// A stream of frames that may type takes the page's colours, and the terminal answers a
// colour query from them; a view's stream takes none.
func TestFramesColours(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id := e.createTerminal("colours")
	mine := e.attachFrames(id, provider.AttachControl)
	view := e.attachFrames(id, provider.AttachView)
	me := readEffects(t, mine)
	readEffects(t, view)
	if !mine.CarriesColours() || view.CarriesColours() {
		t.Fatalf("colours taken: typist %v, view %v", mine.CarriesColours(), view.CarriesColours())
	}
	var c [19][3]byte
	c[1] = [3]byte{0x10, 0x20, 0x30}
	mine.Colours(wire.EncodeColours(c))
	_, _ = mine.Write([]byte(`stty -echo -icanon min 0 time 10; printf '\033]11;?\033\\'; dd bs=1 count=200 2>/dev/null | od -An -c | tr -d ' \n'; echo; stty sane; echo asked-$((6*7))` + "\r"))
	shownTo(t, "asked-42", me)
	if !me.r.has("rgb:1010/2020/3030") {
		t.Fatal("the colour query was not answered from the page's colours")
	}
}

// The planted attack: a view's attachment is given colours, the host's filter passed. The
// control: a view's attachment keeps none and passes none on.
func TestAViewKeepsNoColours(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id := e.createTerminal("view-colours")
	view := e.attachFrames(id, provider.AttachView)
	var c [19][3]byte
	view.Colours(wire.EncodeColours(c))
	view.mu.Lock()
	kept := view.colours
	view.mu.Unlock()
	if kept != nil {
		t.Fatal("a view's attachment kept the page's colours")
	}
}
