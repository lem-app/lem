// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"encoding/base64"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
)

// What a frame is sent for a copy of that text.
func copyOf(text string) string {
	return "\x1b]52;c;" + base64.StdEncoding.EncodeToString([]byte(text))
}

// A shell line that has the program ask for a copy of each text, after a wait.
func copyLine(wait string, texts ...string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "sleep %s", wait)
	for _, x := range texts {
		fmt.Fprintf(&b, `; printf '\033]52;c;%s\a'`, base64.StdEncoding.EncodeToString([]byte(x)))
	}
	return b.String() + "; echo copied-$((6*7))\r"
}

func (e *env) copyTerminal() (string, *TermStream, *collector) {
	e.t.Helper()
	e.made++
	id := e.createTerminal(fmt.Sprintf("t%d", e.made))
	s := e.attachAt(id, provider.AttachControl, 200, 24)
	c := collect(s)
	if !eventually(10*time.Second, func() bool { return c.snapshots() >= 1 }) {
		e.t.Fatal("no snapshot")
	}
	return id, s, c
}

func typeLine(t *testing.T, s *TermStream, c *collector, line string) {
	t.Helper()
	if _, err := s.Write([]byte(line)); err != nil {
		t.Fatal(err)
	}
	if !eventually(15*time.Second, func() bool { return c.has("copied-42") }) {
		t.Fatalf("the line did not run:\n%s", c.text())
	}
	// A copy follows the output it came in at the latest a moment after.
	time.Sleep(300 * time.Millisecond)
}

// A program's copy goes to a frame that was typed in a moment ago, and to none that was not:
// a program left running cannot write the clipboard long after the person has turned away.
func TestProgramCopyNeedsInputAMomentAgo(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	e.m.hooks.copyWindow = time.Second
	_, s, c := e.copyTerminal()
	typeLine(t, s, c, copyLine("0.1", "soon"))
	if !c.has(copyOf("soon")) {
		t.Fatalf("a copy made at once after typing did not come:\n%q", c.text())
	}
	_, s, c = e.copyTerminal()
	typeLine(t, s, c, copyLine("2.5", "late"))
	if c.has(copyOf("late")) {
		t.Fatal("a copy made long after the last key reached the frame")
	}
}

// What a frame was typed in is that frame's alone: a copy goes to the window in use, not to
// another of the owner's that shows the same terminal.
func TestProgramCopyGoesToTheFrameTypedIn(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id, s, c := e.copyTerminal()
	other := collect(e.attachAt(id, provider.AttachControl, 200, 24))
	if !eventually(10*time.Second, func() bool { return other.snapshots() >= 1 }) {
		t.Fatal("no snapshot")
	}
	typeLine(t, s, c, copyLine("0.1", "mine"))
	if !c.has(copyOf("mine")) {
		t.Fatalf("the frame typed in got no copy:\n%q", c.text())
	}
	if !eventually(5*time.Second, func() bool { return other.has("copied-42") }) {
		t.Fatal("the other frame did not see the output")
	}
	time.Sleep(300 * time.Millisecond)
	if other.has(copyOf("mine")) {
		t.Fatal("a frame nobody typed in was sent the copy")
	}
}

// What the terminal's own frame answers a program is not typing: a program that asks where
// the cursor is, and is answered, has not thereby been typed to.
func TestProgramCopyIsNotEarnedByAReply(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	e.m.hooks.copyWindow = time.Second
	_, s, c := e.copyTerminal()
	if _, err := s.Write([]byte(copyLine("2.5", "replied"))); err != nil {
		t.Fatal(err)
	}
	time.Sleep(1800 * time.Millisecond)
	// A cursor report, a focus report and a wheel turn, as the frame sends them.
	if _, err := s.Write([]byte("\x1b[12;40R\x1b[I\x1b[<64;10;5M")); err != nil {
		t.Fatal(err)
	}
	if !eventually(15*time.Second, func() bool { return c.has("copied-42") }) {
		t.Fatal("the line did not run")
	}
	time.Sleep(300 * time.Millisecond)
	if c.has(copyOf("replied")) {
		t.Fatal("a reply of the frame's counted as typing: the copy came")
	}
}

// Copies come no faster than a person makes them: a program that asks for many at once has
// the first few handed on and the rest dropped.
func TestProgramCopiesAreRated(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	_, s, c := e.copyTerminal()
	var texts []string
	for i := range 40 {
		texts = append(texts, fmt.Sprintf("burst-%02d", i))
	}
	typeLine(t, s, c, copyLine("0.1", texts...))
	n := 0
	for _, x := range texts {
		if c.has(copyOf(x)) {
			n++
		}
	}
	// The burst, and what the rate adds while the line runs.
	t.Logf("%d of %d copies came", n, len(texts))
	if n == 0 || n > CopyBurst+2 {
		t.Fatalf("%d of %d copies made at once reached the frame, want at most %d", n, len(texts), CopyBurst+2)
	}
}

// After the last guest who could type has gone, copies stay paused a while: what the guest
// started just before leaving cannot write the owner's clipboard the moment it is gone.
func TestProgramCopyStaysPausedAfterATypingGuestLeaves(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id, s, c := e.copyTerminal()
	typist := protocol.Principal{Issuer: owner.Issuer, Subject: "u_typist", Tenant: owner.Tenant}
	if e.grantShare(shrB, id, typist.Subject, protocol.RoleTerminalTypist, time.Hour, "Grace").State != resource.OpSucceeded {
		t.Fatal("share.grant")
	}
	g := e.guestAttach(id, shrB, typist, provider.AttachControl)
	gc := collect(g)
	if !eventually(10*time.Second, func() bool { return gc.snapshots() >= 1 }) {
		t.Fatal("no snapshot for the guest")
	}
	_ = g.Close()
	<-gc.eof
	typeLine(t, s, c, copyLine("0.1", "just-after"))
	if c.has(copyOf("just-after")) {
		t.Fatal("a copy came the moment the typing guest had gone")
	}
	time.Sleep(copyResumeDelay)
	c.mu.Lock()
	c.buf.Reset()
	c.mu.Unlock()
	typeLine(t, s, c, copyLine("0.1", "later"))
	if !c.has(copyOf("later")) {
		t.Fatal("copies did not come back after the guest had been gone a while")
	}
}

func bareStream(e *env) *TermStream {
	return &TermStream{m: e.m, id: "trm_none", copies: true, out: make(chan []byte, 64), done: make(chan struct{})}
}

func drained(s *TermStream) string {
	var b strings.Builder
	for {
		select {
		case p := <-s.out:
			b.Write(p[1:])
		default:
			return b.String()
		}
	}
}

// The rate is the attachment's own, whatever the holder hands on: of many copies at once the
// burst goes to the frame and the rest nowhere.
func TestCopiesPastTheRateAreDropped(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	s := bareStream(e)
	s.tokens, s.userInputAt = CopyBurst, time.Now()
	for i := range 40 {
		if !s.copied([]byte(fmt.Sprintf("burst-%02d", i))) {
			t.Fatal("ended")
		}
	}
	if n := strings.Count(drained(s), "]52;"); n != CopyBurst {
		t.Fatalf("%d of 40 copies made at once went to the frame, want %d", n, CopyBurst)
	}
}

// A copy is put into the output only where the frame's parser stands between sequences: in
// the middle of one it would be taken for a part of it, or end it.
func TestCopyWaitsForTheEndOfASequence(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	e.m.hooks.noCopyPolicy = true
	s := bareStream(e)
	if !s.output([]byte("a\x1b[3")) || !s.copied([]byte("text")) {
		t.Fatal("ended")
	}
	if got := drained(s); got != "a\x1b[3" {
		t.Fatalf("inside a sequence the frame was sent %q", got)
	}
	if !s.output([]byte("1mb")) {
		t.Fatal("ended")
	}
	if got, want := drained(s), "1mb"+copyOf("text"); !strings.HasPrefix(got, want) {
		t.Fatalf("after the sequence the frame was sent %q, want %q first", got, want)
	}
}

// A copy that could not be placed for a second is old: it is dropped, not written to the
// clipboard whenever the program next ends a sequence.
func TestCopyThatWaitedTooLongIsDropped(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	e.m.hooks.noCopyPolicy = true
	s := bareStream(e)
	if !s.output([]byte("\x1b[3")) || !s.copied([]byte("stale")) {
		t.Fatal("ended")
	}
	time.Sleep(copyHold + 200*time.Millisecond)
	if !s.output([]byte("1mb")) || !s.output([]byte("c")) {
		t.Fatal("ended")
	}
	if got := drained(s); strings.Contains(got, "]52;") {
		t.Fatalf("a copy that waited past its time was sent: %q", got)
	}
}

func TestUserInput(t *testing.T) {
	parallel(t)
	for _, c := range []struct {
		in   string
		want bool
	}{
		{"", false},
		{"a", true},
		{"\r", true},
		{"\x1b", true},
		{"\x1b[A", true},
		{"\x1b[1;5A", true},                     // Ctrl+Up
		{"\x1b[15~", true},                      // F5
		{"\x1b[Z", true},                        // Shift+Tab
		{"\x1b[200~text\x1b[201~", true},        // a paste
		{"\x1bP", true},                         // Alt+P
		{"\x1b]", true},                         // Alt+]
		{"\x1b[1;5R", true},                     // Ctrl+F3, or the cursor at 1;5
		{"\x1b[1;2R", true},                     // Shift+F3
		{"\x1b[<35;10;5M", false},               // motion, no button
		{"\x1b[<32;10;5M\x1b[<32;11;5M", false}, // a drag
		{"\x1b[<64;10;5M", false},               // the wheel
		{"\x1b[<65;10;5M", false},               // the wheel
		{"\x1b[<0;10;5M", true},                 // a press
		{"\x1b[<0;10;5m", true},                 // a release
		{"\x1b[<32;10;5M\x1b[<0;10;5m", true},   // a drag's end
		{"\x1b[<32;10;5Mx", true},
		{"\x1b[<32;10;5", true},           // cut short
		{"\x1b[M" + "\x40" + "!!", false}, // default encoding: motion
		{"\x1b[M" + "\x60" + "!!", false}, // default encoding: wheel
		{"\x1b[M" + " " + "!!", true},     // default encoding: a press
		{"\x1b[M" + "\x23" + "!!", true},  // default encoding: a release
		{"\x1b[M!", true},                 // cut short
		{"\x1b[<32;10;5M\x1b[M" + "\x40!!", false},
		{"\x1b[12;40R", false},                      // cursor position
		{"\x1b[1;1R", false},                        // cursor position, home
		{"\x1b[1;20R", false},                       // cursor position
		{"\x1b[?12;40R", false},                     // cursor position (DECXCPR)
		{"\x1b[0n", false},                          // status
		{"\x1b[?1;2c", false},                       // device attributes
		{"\x1b[>0;276;0c", false},                   // secondary device attributes
		{"\x1b[?2004;1$y", false},                   // a mode's state
		{"\x1b[4;1$y", false},                       // a mode's state
		{"\x1b[8;24;80t", false},                    // window size
		{"\x1b[I", false},                           // focus in
		{"\x1b[O", false},                           // focus out
		{"\x1b]11;rgb:0000/0000/0000\x1b\\", false}, // a colour
		{"\x1b]10;rgb:ffff/ffff/ffff\x07", false},   // a colour, BEL
		{"\x1bP>|xterm.js(5.5.0)\x1b\\", false},     // the terminal's name
		{"\x1bP1$r0m\x1b\\", false},                 // a setting
		{"\x1b[12;40R\x1b[I\x1b[<35;1;1M", false},   // several
		{"\x1b[12;40Ra", true},                      // and a key
		{"\x1b]11;rgb:0000/0000/0000", true},        // not ended
		{"\x1b[?1;2", true},                         // cut short
		{"\x1b[5n", true},
		{"\x1b[c", true},
		{"\x1b[I2", true},
	} {
		if got := userInput([]byte(c.in)); got != c.want {
			t.Errorf("%q: %v, want %v", c.in, got, c.want)
		}
	}
}

// A copy too long to take reaches a stream of output as nothing at all: no copy, and no empty
// one, which would empty the clipboard. An engine that knows nothing of the word for one too
// long, as before it, takes the same branch: an empty copy is dropped.
func TestProgramCopyTooLongIsNothingOnTheOutput(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	_, s, c := e.copyTerminal()
	typeLine(t, s, c, tooLongLine("0.1", "copied"))
	if strings.Contains(c.text(), "\x1b]52") {
		t.Fatal("a copy too long to take put a clipboard write in the output")
	}
	ts := &TermStream{m: e.m, copies: true, userInputAt: time.Now()}
	if !ts.copied(nil) || ts.copyHeld != nil {
		t.Fatal("an empty copy was kept for the output")
	}
}

// Copies too long to take, as many as copies are allowed at once, then a real one: the real
// one reaches the frame; the word of one too long costs nothing of what copies are allowed.
func TestProgramCopiesTooLongCostNothing(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	_, s, c := e.copyTerminal()
	line := "big=$(head -c 120000 /dev/zero | tr '\\0' a | base64 | tr -d '\\n'); sleep 0.1; for i in 1 2 3 4 5 6; do printf '\\033]52;c;%s\\a' \"$big\"; done; " +
		"printf '\\033]52;c;" + base64.StdEncoding.EncodeToString([]byte("real copy")) + "\\a'; echo copied-$((6*7))\r"
	typeLine(t, s, c, line)
	if !eventually(5*time.Second, func() bool { return c.has(copyOf("real copy")) }) {
		t.Fatal("a real copy after copies too long to take did not come")
	}
}
