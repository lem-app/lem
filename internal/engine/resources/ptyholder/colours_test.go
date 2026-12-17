// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"bytes"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/screen"
)

// answered runs a line that asks the terminal for its background colour and prints what came
// back, its escapes as \033: the program's own count of the answers it was sent.
func answered(t *testing.T, ty *Typist, f *follower, mark string) string {
	t.Helper()
	run(t, ty, f, `stty -echo -icanon min 0 time 10; printf '\033]11;?\033\\'; dd bs=1 count=200 2>/dev/null | od -An -c | tr -d ' \n'; echo; stty sane; echo `+mark+`$((6*7))`, mark+"42")
	f.mu.Lock()
	defer f.mu.Unlock()
	return string(f.text)
}

// The planted attack: a program asks the terminal's colours. The control: it is answered once,
// from the colours of the window in use (the last to type), however many are attached; with
// none given, it is answered nothing; and a view, which may not type, gives none.
func TestColourQueriesAreAnsweredFromTheWindowInUse(t *testing.T) {
	h := realHolder(t, nil)
	if info, err := h.c.Hello(ctx(t)); err != nil || !info.Colours {
		t.Fatalf("the holder does not say it takes colours: %+v %v", info, err)
	}
	id := termID()
	h.create(id)
	a, fa := h.typist(id)
	b, fb := h.typist(id)
	a.colours, b.colours = true, true
	if got := answered(t, a, fa, "none"); bytes.Contains([]byte(got), []byte("rgb:")) {
		t.Fatalf("answered with no colours given: %q", got)
	}
	dark := screen.PageColours{{0xe0, 0xe0, 0xe0}, {0x10, 0x20, 0x30}, {0xff, 0, 0}}
	light := screen.PageColours{{0x20, 0x20, 0x20}, {0xfa, 0xfb, 0xfc}, {0, 0, 0xff}}
	if err := a.Colours(dark); err != nil {
		t.Fatal(err)
	}
	if err := b.Colours(light); err != nil {
		t.Fatal(err)
	}
	got := answered(t, a, fa, "dark")
	if n := bytes.Count([]byte(got), []byte("rgb:1010/2020/3030")); n != 1 || bytes.Contains([]byte(got), []byte("rgb:fafa")) {
		t.Fatalf("typed in the dark window: %q", got[max(0, len(got)-400):])
	}
	got = answered(t, b, fb, "light")
	if n := bytes.Count([]byte(got), []byte("rgb:fafa/fbfb/fcfc")); n != 1 {
		t.Fatalf("typed in the light window: %q", got)
	}
	// A view may not say colours: the holder refuses it.
	v, err := h.c.View(ctx(t), id)
	if err != nil {
		t.Fatal(err)
	}
	defer v.Close()
	vt := &Typist{View: *v, colours: true}
	_ = vt.Colours(dark)
	// What was already on its way to the view comes before the end.
	until := time.Now().Add(10 * time.Second)
	_ = v.SetReadDeadline(until)
	for err == nil {
		_, err = v.Next()
	}
	if !time.Now().Before(until) {
		t.Fatal("a view that said colours was not refused")
	}
}

// The tests' counted screen takes colours as the emulator's does.
func (c *counted) SetColours(pc *screen.PageColours) { c.Screen.(colourer).SetColours(pc) }

// A typist that leaves is no longer the window in use: a guest who typed and went does not go
// on colouring the answers; the owner's window, still there, does.
func TestTheWindowInUseGoesWithIt(t *testing.T) {
	h := realHolder(t, nil)
	id := termID()
	h.create(id)
	a, fa := h.typist(id)
	b, _ := h.typist(id)
	a.colours, b.colours = true, true
	dark := screen.PageColours{{0xe0, 0xe0, 0xe0}, {0x10, 0x20, 0x30}, {0xff, 0, 0}}
	light := screen.PageColours{{0x20, 0x20, 0x20}, {0xfa, 0xfb, 0xfc}, {0, 0, 0xff}}
	_ = a.Colours(dark)
	_ = b.Colours(light)
	// The owner's line waits, then asks; meanwhile the other window types and goes.
	if err := a.Input([]byte(`stty -echo -icanon min 0 time 10; read -r go; sleep 0.5; printf '\033]11;?\033\\'; dd bs=1 count=200 2>/dev/null | od -An -c | tr -d ' \n'; echo; stty sane; echo asked$((6*7))` + "\n")); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the line to wait", func() bool { return fa.saw("asked$((6*7))") })
	if err := b.Input([]byte("go\n")); err != nil {
		t.Fatal(err)
	}
	_ = b.Close()
	waitFor(t, "the answer", func() bool { return fa.saw("asked42") })
	fa.mu.Lock()
	got := string(fa.text)
	fa.mu.Unlock()
	if strings.Contains(got, "rgb:fafa") || !strings.Contains(got, "rgb:1010/2020/3030") {
		t.Fatalf("after the other window went: %q", got[max(0, len(got)-300):])
	}
}

// coloursAtWrite is a screen that notes which colours it had when it was given output.
type coloursAtWrite struct {
	Screen
	has, atWrite *screen.PageColours
}

func (c *coloursAtWrite) SetColours(pc *screen.PageColours) { c.has = pc }
func (c *coloursAtWrite) Write(p []byte) ([]byte, uint64)   { c.atWrite = c.has; return p, 0 }
func (c *coloursAtWrite) Effects() (e screen.Effects)       { return e }
func (c *coloursAtWrite) Fault() error                      { return nil }

// A window says its colours and runs a program that asks for them. The planted order: the
// program's output is there before the goroutine that gives the screen its colours has run. The
// control: the screen has them by then all the same.
func TestTheColoursAreThereBeforeTheOutputThatAsks(t *testing.T) {
	scr := &coloursAtWrite{}
	tm := &term{srv: &Server{lim: Limits{}.withDefaults()}, subs: map[*sub]struct{}{}, scr: scr, running: true}
	tm.colouring = true // the goroutine is yet to come
	s := &sub{t: tm}
	dark := screen.PageColours{{0xe0, 0xe0, 0xe0}, {0x10, 0x20, 0x30}}
	tm.coloursOf(s, dark)
	tm.inUse(s)
	tm.feed([]byte("\x1b]11;?\x1b\\"))
	if scr.atWrite == nil || *scr.atWrite != dark {
		t.Fatalf("the screen was given the question with the colours %v", scr.atWrite)
	}
}

// An attach asks the holder nothing more to know whether it takes colours: what it said at the
// last call stands, and it is asked only when it has said nothing yet.
func TestAttachAsksNoHello(t *testing.T) {
	c := &Client{Socket: filepath.Join(t.TempDir(), "none.sock")}
	if c.takesColours(ctx(t)) {
		t.Fatal("a holder that cannot be reached takes colours")
	}
	c.last.Store(&Info{Colours: true})
	if !c.takesColours(ctx(t)) {
		t.Fatal("what the holder said was asked again")
	}
}
