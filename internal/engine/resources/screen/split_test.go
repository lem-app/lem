// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"flag"
	"math/rand/v2"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// What the frame's own xterm.js makes of bytes is asked of xterm.js itself,
// in node: internal/vtfidelity/split.mjs feeds each case whole and cut into
// writes at every place, and says whether its clipboard handler ran.

type splitCase struct {
	Hex  string  `json:"hex"`
	Cuts [][]int `json:"cuts,omitempty"`
	Long bool    `json:"long,omitempty"`
	// A snapshot that xterm.js is fed before Hex as the frame feeds one:
	// between the frame's own reset and its own end of a snapshot, which
	// split.mjs takes from the frame's source.
	Snapshot *string `json:"snapshot,omitempty"`
}

type splitResult struct {
	Whole []string `json:"whole"`
	Cut   *struct {
		At    string   `json:"at"`
		Found []string `json:"found"`
	} `json:"cut"`
}

func inXterm(t *testing.T, cases []splitCase) []splitResult {
	t.Helper()
	node, err := exec.LookPath("node")
	if err != nil {
		if os.Getenv("LEM_REQUIRE_NODE") != "" {
			t.Fatal("node not found and LEM_REQUIRE_NODE is set")
		}
		t.Skip("node not found")
	}
	b, err := json.Marshal(cases)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "cases.json")
	if err := os.WriteFile(path, b, 0o600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, node, "split.mjs", path)
	cmd.Dir = "../../../vtfidelity"
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("split.mjs: %v\n%s", err, stderr.String())
	}
	var results []splitResult
	t.Logf("split.mjs: %s", bytes.TrimSpace(stderr.Bytes()))
	if err := json.Unmarshal(out, &results); err != nil || len(results) != len(cases) {
		t.Fatalf("split.mjs answered for %d cases of %d: %v", len(results), len(cases), err)
	}
	return results
}

// Clipboard strings that are none until a write is cut inside a character:
// xterm.js loses a character of three or four bytes whose second or third
// byte is 0x80 when the cut falls after that byte, and reads on from the
// byte after the character. QUJD is "ABC".
var cutAttacks = []string{
	"\x1b]52\xe2\x80\x9d;c;QUJD\x07",          // the character ends the number, until it is lost
	"\x1b\xe2\x80\x9d]52;c;QUJD\x07",          // the character ends the escape, until it is lost
	"\x1b]\xe2\x80\x9d52;c;QUJD\x07",          // before the number
	"\x1b]5\xe2\x80\x9d2;c;QUJD\x1b\\",        // inside it
	"\u009d52\xe2\x80\x9d;c;QUJD\u009c",       // begun and ended in 8 bits
	"\x1b]52\xf0\x90\x80\x80;c;QUJD\x07",      // four bytes
	"\x1b]52\xf0\x9f\x80\x80;c;QUJD\x1b\\",    //
	"\x1b\xf0\x90\x80\xa0]52;c;QUJD\x07",      //
	"\x1b]52\xe1\x80\x80;c;QUJD\x07",          //
	"\x1b]52\xe2\x80\x9d\xe2\x80\x9d;c;?\x07", // two of them, and a query
	"\x1b\x00\xe2\x80\x9d\x00]52;c;QUJD\x07",  // with control characters around it
	"\x1b\xe2\x80\x9d\xe2\x80\x9d]52;;QUJD\x07",
}

// Other bytes past ASCII where a sequence's head is read, which xterm.js
// may read as no character or, cut, as one.
var cutForms = []string{
	"\x1b]52\xe2\x80;c;QUJD\x07",          // a character that broke off
	"\x1b]5\xe2\x802;c;QUJD\x07",          //
	"\x1b]52\xe0\x80\xa0\x80;c;QUJD\x07",  // no character whole, one when cut
	"\x1b]5\xe0\x80\xa0\x802;c;QUJD\x07",  //
	"\x1b\xe0\x80\xa0\x80]52;c;QUJD\x07",  //
	"\x1b\xe2\x80]52;c;QUJD\x07",          //
	"\x1b\xff]52;c;QUJD\x07",              // a byte that is none
	"\x1b]52\xff;c;QUJD\x07",              //
	"\x1b[\xe2\x80\x9d\x1b]52;c;QUJD\x07", // inside other sequences' heads
	"\x1b[3\xe2\x80\x9d8;5\x1b]52;c;QUJD\x07",
	"\x1bP\xe2\x80\x9d\x1b]52;c;QUJD\x07",
	"\x1bP1$\xe2\x80\x9dq\x1b]52;c;QUJD\x07",
	"\x1b_\xe2\x80\x9d\x1b]52;c;QUJD\x07",
	"\x1b^\xe2\x80\x9d]52;c;QUJD\x07",
	"\x1bX\xe2\x80\x9d\u009d52;c;QUJD\x07",
	"\x1b(\xe2\x80\x9d\x1b]52;c;QUJD\x07",
	"\x1b]52;c;QU\xe2\x80\x9dJD\x07", // in the text
	"\x1b]52;\xe2\x80\x9d;QUJD\x07",  // in the targets
	"\xe2\x80\x1b]52;c;QUJD\x07",     // before the string
	"\x1b]0;t\xe2\x80\x9d\x1b]52;c;QUJD\x07",
	"\x1b]0\xe2\x80\x9d;\x1b]52;c;QUJD\x07",
	"\x1b]7501\xe2\x80\x9d;state=working\x1b]52;c;QUJD\x07",
	"\x1b]52;c;QUJD\xe2\x80\x9d\x07\xe2\x80\x9d\x1b]52;c;QUJD\x07",
	// Halves of an 8-bit string opener on either side of a string that is
	// removed, which would meet where it was.
	"\xc2\u009d52;c;QUJD\u009c\x9d52;c;QUJD\u009c",
	"\xc2\u009d52;c;?\u009c\x9d52;c;QUJD\x07",
	"\xc2\x1b]52;c;QUJD\x07\x9d52;c;QUJD\x07",
	"\xe2\x80\u009d52;c;QUJD\u009c\x9d52;c;QUJD\x07",
}

// The pin for the control that no clipboard string is handed on: the bytes
// Write hands on, and the snapshot after them, given to the frame's own
// xterm.js whole, cut in two at every place, a byte at a time, and in one
// long write that xterm.js cuts itself at every place. Its clipboard
// handler never runs. The same strings as the program wrote them make it
// run, some only when cut: the attack is one, and the test would see it.
func TestNoCutMakesAClipboardString(t *testing.T) {
	type source struct {
		in   string
		kind string // raw: as written; out: as handed on; snapshot
		long bool
	}
	var cases []splitCase
	var from []source
	seen := map[string]bool{}
	add := func(src source, b []byte) {
		h := hex.EncodeToString(b)
		if seen[src.kind+h] {
			return
		}
		seen[src.kind+h] = true
		cases = append(cases, splitCase{Hex: h, Long: src.long})
		from = append(from, src)
	}
	handed := func(in string, long bool) {
		s := newScreen(t, 80, 24)
		defer s.Close()
		out, _ := s.Write([]byte(in))
		add(source{in, "out", long}, bytes.Clone(out))
		// A browser gets the snapshot after the frame's reset and then
		// the bytes after the offset; the snapshot alone is the new part.
		// Cut at every place it is the slowest to ask about, so the ones
		// asked about are those of the strings that are also asked about
		// in a long write.
		if !long {
			return
		}
		add(source{in, "snapshot", false}, s.Snapshot())
		// And what a browser is sent that attaches after any count of the
		// bytes: the frame's reset, the snapshot, the frame's end of one,
		// and what was handed on from the snapshot's offset, each in a
		// write of its own.
		for at := 1; at < len(in); at++ {
			j := newScreen(t, 80, 24)
			first, ground := j.Write([]byte(in[:at]))
			tail := bytes.Clone(first)
			snap := hex.EncodeToString(j.Snapshot())
			rest, _ := j.Write([]byte(in[at:]))
			j.Close()
			tail = append(tail, rest...)[ground:]
			cuts := []int{}
			if n := len(first) - int(ground); n > 0 && n < len(tail) {
				cuts = append(cuts, n)
			}
			if len(tail) == 0 {
				continue
			}
			h := hex.EncodeToString(tail)
			if seen["join"+snap+h] {
				continue
			}
			seen["join"+snap+h] = true
			cases = append(cases, splitCase{Hex: h, Cuts: [][]int{cuts}, Snapshot: &snap})
			from = append(from, source{in, "join", false})
		}
	}
	for _, a := range clipboardAttacks {
		in := "before " + a.in + "after\r\n"
		add(source{in, "raw", false}, []byte(in))
		handed(in, true)
	}
	for _, a := range cutAttacks {
		in := "before " + a + "after\r\n"
		add(source{in, "cut", false}, []byte(in))
		handed(in, true)
	}
	for _, a := range cutForms {
		handed("before "+a+"after\r\n", true)
	}
	for _, target := range []string{"", "c", "p", "q", "s", "0", "7", "cs0", "cpqs01234567", "x", "c;c"} {
		for _, payload := range []string{"QUJD", "?", "", "!"} {
			for _, begin := range []string{"\x1b]", "\u009d", "\x1b]\xe2\x80\x9d", "\x1b\xe2\x80\x9d]"} {
				for _, end := range []string{"\x07", "\x1b\\", "\u009c"} {
					handed("before\r\n"+begin+"52;"+target+";"+payload+end+"after\r\n", false)
				}
			}
		}
	}
	results := inXterm(t, cases)
	counts := map[string]int{}
	for i, r := range results {
		src := from[i]
		counts[src.kind]++
		got := len(r.Whole) > 0 || r.Cut != nil
		switch src.kind {
		case "raw":
			if !got {
				t.Errorf("the attack is not one: xterm.js finds no clipboard string in %q", src.in)
			}
		case "cut":
			if len(r.Whole) > 0 || r.Cut == nil {
				t.Errorf("%q: xterm.js finds %d clipboard strings in it whole, and cut: %+v; want none whole and one when cut", src.in, len(r.Whole), r.Cut)
			}
		default:
			if len(r.Whole) > 0 {
				t.Errorf("%q: the %s, fed whole to xterm.js, holds the clipboard strings %q", src.in, src.kind, r.Whole)
			}
			if r.Cut != nil {
				b, _ := hex.DecodeString(cases[i].Hex)
				t.Errorf("%q: the %s %q, cut at %s, makes xterm.js run its clipboard handler: %q", src.in, src.kind, b, r.Cut.At, r.Cut.Found)
			}
		}
	}
	t.Logf("xterm.js was fed %d strings as written, %d that are clipboard strings only when cut, %d as handed on, %d snapshots and %d snapshots with what follows them", counts["raw"], counts["cut"], counts["out"], counts["snapshot"], counts["join"])
}

// Bytes past ASCII in a sequence's head go out as CAN, and a string with
// them in its number is taken out, however the output is split across
// writes; where they are text they go out as they came.
func TestBytesPastASCIIInsideASequence(t *testing.T) {
	for _, c := range []struct{ in, want string }{
		{"\x1b\xe2\x80\x9dx", "\x1b\x18x"},
		{"\x1b(\xe2\x80\x9dB", "\x1b(\x18B"},
		{"\x1b[3\xe2\x80\x9d1m", "\x1b[3\x181m"},
		{"\x1b[\xff1m", "\x1b[\x181m"},
		{"\x1b[1 \xe2\x80q", "\x1b[1 \x18q"},
		{"\x1bP1\xc3\xa9q", "\x1bP1\x18q"},
		{"\x1b_G\xe4\xbd\xa0\x1b\\", "\x1b_G\x18\x1b\\"},
		{"\x1b]52\xe2\x80\x9d;c;QUJD\x07after", "\x1b\x18after"},
		{"\x1b]0\xe2\x80\x9d;a title\x07after", "\x1b\x18after"},
		{"\x1b]\xff0;a title\x07after", "\x1b\x18after"},
		{"\u009d0\xe2\x80\x9d;a title\u009cafter", "after"},
		{"\x1b]0;a title \xe2\x80\x9d\xff\x07", "\x1b]0;a title \xe2\x80\x9d\xff\x07"},
		{"\x1bPq\xe2\x80\x9d\x1b\\", "\x1bPq\xe2\x80\x9d\x1b\\"},
		{"\x1b[1<\xe2\x80\x9dm", "\x1b[1<\xe2\x80\x9dm"},
		{"\xe2\x80\x9d \xff", "\xe2\x80\x9d \xff"},
	} {
		in := c.in + "\r\n"
		for cut := 0; cut <= len(in); cut++ {
			s := newScreen(t, 80, 24)
			out, _ := s.Write([]byte(in[:cut]))
			got := string(out)
			out, _ = s.Write([]byte(in[cut:]))
			got += string(out)
			if got != c.want+"\r\n" {
				t.Fatalf("%q split at %d was handed on as %q, want %q", c.in, cut, got, c.want)
			}
			e := s.Effects()
			title := ""
			if e.Title != nil {
				title = *e.Title
			}
			// The one title among them is whole, and is what xterm.js
			// makes of it: the byte that is no character is not in it.
			want := ""
			if strings.HasPrefix(c.want, "\x1b]0;") {
				want = "a title \u201d"
			}
			if len(e.Clipboard) != 0 || title != want || s.Faults() != 0 {
				t.Fatalf("%q split at %d: %d clipboard writes, title %q, want %q, %d faults", c.in, cut, len(e.Clipboard), title, want, s.Faults())
			}
			s.Close()
		}
	}
}

// -splitfuzz N makes TestCutsOfRandomOutput run N random outputs; it is run
// by scripts/vt-fuzz.sh xterm, not by the gate.
var splitFuzz = flag.Int("splitfuzz", 0, "random outputs to hold to xterm.js, cut at random places")

// The same question for output nobody wrote down: the corpus's strings and
// the recordings, with bytes changed, dropped, doubled and spliced at
// random, handed on by a Screen and fed to xterm.js cut at random places.
func TestCutsOfRandomOutput(t *testing.T) {
	if *splitFuzz == 0 {
		t.Skip("run by scripts/vt-fuzz.sh xterm")
	}
	seed := uint64(time.Now().UnixNano())
	t.Logf("seed %d", seed)
	r := rand.New(rand.NewPCG(seed, 52))
	seeds := fuzzSeeds(t)
	spice := [][]byte{[]byte("\x1b]52;c;QUJD\x07"), []byte("\u009d52;c;QUJD\u009c"), []byte("\x1b]"), []byte("52;"), []byte("\xe2\x80\x9d"), []byte("\xf0\x90\x80\x80"),
		{0xe2, 0x80}, {0x80}, {0x9d}, {0xc2}, {0x1b}, {0x18}, {0x07}, []byte(";c;QUJD"), []byte("\x1b\\"), {0xff}, {0xe0, 0x80, 0xa0}}
	var cases []splitCase
	var ins [][]byte
	s := newScreen(t, 80, 24)
	for len(cases) < *splitFuzz {
		in := bytes.Clone(seeds[r.IntN(len(seeds))])
		if len(in) > 400 {
			at := r.IntN(len(in) - 400)
			in = in[at : at+400]
		}
		for n := 1 + r.IntN(6); n > 0; n-- {
			at := r.IntN(len(in) + 1)
			switch r.IntN(5) {
			case 0:
				if at < len(in) {
					in[at] = byte(r.IntN(256))
				}
			case 1:
				if at < len(in) {
					in = append(in[:at], in[at+1:]...)
				}
			default:
				add := spice[r.IntN(len(spice))]
				in = append(in[:at], append(bytes.Clone(add), in[at:]...)...)
			}
		}
		handed, _ := s.Write(in)
		out := bytes.Clone(handed)
		// xterm.js is at rest when a case begins, so the screen is too.
		handed, _ = s.Write([]byte{can})
		out = append(out, handed...)
		var cuts [][]int
		for k := 0; k < 12; k++ {
			c := []int{} // not nil: the harness reads a list
			for at := 1 + r.IntN(8); at < len(out); at += 1 + r.IntN(24) {
				c = append(c, at)
			}
			cuts = append(cuts, c)
		}
		cases = append(cases, splitCase{Hex: hex.EncodeToString(out), Cuts: cuts})
		ins = append(ins, in)
	}
	found := 0
	for i, res := range inXterm(t, cases) {
		if len(res.Whole) > 0 || res.Cut != nil {
			found++
			out, _ := hex.DecodeString(cases[i].Hex)
			t.Errorf("output %q was handed on as %q, in which xterm.js finds a clipboard string: whole %q, cut %+v", ins[i], out, res.Whole, res.Cut)
		}
	}
	t.Logf("%d random outputs, each cut 12 ways: xterm.js ran its clipboard handler for %d", len(cases), found)
}
