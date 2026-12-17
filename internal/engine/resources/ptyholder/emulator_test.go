// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/screen"
)

// The holder on the emulator it runs with, libghostty-vt, and not on the stand-in. The
// stand-in stays for what only it can do: fail on a given output.

// onEmulator says whether a test is one of TestOnTheEmulator's: its holders then keep their
// terminals in the emulator.
func onEmulator(t *testing.T) bool { return strings.HasPrefix(t.Name(), "TestOnTheEmulator/") }

// counted is the emulator's own screen with a test's account of what it handed on. The
// emulator's snapshot is VT text and says nothing of how many bytes it stands for, so the
// account rides behind it in an application string, which a terminal reads and does nothing
// with: a test can then tell whether a subscriber was sent every byte exactly once.
type counted struct {
	Screen
	ground uint64
	hash   uint64
	// What was handed on after ground.
	after []byte
	// The output held screenPanicsFrames or screenPanicsPages: making a frame, or a page,
	// panics.
	panics, pagePanics atomic.Bool
}

// The output at which a counted screen's frames, or its pages, panic.
const (
	screenPanicsFrames = "PANIC1FRAMES"
	screenPanicsPages  = "PANIC1PAGES"
)


func countedScreens(emulator NewScreen) NewScreen {
	return func(cols, rows uint16) (Screen, error) {
		s, err := emulator(cols, rows)
		if err != nil {
			return nil, err
		}
		return &counted{Screen: s, hash: fnvInit}, nil
	}
}

func (c *counted) Write(p []byte) ([]byte, uint64) {
	if bytes.Contains(p, []byte(screenPanicsFrames)) {
		c.panics.Store(true)
	}
	if bytes.Contains(p, []byte(screenPanicsPages)) {
		c.pagePanics.Store(true)
	}
	out, g := c.Screen.Write(p)
	c.after = append(c.after, out...)
	if d := g - c.ground; g > c.ground && d <= uint64(len(c.after)) {
		c.hash = fnv(c.hash, c.after[:d])
		c.after = append(c.after[:0], c.after[d:]...)
		c.ground = g
	}
	return out, g
}

func (c *counted) Snapshot() []byte {
	snap := c.Screen.Snapshot()
	if snap == nil {
		return nil
	}
	return fmt.Appendf(snap, "\x1b_account %d %d\x1b\\", c.ground, c.hash)
}

// The emulator's turns are the counted screen's: the holder asks through them when it can.
func (c *counted) Turn() func() {
	if q, ok := c.Screen.(turns); ok {
		return q.Turn()
	}
	return func() {}
}

func (c *counted) TryTurn() (func(), bool) {
	if q, ok := c.Screen.(turns); ok {
		return q.TryTurn()
	}
	return func() {}, true
}

func (c *counted) Composed() []byte {
	q, ok := c.Screen.(turns)
	if !ok {
		return c.Snapshot()
	}
	snap := q.Composed()
	if snap == nil {
		return nil
	}
	return fmt.Appendf(snap, "\x1b_account %d %d\x1b\\", c.ground, c.hash)
}

// ComposedScreen is the emulator's screen alone, marked so that a follower can tell it from
// a whole snapshot.
func (c *counted) ComposedScreen() []byte {
	q, ok := c.Screen.(screenAlone)
	if !ok {
		return c.Composed()
	}
	snap := q.ComposedScreen()
	if snap == nil {
		return nil
	}
	return fmt.Appendf(snap, "%s\x1b_account %d %d\x1b\\", screenMark, c.ground, c.hash)
}

// screenMark is in a counted screen's snapshot of the screen alone.
const screenMark = "\x1b_screen\x1b\\"

var accountRe = regexp.MustCompile(`\x1b_account (\d+) (\d+)\x1b\\$`)

// snapAccount is the offset a snapshot stands at and the hash of the output before it, as
// the stand-in or a counted screen wrote them.
func snapAccount(snap []byte) (ground, hash uint64, ok bool) {
	if bytes.HasPrefix(snap, []byte("#snap ")) {
		_, err := fmt.Sscanf(string(snap[:min(len(snap), 64)]), "#snap %d %d\n", &ground, &hash)
		return ground, hash, err == nil
	}
	m := accountRe.FindSubmatch(snap[max(0, len(snap)-80):])
	if m == nil {
		return 0, 0, false
	}
	ground, _ = strconv.ParseUint(string(m[1]), 10, 64)
	hash, _ = strconv.ParseUint(string(m[2]), 10, 64)
	return ground, hash, true
}

// The holder's own suites, on the emulator: whatever of them does not need a screen that
// fails or pads on request.
func TestOnTheEmulator(t *testing.T) {
	for _, c := range []struct {
		name string
		test func(*testing.T)
	}{
		{"CreateTypeResizeExit", TestCreateTypeResizeExit},
		{"SignalAndClose", TestSignalAndClose},
		{"SnapshotAndStreamJoinAtOneOffset", TestSnapshotAndStreamJoinAtOneOffset},
		{"ViewSubscriptionCannotTypeResizeOrSignal", TestViewSubscriptionCannotTypeResizeOrSignal},
		{"TerminalContentsNeverReachDiskOrLog", TestTerminalContentsNeverReachDiskOrLog},
		{"OutputFloodStaysWithinTheBounds", TestOutputFloodStaysWithinTheBounds},
		{"SlowSubscriberSkipsAhead", TestSlowSubscriberSkipsAhead},
		{"TerminalFloodStaysWithinTheBounds", TestTerminalFloodStaysWithinTheBounds},
		{"ViewersCannotKeepTheTypistOut", TestViewersCannotKeepTheTypistOut},
		{"StalledViewersCostTheTypistNothing", TestStalledViewersCostTheTypistNothing},
		{"SnapshotLargerThanAQueueArrivesWhole", TestSnapshotLargerThanAQueueArrivesWhole},
		{"SignalAndResizePassWaitingInput", TestSignalAndResizePassWaitingInput},
		{"LongInputArrivesWhole", TestLongInputArrivesWhole},
		{"ShellEnvironment", TestShellEnvironment},
		{"ShellsStartWithDefaultSignals", TestShellsStartWithDefaultSignals},
		{"ProviderLifecycle", TestProviderLifecycle},
		{"SweepSignalsNothingOnceTheShellIsCollected", TestSweepSignalsNothingOnceTheShellIsCollected},
		{"StoppingHolderWaitsForItsTerminalsToEnd", TestStoppingHolderWaitsForItsTerminalsToEnd},
		{"JobsOfAShellThatExitedAreLeftAlone", TestJobsOfAShellThatExitedAreLeftAlone},
	} {
		t.Run(c.name, c.test)
	}
}

// script puts a program in the terminal's home and returns the command that runs it. What
// the program writes is then in no command line, and so in no echo of one.
func (h *holderProc) script(name, body string) string {
	h.t.Helper()
	path := filepath.Join(h.root, "home", name)
	if err := os.WriteFile(path, []byte(body), 0o700); err != nil {
		h.t.Fatal(err)
	}
	return "sh " + path
}

// tap is a subscription read frame by frame, as the holder wrote it.
type tap struct {
	mu     sync.Mutex
	frames []tapped
	done   chan struct{}
}

type tapped struct {
	typ  byte
	body []byte
}

func tapOf(t *testing.T, sock, role, id string) *tap {
	t.Helper()
	c := hello(t, sock, role, id)
	tp := &tap{done: make(chan struct{})}
	go func() {
		defer close(tp.done)
		for {
			typ, body, err := readFrame(c)
			if err != nil {
				return
			}
			tp.mu.Lock()
			tp.frames = append(tp.frames, tapped{typ, body})
			tp.mu.Unlock()
		}
	}()
	return tp
}

// of is the bodies of every frame of the given types, one after another.
func (tp *tap) of(types ...byte) []byte {
	tp.mu.Lock()
	defer tp.mu.Unlock()
	var b []byte
	for _, f := range tp.frames {
		if bytes.IndexByte(types, f.typ) >= 0 {
			b = append(b, f.body...)
		}
	}
	return b
}

func (tp *tap) count(typ byte) (n int) {
	tp.mu.Lock()
	defer tp.mu.Unlock()
	for _, f := range tp.frames {
		if f.typ == typ {
			n++
		}
	}
	return n
}

func realHolder(t *testing.T, mod func(*testConfig)) *holderProc {
	return startHolder(t, func(tc *testConfig) {
		tc.Real = true
		if mod != nil {
			mod(tc)
		}
	})
}

// The pin for the control that a program's own clipboard string reaches no subscriber
// through the holder. The planted attack: a program that writes clipboard strings in every
// form the frame's parser takes, whole, cut across the holder's reads and a byte at a time.
// The control: no subscriber, a typist or a viewer, there from the start or attached after,
// is sent one, in the output or in a snapshot; the typist alone is told the text, apart.
func TestProgramClipboardStringReachesNoSubscriber(t *testing.T) {
	h := realHolder(t, nil)
	id := termID()
	h.create(id)
	ty, f := h.typist(id)
	typist := tapOf(t, h.cfg.Socket, roleType, id)
	viewer := tapOf(t, h.cfg.Socket, roleView, id)
	waitFor(t, "the taps' snapshots", func() bool { return typist.count(msgSnap) == 1 && viewer.count(msgSnap) == 1 })

	const text = "clipCANARY of the program"
	payload := base64.StdEncoding.EncodeToString([]byte(text))
	run(t, ty, f, h.script("clip.sh", `P=`+payload+`
printf 'begin\n'
printf '\033]52;c;%s\007' "$P"
sleep 0.3
printf '\033]52;c;'; sleep 0.2; printf '%s' "$P"; sleep 0.2; printf '\033'; sleep 0.2; printf '\\'
sleep 0.3
for c in $(printf '\033]52;c;%s\007' "$P" | od -An -v -to1); do printf "\\$c"; sleep 0.005; done
sleep 0.3
printf '\302\23552;c;%s\302\234' "$P"
printf '\033]2;a title \033]52;c;%s\007' "$P"
printf '\033]52;c;?\007'
printf 'between\033]0052;;%s\033\\the two\n' "$P"
echo end$((1))
`), "end1")
	h.settled(id, 1, f)
	late := tapOf(t, h.cfg.Socket, roleView, id)
	waitFor(t, "a late viewer's snapshot", func() bool {
		var head snapMsg
		late.mu.Lock()
		defer late.mu.Unlock()
		return len(late.frames) > 0 && json.Unmarshal(late.frames[0].body, &head) == nil && len(late.of2(msgSnapData)) >= head.Bytes
	})
	for name, s := range map[string]*tap{"the typist": typist, "a viewer": viewer, "a viewer that came after": late} {
		// Everything a browser would be handed: snapshots, their headers, and the output.
		sent := s.of(msgSnap, msgSnapData, msgOutput)
		for _, bad := range []string{payload, "52;c;", "0052;", text} {
			if bytes.Contains(sent, []byte(bad)) {
				i := bytes.Index(sent, []byte(bad))
				t.Errorf("%s was sent the program's clipboard string (%q): ...%q...", name, bad, sent[max(0, i-40):min(len(sent), i+60)])
			}
		}
		if name != "a viewer that came after" && !(bytes.Contains(sent, []byte("between")) && bytes.Contains(sent, []byte("the two\r\nend1"))) {
			t.Errorf("%s was not sent the output around the clipboard strings: %q", name, sent[max(0, len(sent)-300):])
		}
	}
	// The text itself goes to the typist, apart from the output, and to no viewer.
	if n := typist.count(msgCopy); n < 1 || string(typist.of(msgCopy)) != strings.Repeat(text, n) {
		t.Errorf("the typist was told of %d copies: %q", n, typist.of(msgCopy))
	}
	if viewer.count(msgCopy) != 0 || late.count(msgCopy) != 0 {
		t.Errorf("a viewer was told of the program's copy: %d, %d", viewer.count(msgCopy), late.count(msgCopy))
	}
}

// of2 is of without the lock, for a caller that holds it.
func (tp *tap) of2(typ byte) (b []byte) {
	for _, f := range tp.frames {
		if f.typ == typ {
			b = append(b, f.body...)
		}
	}
	return b
}

// A program's copy is passed to every typist as a message of its own, never to a viewer, and
// no more of them than a few a second however many the program makes.
func TestProgramCopyGoesToTypistsAlone(t *testing.T) {
	h := realHolder(t, nil)
	id := termID()
	h.create(id)
	ty, f := h.typist(id)
	_, second := h.typist(id)
	v := h.viewer(id)
	copies := func(s *follower) []string {
		s.mu.Lock()
		defer s.mu.Unlock()
		return append([]string(nil), s.copies...)
	}
	run(t, ty, f, h.script("one.sh", `printf '\033]52;c;%s\007' `+base64.StdEncoding.EncodeToString([]byte("the first copy"))+`; echo one$((1))`), "one1")
	for name, s := range map[string]*follower{"the typist": f, "a second typist": second} {
		soon(t, name+" is told of the copy", func() bool { return len(copies(s)) == 1 })
		if got := copies(s); got[0] != "the first copy" {
			t.Errorf("%s was told %q", name, got)
		}
	}
	time.Sleep(copyWindow + 100*time.Millisecond)
	// A flood of them: forty, each in a read of its own.
	run(t, ty, f, h.script("many.sh", `i=0; while [ $i -lt 40 ]; do printf '\033]52;c;%s\007' `+
		base64.StdEncoding.EncodeToString([]byte("one of many"))+`; sleep 0.01; i=$((i+1)); done; echo many$((1))`), "many1")
	time.Sleep(200 * time.Millisecond)
	if n := len(copies(f)) - 1; n < 1 || n > 2*copyBurst {
		t.Errorf("of 40 copies in under a second the typist was told of %d; the bound is %d a second", n, copyBurst)
	}
	time.Sleep(copyWindow + 100*time.Millisecond)
	before := len(copies(f))
	run(t, ty, f, h.script("last.sh", `printf '\033]52;c;%s\007' `+base64.StdEncoding.EncodeToString([]byte("the last copy"))+`; echo last$((1))`), "last1")
	soon(t, "a copy after the flood is passed on again", func() bool {
		c := copies(f)
		return len(c) == before+1 && c[before] == "the last copy"
	})
	if c := copies(v); len(c) != 0 || v.failed() != nil {
		t.Errorf("a viewer was told of the program's copies: %q (%v)", c, v.failed())
	}
	if f.saw("52;c;") || v.saw("52;c;") {
		t.Errorf("the clipboard string itself was sent on")
	}
}

// The client's end of the same rule: a copy on a view subscription is a holder gone wrong,
// and ends the subscription rather than reach whoever reads it.
func TestCopyOnAViewIsRefusedByTheClient(t *testing.T) {
	a, b := net.Pipe()
	defer a.Close()
	defer b.Close()
	go func() { _, _ = b.Write(frame(msgCopy, []byte("copied"))) }()
	if ev, err := (&View{conn: a, r: a}).Next(); err == nil || !errors.Is(err, ErrUnreachable) {
		t.Errorf("a viewer's client took a copy: %+v, %v", ev, err)
	}
}

// The forms of answer the emulator passes on, one after another and no wider than its own
// gate has them: a control sequence of numbers, a setting's or the terminal's name in a
// device control string, a colour of three hex parts, the fixed answer to OSC 7501's query.
var answerRe = regexp.MustCompile(`^(?:\x1b\]7501;\?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\|\x1b\[[<=>?]?[0-9;:]*[ $]?[@-Z\\^-~]|\x1bP[01]\$r[0-9;:]*[ "$]?[a-zA-Z]?\x1b\\|\x1bP>\|[A-Za-z0-9 ._()-]{1,48}\x1b\\|\x1b\][0-9]{1,4};(?:[0-9]{1,3};)?rgb:[0-9a-fA-F]{1,4}/[0-9a-fA-F]{1,4}/[0-9a-fA-F]{1,4}(?:\x07|\x1b\\))+$`)

// A program that gives the terminal a title, a directory and a status, and then asks every
// question whose answer could hold them, is typed answers of numbers and fixed names alone,
// and is answered at all: the answers do arrive through the holder. This shows the pair on
// what the library answers today. It does not fail when the gate on answers is taken away,
// because the library pinned here answers none of these with the program's text; what holds
// against a library that would is pinned in the emulator's package, by its test of forged
// answers and by its test of one typed at a shell through the holder.
func TestProgramIsTypedAnswersAlone(t *testing.T) {
	h := realHolder(t, nil)
	id := termID()
	h.create(id)
	ty, f := h.typist(id)
	got := filepath.Join(h.root, "home", "answers")
	run(t, ty, f, h.script("ask.sh", `stty raw -echo min 0 time 30
printf '\033]2;titleCANARY\007\033]1;iconCANARY\007\033]7;file://host/dirCANARY\007\033]7501;state=working:msg=statusCANARY\007'
printf '\033[21t\033[20t\033]2;?\007\033]7;?\007\033]0;?\007\033]7501;?\007'
printf '\033P$qCANARY\033\\\033P+q43414e415259\033\\\033P+q544e\033\\\033P$qm\033\\'
printf '\033]52;c;?\007\033]52;c;Q0FOQVJZ\007\033]52;c;?\007'
printf '\033]10;?\007\033]11;?\007\033]4;1;?\007\005'
printf '\033[c\033[>c\033[>q\033[5n\033[?u\033[?2026$p\033[H\033[6n'
dd of=`+got+` 2>/dev/null
stty sane
echo asked$((1))
`), "asked1")
	b, err := os.ReadFile(got)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(b, []byte("\x1b[1;1R")) || !bytes.Contains(b, []byte("\x1b[0n")) {
		t.Fatalf("the program was not answered where it is at all: %q", b)
	}
	if bytes.Contains(b, []byte("CANARY")) || !answerRe.Match(b) {
		t.Errorf("the program was typed more than answers of numbers and fixed names: %q", b)
	}
}

// statusAnswer is the screen's answer to OSC 7501's query, as a program reads it.
const statusAnswer = "\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\"

// A coding agent asks whether the terminal takes status reports, and reports only to one that
// answers. It is answered exactly once, in its place among the other answers, however many
// windows are open: none, a typist, or two typists and a viewer.
func TestStatusQueryIsAnsweredOnce(t *testing.T) {
	h := realHolder(t, nil)
	id := termID()
	h.create(id)
	ask := func(name string) string {
		got := filepath.Join(h.root, "home", name)
		return h.script(name+".sh", `stty raw -echo min 0 time 20
sleep 1
printf '\033[5n\033]7501;?\007\033[6n'
dd of=`+got+`.part 2>/dev/null
stty sane
mv `+got+`.part `+got+`
`)
	}
	answers := func(name string) string {
		t.Helper()
		got := filepath.Join(h.root, "home", name)
		var b []byte
		waitFor(t, name+"'s answers", func() bool {
			var err error
			b, err = os.ReadFile(got)
			return err == nil
		})
		return string(b)
	}
	once := func(name, got string) {
		t.Helper()
		if !regexp.MustCompile(`^\x1b\[0n` + regexp.QuoteMeta(statusAnswer) + `\x1b\[\d+;\d+R$`).MatchString(got) {
			t.Errorf("%s: the program was answered %q", name, got)
		}
	}
	// No window: the one that started it has gone before the program asks.
	ty, _ := h.typist(id)
	if err := ty.Input([]byte(ask("none") + "\n")); err != nil {
		t.Fatal(err)
	}
	time.Sleep(200 * time.Millisecond)
	_ = ty.Close()
	once("no window", answers("none"))

	a, fa := h.typist(id)
	run(t, a, fa, ask("one")+"; echo one$((6*7))", "one42")
	once("one window", answers("one"))

	h.typist(id)
	h.viewer(id)
	run(t, a, fa, ask("three")+"; echo three$((6*7))", "three42")
	once("three windows", answers("three"))
}

// A program that asks where the cursor is gets its answer while its output goes on: the
// answer goes to the program as soon as the screen has read the question, and waits neither
// for the rest of the output nor for any subscriber.
func TestAnswerDoesNotWaitForOutput(t *testing.T) {
	h := realHolder(t, nil)
	id := termID()
	h.create(id)
	ty, f := h.typist(id)
	// A subscriber that takes nothing: the answer must not wait for it either.
	hello(t, h.cfg.Socket, roleView, id)
	run(t, ty, f, h.script("ask.sh", `stty raw -echo
(yes 0123456789abcdef0123456789abcdef | head -c 40000000; date +%s%N >flood.end) &
sleep 0.3
a=$(date +%s%N); printf '\033[6n'; r=$(dd bs=1 count=2 2>/dev/null | od -An -c | tr -d ' \n'); b=$(date +%s%N)
wait
stty min 0 time 3; dd of=/dev/null 2>/dev/null
stty sane
echo
echo "answer=$r took=$(( (b-a)/1000000 ))ms before-the-end=$(( ($(cat flood.end)-b)/1000000 ))ms asked$((1))"
`), "asked1")
	m := regexp.MustCompile(`answer=(\S+) took=(-?\d+)ms before-the-end=(-?\d+)ms asked1`).FindStringSubmatch(f.shown())
	if m == nil {
		t.Fatalf("the program said: %q", f.shown()[max(0, len(f.shown())-300):])
	}
	took, _ := strconv.Atoi(m[2])
	left, _ := strconv.Atoi(m[3])
	t.Logf("the answer took %d ms, %d ms before the output ended", took, left)
	if m[1] != `033[` {
		t.Errorf("the answer began %q", m[1])
	}
	if left <= 0 {
		t.Errorf("the answer came %d ms after the output had ended: it waited for it (asked %d ms before)", -left, took)
	}
}

// A sequence's head that never ends, and text with no place between characters, do not keep
// a new subscriber from the terminal as it is: the emulator ends the one and makes a place in
// the other. Only a string that has gone on past what is kept does, and then the subscriber
// is given the screen from before it, told so, sent nothing from inside it, and given the
// terminal as it is once the string has ended.
func TestAttachInsideWhatTheProgramHasNotEnded(t *testing.T) {
	h := realHolder(t, func(tc *testConfig) { tc.Limits.ResyncGap = 100 * time.Millisecond })
	for _, c := range []struct {
		name, begin, end string
		held             bool
	}{
		{"the head of a control sequence", `printf '\033[1'; head -c 400000 /dev/zero | tr '\0' '0'`, `printf 'm'`, false},
		{"text with no place between two characters", `yes é | tr -d '\n' | head -c 800000`, `echo`, false},
		{"a title 100 kB long so far", `printf '\033]2;'; head -c 100000 /dev/zero | tr '\0' 't'`, `printf '\007'`, false},
		{"a title 400 kB long so far", `printf '\033]2;'; head -c 400000 /dev/zero | tr '\0' 't'`, `printf '\007'`, true},
		{"a device control string 400 kB long so far", `printf '\033Pq'; head -c 400000 /dev/zero | tr '\0' '?'`, `printf '\033\\'`, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			id := termID()
			h.create(id)
			ty, f := h.typist(id)
			run(t, ty, f, `echo up$((1))`, "up1")
			if err := ty.Input([]byte(h.script("long.sh", "stty -echo\n"+c.begin+"\nread x\n"+c.end+"\nstty echo\necho ended$((1))\n") + "\n")); err != nil {
				t.Fatal(err)
			}
			waitFor(t, "the long output", func() bool { return h.status(id).Output > 100000 })
			out := h.settled(id, 100000, f)
			ti := h.status(id)
			s := h.viewer(id)
			at, _ := s.state()
			if s.failed() != nil || s.isHeld() != c.held {
				t.Fatalf("a viewer that came then: held %v, want %v (%v); %d of %d bytes unfinished", s.isHeld(), c.held, s.failed(), ti.Unfinished, ti.Output)
			}
			if c.held {
				if at >= out-tailMax || ti.Unfinished < tailMax {
					t.Errorf("held at %d of %d bytes, %d said to be unfinished", at, out, ti.Unfinished)
				}
				time.Sleep(300 * time.Millisecond)
				if now, _ := s.state(); now != at || s.snapshots() != 1 {
					t.Errorf("the viewer was sent %d bytes from inside the string, and %d snapshots", now-at, s.snapshots())
				}
			} else if ti.Unfinished > tailMax {
				t.Errorf("%d bytes are said to be unfinished, more than are kept", ti.Unfinished)
			}
			run(t, ty, f, "", "ended1")
			total := h.settled(id, out, f, s)
			_, fh := f.state()
			if n, hsh := s.state(); n != total || hsh != fh || s.isHeld() {
				t.Errorf("the viewer has %d of %d bytes, hash %x for %x, held %v", n, total, hsh, fh, s.isHeld())
			}
			if want := map[bool]int{false: 1, true: 2}[c.held]; s.snapshots() != want {
				t.Errorf("the viewer was sent %d snapshots, want %d", s.snapshots(), want)
			}
			_ = h.c.Close(ctx(t), id)
		})
	}
}

// The emulator's own snapshot, of a terminal with all the scrollback a browser keeps and
// characters of every width in it, goes out in pieces a browser's connection can carry, each
// of whole characters, with the output after it joined at the snapshot's offset.
func TestEmulatorSnapshotGoesOutInPieces(t *testing.T) {
	h := realHolder(t, nil)
	id := termID()
	h.create(id)
	ty, f := h.typist(id)
	line := strings.Repeat("é你🎉a", 12)
	run(t, ty, f, h.script("fill.sh", `i=0; while [ $i -lt 7000 ]; do echo "$i `+line+`"; i=$((i+1)); done; echo filled$((1))`), "filled1")
	total := h.settled(id, 1, f)

	c := hello(t, h.cfg.Socket, roleView, id)
	_ = c.SetReadDeadline(time.Now().Add(30 * time.Second))
	typ, body, err := readFrame(c)
	var head snapMsg
	if err != nil || typ != msgSnap || json.Unmarshal(body, &head) != nil || head.Bytes < 800000 {
		t.Fatalf("the snapshot's header: type %d, %s, %v", typ, body, err)
	}
	var snap []byte
	pieces, split := 0, 0
	for len(snap) < head.Bytes {
		typ, body, err := readFrame(c)
		if err != nil || typ != msgSnapData {
			t.Fatalf("piece %d: type %d, %v", pieces, typ, err)
		}
		if len(body) < 1 || len(body) > SnapshotPiece || !utf8.Valid(body) {
			t.Fatalf("piece %d: %d bytes, whole characters: %v", pieces, len(body), utf8.Valid(body))
		}
		// A piece that ends where the bytes before it would have been cut inside a character.
		if len(snap)+len(body) < head.Bytes && len(body) < SnapshotPiece {
			split++
		}
		snap = append(snap, body...)
		pieces++
	}
	if len(snap) != head.Bytes || pieces < head.Bytes/SnapshotPiece || split == 0 {
		t.Errorf("%d bytes in %d pieces, of %d said; %d pieces were cut short of a character", len(snap), pieces, head.Bytes, split)
	}
	if !bytes.Contains(snap, []byte("6999 "+line)) || !utf8.Valid(snap) {
		t.Errorf("the snapshot does not hold the last line written")
	}
	g, _, ok := snapAccount(snap)
	if !ok || g != head.Offset || head.Offset > total || total-head.Offset > 8 {
		t.Errorf("the snapshot stands at %d (%v), its header says %d, the output is %d bytes", g, ok, head.Offset, total)
	}
	t.Logf("a snapshot of %d bytes in %d pieces", head.Bytes, pieces)
}

// What the emulator refuses for want of memory is a refusal like any other of the holder's:
// a terminal too large to keep is an invalid size, a machine whose screens are full is
// exhausted, and neither is the holder's failure. A resize the emulator refuses leaves the
// terminal as it was and the typist told.
func TestEmulatorRefusalsAreNotFailures(t *testing.T) {
	lim := screen.Limits{Terminal: 8 << 20, Machine: 40 << 20}
	h := realHolder(t, func(tc *testConfig) { tc.Screens = lim })
	p := &Provider{Client: h.c}
	if _, _, err := h.c.Create(ctx(t), termID(), "", 1000, 1000); CodeOf(err) != CodeInvalid {
		t.Errorf("a terminal of a million cells: %v", err)
	}
	if _, err := p.Create(ctx(t), termID(), resource.TerminalSpec{Cols: 1000, Rows: 1000}); resource.CodeOf(err) != resource.ErrInvalidArgument {
		t.Errorf("the same through the provider: %v", err)
	}
	id := termID()
	h.create(id)
	ty, f := h.typist(id)
	if err := ty.Resize(1000, 1000); err != nil {
		t.Fatal(err)
	}
	soon(t, "the typist is told the size that was kept", func() bool {
		f.mu.Lock()
		defer f.mu.Unlock()
		return f.sizes == 1 && f.cols == 80 && f.rows == 24
	})
	run(t, ty, f, `echo "size=$(stty size)" r$((1))`, "r1")
	if ti := h.status(id); ti.Cols != 80 || ti.Rows != 24 || !f.saw("size=24 80") || f.snapshots() != 1 {
		t.Errorf("after a refused resize: %+v, %q, %d snapshots", ti, f.shown(), f.snapshots())
	}

	// Terminals until the machine's screens are full: far fewer than the holder would make.
	made := 1
	var full error
	for ; made < 200 && full == nil; made++ {
		_, _, full = h.c.Create(ctx(t), termID(), "", 80, 24)
	}
	if CodeOf(full) != CodeExhausted {
		t.Fatalf("after %d terminals: %v", made, full)
	}
	if _, err := p.Create(ctx(t), termID(), resource.TerminalSpec{Cols: 80, Rows: 24}); resource.CodeOf(err) != resource.ErrTooLarge {
		t.Errorf("the same through the provider: %v", err)
	}
	st, err := h.c.Stats(ctx(t))
	if err != nil || st.Screens > lim.Machine || st.Terminals != made-1 {
		t.Errorf("%d terminals were made; %+v, %v", made-1, st, err)
	}
	if s := h.logText(); strings.Contains(s, "screen for") || strings.Contains(s, "could not") {
		t.Errorf("the holder logged a refusal as a failure:\n%s", s)
	}
	// The terminal that was there goes on.
	run(t, ty, f, `echo still$((1))`, "still1")
}

// An emulator that cannot run at all (its module is not the pinned one, or its memory is not
// counted) makes the holder one without an emulator: it says why once, in its log, and from
// then on says so to whoever asks. A pool that is closed is a holder on its way out.
func TestEmulatorThatCannotRun(t *testing.T) {
	for _, cause := range []error{screen.ErrModule, screen.ErrUncounted} {
		var logged []string
		var mu sync.Mutex
		h, _ := serveHere(t, func(cfg *Config) {
			cfg.NewScreen = func(uint16, uint16) (Screen, error) { return nil, fmt.Errorf("%w: as the emulator says it", cause) }
			cfg.Logf = func(format string, args ...any) {
				mu.Lock()
				defer mu.Unlock()
				logged = append(logged, fmt.Sprintf(format, args...))
			}
		})
		p := &Provider{Client: h.c}
		if caps := p.Capabilities(ctx(t)); !caps.Available {
			t.Errorf("%v: before any terminal was asked for: %+v", cause, caps)
		}
		for range 3 {
			if _, _, err := h.c.Create(ctx(t), termID(), "", 80, 24); CodeOf(err) != CodeUnsupported {
				t.Errorf("%v: create: %v", cause, err)
			}
		}
		if _, err := p.Create(ctx(t), termID(), resource.TerminalSpec{Cols: 80, Rows: 24}); resource.CodeOf(err) != resource.ErrUnsupported {
			t.Errorf("%v: through the provider: %v", cause, err)
		}
		if info, err := h.c.Hello(ctx(t)); err != nil || info.Emulator {
			t.Errorf("%v: the holder still says it has an emulator: %+v, %v", cause, info, err)
		}
		if caps := p.Capabilities(ctx(t)); caps.Available || caps.Reason != "terminal service has no emulator" {
			t.Errorf("%v: capabilities: %+v", cause, caps)
		}
		mu.Lock()
		said := 0
		for _, l := range logged {
			if strings.Contains(l, "cannot run") && strings.Contains(l, cause.Error()) {
				said++
			}
		}
		mu.Unlock()
		if said != 1 {
			t.Errorf("%v: the holder said so %d times: %q", cause, said, logged)
		}
	}

	h, _ := serveHere(t, func(cfg *Config) {
		cfg.NewScreen = func(uint16, uint16) (Screen, error) { return nil, screen.ErrClosed }
	})
	if _, _, err := h.c.Create(ctx(t), termID(), "", 80, 24); CodeOf(err) != CodeRefused {
		t.Errorf("a closed pool: %v", err)
	}
	if _, err := (&Provider{Client: h.c}).Create(ctx(t), termID(), resource.TerminalSpec{Cols: 80, Rows: 24}); resource.CodeOf(err) != resource.ErrUnavailable {
		t.Errorf("a closed pool, through the provider: %v", err)
	}
}

// No snapshot is not an empty one. A screen that has none to give, as the emulator has none
// when it failed twice while describing itself, leaves the subscriber waiting, and it is
// given the first there is: it is never sent a snapshot of nothing to draw as a blank screen.
func TestNoSnapshotIsNotABlankScreen(t *testing.T) {
	var none atomic.Int32
	h, _ := serveHere(t, func(cfg *Config) {
		cfg.NewScreen = func(cols, rows uint16) (Screen, error) {
			return &hooked{standIn: newStandIn(cols, rows), none: func() bool { return none.Add(-1) >= 0 }}, nil
		}
	})
	id := termID()
	h.create(id)
	ty, f := h.typist(id)
	run(t, ty, f, `echo up$((1))`, "up1")
	// More refusals than the subscriber looks again in the wait below.
	none.Store(60)
	v, err := h.c.View(ctx(t), id)
	if err != nil {
		t.Fatal(err)
	}
	defer v.Close()
	s := follow(v)
	time.Sleep(120 * time.Millisecond)
	if s.snapshots() != 0 || s.failed() != nil {
		t.Fatalf("while the screen had no snapshot the viewer was sent %d (%v)", s.snapshots(), s.failed())
	}
	h.joined(s)
	total := h.settled(id, 1, f, s)
	_, fh := f.state()
	if n, hsh := s.state(); s.failed() != nil || n != total || hsh != fh || s.snapshots() != 1 {
		t.Errorf("the viewer has %d of %d bytes, hash %x for %x, %d snapshots (%v)", n, total, hsh, fh, s.snapshots(), s.failed())
	}
	if none.Load() >= 0 {
		t.Errorf("the screen was asked %d times fewer than it refused: the test shows nothing", none.Load()+1)
	}
}

// within fails the test unless fn returns in a few seconds.
func within(t *testing.T, what string, fn func()) {
	t.Helper()
	done := make(chan struct{})
	go func() { defer close(done); fn() }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatalf("waited for a snapshot being made: %s", what)
	}
}

// A snapshot can take long to make, and waits its turn among other terminals'. While one is
// being made only that terminal's output waits: its status, a list, another subscriber's
// attach, the typist's keys, a signal and a resize, and every other terminal, go on.
func TestSnapshotBeingMadeHoldsNothingElse(t *testing.T) {
	var armed atomic.Bool
	entered, release := make(chan struct{}, 8), make(chan struct{})
	h, _ := serveHere(t, func(cfg *Config) {
		cfg.NewScreen = func(cols, rows uint16) (Screen, error) {
			return &hooked{standIn: newStandIn(cols, rows), snapshot: func() {
				if armed.Load() {
					entered <- struct{}{}
					<-release
				}
			}}, nil
		}
	})
	var once sync.Once
	free := func() { once.Do(func() { close(release) }) }
	t.Cleanup(free)
	id, other := termID(), termID()
	h.create(id)
	h.create(other)
	ty, f := h.typist(id)
	tyOther, fOther := h.typist(other)
	run(t, ty, f, `echo up$((1))`, "up1")
	home := filepath.Join(h.root, "home")
	run(t, ty, f, `sh -c 'trap "touch `+home+`/signalled; exit 0" INT; echo armed$((1)); sleep 600 & wait'`, "armed1")

	armed.Store(true)
	stuck, err := h.c.View(ctx(t), id)
	if err != nil {
		t.Fatal(err)
	}
	defer stuck.Close()
	sf := follow(stuck)
	select {
	case <-entered:
	case <-time.After(10 * time.Second):
		t.Fatal("no snapshot was begun for the viewer")
	}
	armed.Store(false)

	within(t, "the terminal's status", func() {
		if ti := h.status(id); !ti.Running || ti.Subscribers != 2 {
			t.Errorf("status: %+v", ti)
		}
	})
	within(t, "the list of terminals and the holder's account", func() {
		if _, terms, err := h.c.List(ctx(t)); err != nil || len(terms) != 2 {
			t.Errorf("list: %v, %v", terms, err)
		}
		if _, err := h.c.Stats(ctx(t)); err != nil {
			t.Error(err)
		}
	})
	within(t, "another terminal, its typist and a new terminal", func() {
		run(t, tyOther, fOther, `echo other$((1))`, "other1")
		third := termID()
		h.create(third)
		h.viewer(third)
		_ = h.c.Close(ctx(t), third)
	})
	within(t, "another subscriber's attach", func() {
		v, err := h.c.View(ctx(t), id)
		if err != nil {
			t.Error(err)
			return
		}
		t.Cleanup(func() { _ = v.Close() })
		soon(t, "the second viewer is counted", func() bool { return h.status(id).Subscribers == 3 })
	})
	within(t, "a signal, a resize and the keys after them", func() {
		if err := ty.Signal("INT"); err != nil {
			t.Error(err)
		}
		soon(t, "the signal acts", func() bool { _, err := os.Stat(filepath.Join(home, "signalled")); return err == nil })
		if err := ty.Resize(100, 30); err != nil {
			t.Error(err)
		}
		// The shell reads this at its prompt, after the job the signal ended.
		if err := ty.Input([]byte("touch " + home + "/typed\n")); err != nil {
			t.Error(err)
		}
		soon(t, "the typist's keys reach the shell", func() bool { _, err := os.Stat(filepath.Join(home, "typed")); return err == nil })
	})
	if sf.snapshots() != 0 {
		t.Fatalf("the snapshot was sent before it was made")
	}
	free()
	h.joined(sf)
	soon(t, "the resize that waited for the snapshot", func() bool { c, r := sf.size(); return c == 100 && r == 30 })
	run(t, ty, f, `echo after$((1))`, "after1")
	total := h.settled(id, 1, f, sf)
	_, fh := f.state()
	if n, hsh := sf.state(); n != total || hsh != fh || sf.failed() != nil {
		t.Errorf("the viewer has %d of %d bytes, hash %x for %x (%v)", n, total, hsh, fh, sf.failed())
	}
}

// What the reader's pace is, pinned so that a change to it is a change here: the program is
// read as fast as it writes, whatever its subscribers take. A typist that takes less than the
// program writes, alone or beside one that keeps up, falls behind once more than its lag is
// waiting, loses what waited for it and is sent the screen as it is and the output from there
// on. Nothing the program wrote is missing from what it ends with.
func TestProgramIsNotHeldBackByATypist(t *testing.T) {
	lim := Limits{SubQueue: 128 << 10, TerminalQueue: 320 << 10, MachineQueue: 512 << 10, Snapshots: 64 << 20}
	t.Run("alone", func(t *testing.T) {
		h := realHolder(t, func(tc *testConfig) { tc.Limits = lim })
		id := termID()
		h.create(id)
		ty, f := h.typist(id)
		// 400 KiB a second, of a program that writes many times that.
		f.rest.Store(int64(2500 * time.Microsecond))
		want := flood(t, ty, 40000)
		total := h.settled(id, want, f)
		fresh := h.viewer(id)
		h.settled(id, want, f, fresh)
		n, hash := f.state()
		fn, fh := fresh.state()
		f.mu.Lock()
		output, first := f.output, f.first
		f.mu.Unlock()
		if f.snapshots() < 2 || first+output >= total {
			t.Errorf("a slow typist alone was sent %d snapshots, the first at %d, and %d of %d bytes as output: the program waited for it", f.snapshots(), first, output, total)
		}
		if n != total || fn != total || hash != fh || f.failed() != nil {
			t.Errorf("the slow typist ends with %d bytes and hash %x (%v); a fresh snapshot has %d with %x; the screen %d", n, hash, f.failed(), fn, fh, total)
		}
	})
	t.Run("beside a typist that keeps up", func(t *testing.T) {
		h := realHolder(t, func(tc *testConfig) { tc.Limits = lim })
		id := termID()
		h.create(id)
		ty, fast := h.typist(id)
		slowTy, err := h.c.Type(ctx(t), id)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = slowTy.Close() })
		slow := h.joined(follow(&slowTy.View))
		// 20 KiB a second, of a program that writes a hundred times that.
		slow.rest.Store(int64(50 * time.Millisecond))
		want := flood(t, ty, 40000)
		total := h.settled(id, want, fast)
		slow.rest.Store(0)
		fresh := h.viewer(id)
		h.settled(id, want, fast, slow, fresh)
		n, hash := slow.state()
		fn, fh := fresh.state()
		kn, kh := fast.state()
		slow.mu.Lock()
		output, first := slow.output, slow.first
		slow.mu.Unlock()
		// How many snapshots it was sent is not held to one: the rule is the same for both,
		// and whichever of two typists is a queue behind while the other has nothing waiting
		// is the one resynced, were it this one for a moment on a busy machine.
		if kn != total || kh != fh || fast.failed() != nil {
			t.Errorf("the typist that keeps up has %d of %d bytes, hash %x for %x (%v)", kn, total, kh, fh, fast.failed())
		}
		if slow.snapshots() < 2 || first+output >= total {
			t.Errorf("the slow typist was sent %d snapshots, the first at %d, and %d of %d bytes as output: the program waited for it", slow.snapshots(), first, output, total)
		}
		if n != total || fn != total || hash != fh || slow.failed() != nil {
			t.Errorf("the slow typist ends with %d bytes and hash %x (%v); a fresh snapshot has %d with %x; the screen %d", n, hash, slow.failed(), fn, fh, total)
		}
	})
}

// A typist that stalled holds back neither the program nor a typist that reads: that one never
// falls behind for what waits for the other, only for its own reader on a machine too busy to
// run it, and the stalled one, once it reads again, is sent the screen as it stands.
func TestStalledTypistHoldsNoOneBack(t *testing.T) {
	lim := Limits{SubQueue: 1 << 20, TerminalQueue: 4 << 20, MachineQueue: 8 << 20, Snapshots: 64 << 20, Lag: 1 << 20}
	h := realHolder(t, func(tc *testConfig) { tc.Limits = lim })
	id := termID()
	h.create(id)
	ty, f := h.typist(id)
	stalled, err := h.c.Type(ctx(t), id)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = stalled.Close() })
	waitFor(t, "the second typist", func() bool { return h.status(id).Subscribers == 2 })
	// Nothing reads the second one.
	want := flood(t, ty, 30000)
	h.settled(id, want, f)
	if st, err := h.c.Stats(ctx(t)); err != nil || st.TypistsCrowdedOut != 0 || f.failed() != nil {
		t.Errorf("beside a stalled typist the one that reads fell behind %d times for it (%v, %v)", st.TypistsCrowdedOut, err, f.failed())
	}
	// And the stalled one did fall out, or the test shows nothing.
	late := h.joined(follow(&stalled.View))
	h.settled(id, want, late)
	if late.snapshots() < 2 {
		t.Errorf("the stalled typist was sent %d snapshots: it never fell out", late.snapshots())
	}
}

// pooled is a holder inside the test whose screens are the emulator's, in a pool the test can
// ask what it holds.
func pooled(t *testing.T, lim screen.Limits, holder Limits) (*holderProc, *screen.Pool) {
	pool := screen.NewPool(lim)
	t.Cleanup(pool.Close)
	h, _ := serveHere(t, func(cfg *Config) {
		cfg.Limits = holder
		cfg.NewScreen = countedScreens(func(cols, rows uint16) (Screen, error) {
			s, err := pool.New(cols, rows)
			if err != nil {
				return nil, err
			}
			return s, nil
		})
	})
	return h, pool
}

// A shell that cannot be started because the machine or the user has no process, terminal
// device or file left is a machine with no room, which may have room again; anything else
// is the holder's failure. The log says which, in different words.
func TestStartFailuresAreToldApart(t *testing.T) {
	var log []string
	s := &Server{cfg: Config{Logf: func(format string, args ...any) { log = append(log, fmt.Sprintf(format, args...)) }}}
	for _, c := range []struct {
		err  error
		code Code
	}{
		{&os.PathError{Op: "open", Path: "/dev/ptmx", Err: syscall.EMFILE}, CodeExhausted},
		{&os.PathError{Op: "open", Path: "/dev/ptmx", Err: syscall.ENFILE}, CodeExhausted},
		{&os.PathError{Op: "open", Path: "/dev/ptmx", Err: syscall.ENOSPC}, CodeExhausted},
		{&os.PathError{Op: "fork/exec", Path: "/bin/sh", Err: syscall.EAGAIN}, CodeExhausted},
		{&os.PathError{Op: "fork/exec", Path: "/bin/sh", Err: syscall.ENOMEM}, CodeExhausted},
		{&os.PathError{Op: "fork/exec", Path: "/bin/sh", Err: syscall.ENOENT}, CodeInternal},
		{&os.PathError{Op: "fork/exec", Path: "/bin/sh", Err: syscall.EACCES}, CodeInternal},
	} {
		if e := s.noStart("t1", c.err); e.Code != c.code {
			t.Errorf("%v is reported as %q", c.err, e.Code)
		}
	}
	full := s.noScreen("t1", fmt.Errorf("%w: an instance got no memory", screen.ErrFull))
	broken := s.noScreen("t1", errors.New("the module would not start"))
	if full.Code != CodeExhausted || broken.Code != CodeInternal {
		t.Errorf("a full pool is reported as %q and a failure as %q", full.Code, broken.Code)
	}
	if len(log) != 8 || !strings.Contains(log[0], "no process, terminal device or file left") ||
		!strings.Contains(log[5], "the shell could not be started") || !strings.Contains(log[7], "the emulator failed to make it") {
		t.Errorf("the log does not tell them apart: %q", log)
	}
}

// watch notes the most the pool, and the holder's screens by their own account, ever hold,
// until stop is called.
func watch(t *testing.T, h *holderProc, pool *screen.Pool) (stop func() (poolPeak, screensPeak uint64)) {
	var peak, screens atomic.Uint64
	c, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		for n := 0; c.Err() == nil; n++ {
			if m := pool.Memory(); m > peak.Load() {
				peak.Store(m)
			}
			if n%20 == 0 {
				if st, err := h.c.Stats(c); err == nil && st.Screens > screens.Load() {
					screens.Store(st.Screens)
				}
			}
			time.Sleep(time.Millisecond)
		}
	}()
	return func() (uint64, uint64) { cancel(); <-done; return peak.Load(), screens.Load() }
}

// The pin for the control that a flood of output stays under a terminal's memory limit
// through the holder. The planted attack: a program that writes many times what a terminal
// may hold. The control: the terminal's screen never holds more than its limit; the program
// is read no faster than the emulator takes it; and a subscriber that reads ends with every
// byte, though it may have skipped ahead on the way when it fell behind.
func TestOutputFloodStaysUnderTheTerminalLimit(t *testing.T) {
	lim := screen.Limits{Terminal: 8 << 20, Machine: 64 << 20}
	h, pool := pooled(t, lim, Limits{})
	id := termID()
	h.create(id)
	ty, f := h.typist(id)
	stop := watch(t, h, pool)
	want := flood(t, ty, 600000)
	total := h.settled(id, want, f)
	fresh := h.viewer(id)
	h.settled(id, want, f, fresh)
	peak, screens := stop()
	t.Logf("%d bytes of output; the pool held at most %d, the screen by its own account %d; the limit is %d", total, peak, screens, lim.Terminal)
	if screens > lim.Terminal || peak > 2*lim.Terminal {
		t.Errorf("the terminal's screen held %d bytes, the pool %d: the limit is %d a terminal", screens, peak, lim.Terminal)
	}
	if screens < lim.Terminal/2 {
		t.Errorf("the flood never neared the limit (%d of %d): the test shows nothing", screens, lim.Terminal)
	}
	if total < want || total > want+4096 {
		t.Errorf("the screen took %d bytes, the program wrote %d: output was dropped", total, want)
	}
	n, hash := f.state()
	if fn, fh := fresh.state(); n != total || fn != total || hash != fh {
		t.Errorf("the subscriber that read has %d bytes with hash %x after %d snapshots; a fresh snapshot %d with %x; the screen %d",
			n, hash, f.snapshots(), fn, fh, total)
	}
}

// The pin for the control that a flood of terminals stays under the machine's memory limit
// through the holder. The planted attack: as many terminals as the holder will make, every
// one flooded at once. The control: past what the machine's limit has room for a terminal is
// refused; the screens together never hold more than the limit, the oldest scrollback going
// first; and every terminal's subscriber is still sent every byte.
func TestTerminalFloodStaysUnderTheMachineLimit(t *testing.T) {
	lim := screen.Limits{Terminal: 8 << 20, Machine: 40 << 20}
	h, pool := pooled(t, lim, Limits{})
	type one struct {
		id   string
		ty   *Typist
		f    *follower
		want uint64
	}
	var all []one
	var full error
	for len(all) < 200 {
		id := termID()
		if _, _, full = h.c.Create(ctx(t), id, "", 80, 24); full != nil {
			break
		}
		ty, f := h.typist(id)
		all = append(all, one{id: id, ty: ty, f: f})
	}
	if CodeOf(full) != CodeExhausted || len(all) < 4 {
		t.Fatalf("after %d terminals: %v", len(all), full)
	}
	stop := watch(t, h, pool)
	for i := range all {
		all[i].want = flood(t, all[i].ty, 100000)
	}
	for _, o := range all {
		total := h.settled(o.id, o.want, o.f)
		if total < o.want || total > o.want+4096 {
			t.Errorf("%s: the screen took %d bytes, the program wrote %d", o.id, total, o.want)
		}
		fresh := h.viewer(o.id)
		h.settled(o.id, o.want, o.f, fresh)
		n, hash := o.f.state()
		if fn, fh := fresh.state(); n != total || fn != total || hash != fh {
			t.Errorf("%s: its subscriber has %d bytes with hash %x; a fresh snapshot %d with %x; the screen %d", o.id, n, hash, fn, fh, total)
		}
	}
	peak, screens := stop()
	t.Logf("%d terminals, %d bytes of output each; the pool held at most %d, the limit is %d", len(all), all[0].want, peak, lim.Machine)
	if peak > lim.Machine || screens > lim.Machine {
		t.Errorf("the screens held %d bytes together (%d by their own account): the machine's limit is %d", peak, screens, lim.Machine)
	}
	if peak < lim.Machine/2 {
		t.Errorf("the flood never neared the machine's limit (%d of %d): the test shows nothing", peak, lim.Machine)
	}
	if _, _, err := h.c.Create(ctx(t), termID(), "", 80, 24); CodeOf(err) != CodeExhausted {
		t.Errorf("a terminal more, after the flood: %v", err)
	}
}

// A resize the emulator takes on a terminal near its limit may cost the oldest of its
// scrollback, and nothing else: the subscribers are told the size, go on from where they
// were with no new snapshot, and a snapshot made after it stands where they stand.
func TestResizeNearTheLimitIsTaken(t *testing.T) {
	h, _ := pooled(t, screen.Limits{Terminal: 8 << 20, Machine: 64 << 20}, Limits{})
	id := termID()
	h.create(id)
	ty, f := h.typist(id)
	v := h.viewer(id)
	want := flood(t, ty, 300000)
	h.settled(id, want, f, v)
	// Either may have skipped ahead in the flood: nothing is owed to either before the resize,
	// the history it skipped sent, so that every snapshot after it is the resize's.
	waitFor(t, "every subscriber's history", func() bool { return f.owesNothing() && v.owesNothing() })
	fs, vs := f.snapshots(), v.snapshots()
	if err := ty.Resize(132, 50); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the size pushed to both", func() bool {
		c, r := f.size()
		vc, vr := v.size()
		return c == 132 && r == 50 && vc == 132 && vr == 50
	})
	run(t, ty, f, `echo "size=$(stty size)" r$((1))`, "r1")
	total := h.settled(id, want, f, v)
	fresh := h.viewer(id)
	h.settled(id, want, fresh)
	_, fh := f.state()
	if n, hsh := fresh.state(); n != total || hsh != fh || !f.saw("size=50 132") {
		t.Errorf("after the resize a fresh snapshot stands at %d of %d, hash %x for %x; the program says %q", n, total, hsh, fh, f.shown()[max(0, len(f.shown())-60):])
	}
	if f.snapshots() != fs || v.snapshots() != vs {
		st, _ := h.c.Stats(ctx(t))
		t.Errorf("the resize cost the subscribers a snapshot: %d, %d after %d, %d; owed nothing now: %v, %v; %+v", f.snapshots(), v.snapshots(), fs, vs, f.owesNothing(), v.owesNothing(), st)
	}
	if st, _ := h.c.Stats(ctx(t)); st.ScreenRestarts != 0 {
		t.Errorf("the screen failed in the resize: %+v", st)
	}
}

// A typist sent the screen alone while it was behind is sent the scrollback it skipped once it
// has kept up, though the program never stops writing for long: a program that prints a line
// every millisecond or two, as a busy log does, leaves it no pause.
func TestAReaderThatKeptUpIsSentTheScrollbackThoughTheProgramNeverPauses(t *testing.T) {
	h, _ := pooled(t, screen.Limits{}, Limits{SubQueue: 64 << 10, Lag: 64 << 10})
	id := termID()
	h.create(id)
	ty, f := h.typist(id)
	// Slow while the program floods, so that it falls behind; the program then goes straight
	// on to a line every millisecond or so.
	f.rest.Store(int64(2 * time.Millisecond))
	line := strings.Repeat("0123456789abcdef", 4)
	if err := ty.Input([]byte(h.script("steady.sh", "yes "+line+" | head -n 20000; i=0; while [ $i -lt 4000 ]; do echo \"steady $i\"; i=$((i+1)); sleep 0.001; done; echo steady-$((1))-done") + "\n")); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the screen alone", func() bool { f.mu.Lock(); defer f.mu.Unlock(); return f.screens > 0 })
	f.rest.Store(0)
	waitFor(t, "the steady lines", func() bool { return f.saw("steady 10") })
	began := time.Now()
	waitFor(t, "a whole snapshot while the program goes on", func() bool {
		f.mu.Lock()
		defer f.mu.Unlock()
		return bytes.Contains(f.lastWhole, []byte(line)) || bytes.Contains(f.text, []byte("steady-1-done"))
	})
	f.mu.Lock()
	whole, done := bytes.Contains(f.lastWhole, []byte(line)), bytes.Contains(f.text, []byte("steady-1-done"))
	f.mu.Unlock()
	if !whole || done {
		t.Fatalf("the reader kept up and had no scrollback until the program ended")
	}
	if d := time.Since(began); d > 2*time.Second {
		t.Errorf("the scrollback came %v after the reader caught up", d)
	}
}

// At the end of a slow link, a program that writes in bursts is sent as output first: after
// the first whole snapshot, those that bring back the scrollback take no more than a third of
// the bytes, or of the time, whether the bursts are a twentieth of a second apart, half a
// second or two seconds, and every pause is one.
func TestScrollbackOnASlowLinkLeavesRoomForOutput(t *testing.T) {
	if raceBuild {
		// All it judges is time, at a link's fixed pace: under the race detector the program and
		// the holder are the slow part. Other tests take slow readers through the detector.
		t.Skip("judges time")
	}
	for _, c := range []struct {
		gap    string
		atOnce bool
	}{{"0.05", false}, {"0.5", false}, {"2", false}, {"0.05", true}, {"0.5", true}, {"2", true}} {
		gap := c.gap
		name := gap
		if c.atOnce {
			// A reader that takes a snapshot whole at once, and then output at its pace: the
			// writes after a whole one wait only once buffers ahead have filled.
			name += " snapshots at once"
		}
		t.Run(name, func(t *testing.T) {
			// Each is some twenty seconds of a program's time, and they share nothing.
			t.Parallel()
			h, _ := pooled(t, screen.Limits{}, Limits{})
			id := termID()
			h.create(id)
			ty, f := h.typist(id)
			// A scrollback worth sending.
			want := flood(t, ty, 8000)
			h.settled(id, want, f)
			// About 200 KB a second: it rests 5 ms for every KiB.
			const rate = 1024 / 0.005
			f.rest.Store(int64(5 * time.Millisecond))
			f.snapAtOnce.Store(c.atOnce)
			g, _ := strconv.ParseFloat(gap, 64)
			// 1500 lines are some 140 KB, more than may wait for a reader: it falls behind.
			bursts := int(20/(g+0.05)) + 1
			began := time.Now()
			if err := ty.Input([]byte(h.script("bursts.sh", fmt.Sprintf(`n=0; while [ $n -lt %d ]; do yes "burst line $n, as long as a line of a build log that names a file and what was done to it" | head -n 1500; sleep %s; n=$((n+1)); done; echo bursts-$((1))-done`, bursts, gap)) + "\n")); err != nil {
				t.Fatal(err)
			}
			// The end may come as output or in a snapshot.
			waitFor(t, "the bursts to end", func() bool {
				f.mu.Lock()
				defer f.mu.Unlock()
				return bytes.Contains(f.text, []byte("bursts-1-done")) || bytes.Contains(f.lastSnap, []byte("bursts-1-done"))
			})
			end := time.Now()
			f.mu.Lock()
			var first time.Time
			var out uint64
			wholes := 0
			for _, w := range f.wholeLog {
				if w.at.Before(began) {
					continue
				}
				if first.IsZero() {
					first, out = w.at, w.output
					continue
				}
				wholes += w.n
			}
			out = f.output - out
			screens := f.screens
			f.mu.Unlock()
			if screens == 0 {
				t.Fatal("the reader never fell behind: the test shows nothing")
			}
			if first.IsZero() {
				t.Logf("no whole snapshot while the program wrote; %d bytes of output", out)
			} else {
				took := time.Duration(float64(wholes) / rate * float64(time.Second))
				after := end.Sub(first)
				t.Logf("after the first whole snapshot: %d bytes of output, %d of whole snapshots taking %v of %v", out, wholes, took, after)
				if wholes*3 > (int(out)+wholes)*1 && took*3 > after {
					t.Errorf("whole snapshots took %d of %d bytes and %v of %v: the scrollback is in the way of the output", wholes, int(out)+wholes, took, after)
				}
			}
			// Once the program has stopped, for longer than the last whole snapshot took and a
			// second at least, the scrollback comes, however long the wait it was owed: within
			// that and the time it takes to be taken, a few seconds more on a busy machine.
			f.mu.Lock()
			took := time.Second
			if n := len(f.wholeLog); n > 0 {
				took = max(took, time.Duration(float64(f.wholeLog[n-1].n)/rate*float64(time.Second)))
			}
			f.mu.Unlock()
			deadline := end.Add(2*took + 5*time.Second)
			for {
				f.mu.Lock()
				done := bytes.Contains(f.lastWhole, []byte("bursts-1-done"))
				f.mu.Unlock()
				if done {
					t.Logf("the scrollback came %v after the program stopped; the last whole snapshot took %v", time.Since(end).Round(time.Millisecond), took)
					break
				}
				if time.Now().After(deadline) {
					t.Fatalf("the program stopped %v ago and the scrollback has not come; the last whole snapshot took %v", time.Since(end), took)
				}
				time.Sleep(20 * time.Millisecond)
			}
		})
	}
}

// A typist that fell behind once, in a burst, and then keeps up with a program that writes a
// little at a time, faster than a millisecond apart, is sent its scrollback within a few
// seconds, whether it reads fast or slowly: the program's trickle is no measure of its link.
func TestATrickleIsNotTakenForTheLinksPace(t *testing.T) {
	for _, after := range []time.Duration{0, 2 * time.Millisecond} {
		t.Run(fmt.Sprintf("reading at %v a KiB", after), func(t *testing.T) { trickle(t, after, 0) })
	}
}

// A terminal that is opened and left alone for some seconds before its program writes is no
// slower for it: the time nothing was written is not time the first snapshot took to be taken,
// which the wait for the next one is reckoned from.
func TestATerminalLeftAloneIsNotTakenForASlowLink(t *testing.T) {
	trickle(t, 0, 4*time.Second)
}

func trickle(t *testing.T, after, alone time.Duration) {
	h, _ := pooled(t, screen.Limits{}, Limits{})
	id := termID()
	h.create(id)
	ty, f := h.typist(id)
	time.Sleep(alone)
	f.rest.Store(int64(2 * time.Millisecond))
	line := strings.Repeat("0123456789abcdef", 4)
	tick := `perl -MTime::HiRes=usleep -e '$|=1; for (1..15000) { print "tick $_\n"; usleep(700) } print "ticks-", 1, "-done\n"'`
	if err := ty.Input([]byte("yes " + line + " | head -n 22000; " + tick + "\n")); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the screen alone", func() bool { f.mu.Lock(); defer f.mu.Unlock(); return f.screens > 0 })
	f.rest.Store(int64(after))
	waitFor(t, "the ticks", func() bool { return f.saw("tick ") })
	began := time.Now()
	for {
		f.mu.Lock()
		whole, done := bytes.Contains(f.lastWhole, []byte(line)), bytes.Contains(f.text, []byte("ticks-1-done"))
		f.mu.Unlock()
		if whole {
			break
		}
		if done || time.Since(began) > 7*time.Second {
			t.Fatalf("the typist kept up for %v and had no scrollback", time.Since(began))
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Logf("the scrollback came %v after the typist caught up", time.Since(began))
}
