// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"sync"
	"testing"
)

// The shared cases of the row stream's form, which rows.js is held to as
// well (internal/control/web/test/rows.test.mjs).
const vectorsFile = "../../../../protocol/vectors/rows-v1.json"

type acceptedVector struct {
	Name    string   `json:"name"`
	Frames  []string `json:"frames"`
	Digests []string `json:"digests"`
}

type refusedVector struct {
	Name   string   `json:"name"`
	Before []string `json:"before"`
	Frame  string   `json:"frame"`
}

type rowVectors struct {
	About    string           `json:"about"`
	Accepted []acceptedVector `json:"accepted"`
	Refused  []refusedVector  `json:"refused"`
}

// scenario feeds a terminal the steps' output and takes a frame after each,
// for one reader.
// vectorPool is the pool every scenario's terminal is made in: compiling the library is
// most of a scenario's time, many seconds under the race detector, and the vectors are made
// by more than one test.
var vectorPool = sync.OnceValue(func() *Pool { return NewPool(Limits{}) })

func scenario(t *testing.T, name string, cols, rows uint16, steps ...string) acceptedVector {
	t.Helper()
	s, err := vectorPool().New(cols, rows)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	a := acceptedVector{Name: name}
	var v View
	for _, step := range steps {
		if w, h, ok := strings.Cut(step, "x"); ok && strings.HasPrefix(step, "resize ") {
			var c, r uint16
			fmt.Sscan(strings.TrimPrefix(w, "resize "), &c)
			fmt.Sscan(h, &r)
			if err := s.Resize(c, r); err != nil {
				t.Fatal(err)
			}
		} else {
			// The end of a character or a string is known at the next byte.
			s.Write([]byte(step + "\x1b[m"))
		}
		f, _, err := s.frame(v.Epoch, v.Seq, true, false, false)
		if err != nil || f == nil {
			t.Fatalf("%s: no frame after %q: %v", name, step, err)
		}
		if err := v.Apply(f); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if d := differs(t, s, &v); d != "" {
			t.Fatalf("%s: %s", name, d)
		}
		a.Frames = append(a.Frames, hex.EncodeToString(f))
		a.Digests = append(a.Digests, v.digest())
	}
	return a
}

func makeVectors(t *testing.T) rowVectors {
	// The screens' epochs, the same at each run.
	was := newEpoch
	defer func() { newEpoch = was }()
	n := uint64(0x5eed_0000_0000_0000)
	newEpoch = func() uint64 { n += 0x1_0001; return n }
	// Every change carries its digest.
	every := digestEvery
	defer func() { digestEvery = every }()
	digestEvery = 0
	vs := rowVectors{About: "Frames of the row stream, version 1 (internal/engine/resources/screen/rowwire.go): " +
		"each accepted case is frames read in order, with the SHA-256 of the view's canon after each; " +
		"each refused frame is refused by a reader that read the frames before it, and leaves its view as it was."}
	vs.Accepted = []acceptedVector{
		scenario(t, "plain text and a typed key", 20, 4, "$ ls", "\r\nREADME  go.mod\r\n$ ", "x"),
		scenario(t, "styles", 30, 3, "\x1b[1;31mbold red\x1b[0m \x1b[38;5;208m208\x1b[48;2;1;2;3mrgb bg",
			"\r\n\x1b[4:3;58;5;9mcurly\x1b[0m \x1b[7minverse\x1b[0m \x1b[2;3;9mfaint\x1b[53mover",
			"\r\n\x1b[44m\x1b[K"),
		scenario(t, "wide and joined characters", 10, 3, "a漢字b", "\r\né 👍🏽 ok", "\r\n12345678漢"),
		scenario(t, "scrolling moves rows", 12, 4, "one\r\ntwo\r\nthree\r\nfour", "\r\nfive", "\r\nsix\r\nseven",
			"\x1b[2;3r\x1b[2H\x1bM", "\x1b[r\x1b[2J"),
		scenario(t, "a link", 30, 2, "see \x1b]8;;https://example.com/a\x1b\\here\x1b]8;;\x1b\\ now"),
		scenario(t, "title, status and modes", 20, 3, "\x1b]2;a title\x1b\\", "\x1b]7501;state=working\x1b\\",
			"\x1b[?1h\x1b=\x1b[?2004h\x1b[?1004h", "\x1b[?1002h\x1b[?1006h\x1b[?25l\x1b[5 q",
			"\x1b[?1049hfull screen", "\x1b[?1049l"),
		scenario(t, "a resize sends the whole screen", 10, 3, "abc\r\ndef", "resize 12x4", "g"),
		scenario(t, "keys patch their row", 30, 3, "$ echo hello", " world", "\b\b\b\b\b\x1b[K", "\x1b[1;3H\x1b[1mE", "\x1b[2;20Hfar out"),
		scenario(t, "wide characters patched in half", 10, 2, "漢字漢字ab", "\x1b[1;2Hx", "\x1b[1;5H字", "\x1b[1;9H漢"),
		scenario(t, "colours the program set", 12, 3, "\x1b]4;1;rgb:12/34/56\x1b\\\x1b[31mred", "\x1b]10;rgb:ff/ff/00\x1b\\\x1b]11;rgb:00/00/40\x1b\\", "\x1b]12;rgb:ff/00/ff\x1b\\", "\x1b]104;1\x1b\\\x1b]110\x1b\\"),
		scenario(t, "every cell its own style, and many links", 80, 60, manyStyles(80, 60, 300)),
		scenario(t, "a scroll and a status line", 16, 5, "1 one\r\n2 two\r\n3 three\r\n4 four\r\n\x1b[7m-- INSERT --\x1b[m",
			"\x1b[1;4r\x1b[4;1H\n5 five\x1b[r\x1b[5;1H\x1b[7m-- INSERT -- 5\x1b[m"),
	}
	base := vs.Accepted[0]
	key, _ := hex.DecodeString(base.Frames[0])
	next, _ := hex.DecodeString(base.Frames[1])
	refuse := func(name string, before []string, f []byte) {
		vs.Refused = append(vs.Refused, refusedVector{Name: name, Before: before, Frame: hex.EncodeToString(f)})
	}
	edit := func(f []byte, fn func([]byte) []byte) []byte { return fn(bytes.Clone(f)) }
	none := []string{}
	one := base.Frames[:1]
	// A change whose digest is not what the rows hash to: taken, and the view marked wrong,
	// and wrong it stays until a whole frame. Readers hold this case to each other by the
	// views' canons, which carry wrong.
	{
		bad := edit(next, func(b []byte) []byte {
			// The digest comes after the head: version, flags, epoch, seq, base, cols, rows,
			// cursor x, y, flags, shape, modes, mouse, kitty.
			if b[1]&flagDigest == 0 {
				t.Fatal("the vectors' change has no digest")
			}
			r := &frameReader{b: b}
			r.u8()
			r.u8()
			r.u64()
			for range 6 {
				r.uv(1<<35-1, "")
			}
			r.u8()
			r.u8()
			r.uv(modesKnown, "")
			r.u8()
			r.u8()
			b[r.at] ^= 0xff
			return b
		})
		var v View
		for i, f := range append([]string{base.Frames[0], hex.EncodeToString(bad)}, base.Frames[2:]...) {
			b, _ := hex.DecodeString(f)
			if err := v.Apply(b); err != nil {
				t.Fatalf("a wrong digest: frame %d refused: %v", i, err)
			}
		}
		if !v.Wrong {
			t.Fatal("a wrong digest left the view right")
		}
		frames := append([]string{base.Frames[0], hex.EncodeToString(bad)}, base.Frames[2:]...)
		var w View
		var digests []string
		for _, f := range frames {
			b, _ := hex.DecodeString(f)
			_ = w.Apply(b)
			digests = append(digests, w.digest())
		}
		vs.Accepted = append(vs.Accepted, acceptedVector{Name: "a change whose digest is wrong", Frames: frames, Digests: digests})
	}
	refuse("empty", none, nil)
	refuse("version 2", none, edit(key, func(b []byte) []byte { b[0] = 2; return b }))
	refuse("an unknown flag", none, edit(key, func(b []byte) []byte { b[1] |= 32; return b }))
	refuse("cut short", none, key[:len(key)-1])
	refuse("a byte after the frame", none, append(bytes.Clone(key), 0))
	refuse("a change with no frame before it", none, next)
	refuse("a change to another frame", base.Frames[:2], next)
	// Frames written by hand from here.
	h := frameHead{key: true, seq: 1, cols: 10, rows: 3}
	line := func(runs ...Run) *Line { return &Line{Runs: runs} }
	text := func(s string) Run { return Run{Text: []byte(s)} }
	good := encodeFrame(nil, h, nil, []sentRow{{y: 0, line: line(text("ok"))}})
	refuse("a varint longer than it needs to be", none, edit(good, func(b []byte) []byte {
		// seq, after the version, the flags and the epoch.
		return append(append(b[:10:10], 0x81, 0x00), b[11:]...)
	}))
	refuse("a varint of six bytes", none, edit(good, func(b []byte) []byte {
		return append(append(b[:10:10], 0x81, 0x80, 0x80, 0x80, 0x80, 0x00), b[11:]...)
	}))
	hd := func(fn func(*frameHead)) frameHead { c := h; fn(&c); return c }
	refuse("frame 0", none, encodeFrame(nil, hd(func(h *frameHead) { h.seq = 0 }), nil, nil))
	refuse("no columns", none, encodeFrame(nil, hd(func(h *frameHead) { h.cols = 0 }), nil, nil))
	refuse("1001 columns", none, encodeFrame(nil, hd(func(h *frameHead) { h.cols = 1001 }), nil, nil))
	refuse("a key frame with a base", none, encodeFrame(nil, hd(func(h *frameHead) { h.base = 1; h.seq = 2 }), nil, nil))
	refuse("the cursor past the last column", none, encodeFrame(nil, hd(func(h *frameHead) { h.cursor.X = 10 }), nil, nil))
	refuse("an unknown cursor flag", none, encodeFrame(nil, hd(func(h *frameHead) { h.cursor.Flags = 16 }), nil, nil))
	refuse("an unknown mode", none, encodeFrame(nil, hd(func(h *frameHead) { h.modes = 256 }), nil, nil))
	refuse("mouse tracking 5", none, encodeFrame(nil, hd(func(h *frameHead) { h.mouse = 5 }), nil, nil))
	long := strings.Repeat("t", wireTitleMax+1)
	refuse("a title too long", none, encodeFrame(nil, hd(func(h *frameHead) { h.title = &long }), nil, nil))
	ctl := "a\x07b"
	refuse("a title with a control character", none, encodeFrame(nil, hd(func(h *frameHead) { h.title = &ctl }), nil, nil))
	bad := "a\xffb"
	refuse("a title that is not UTF-8", none, encodeFrame(nil, hd(func(h *frameHead) { h.title = &bad }), nil, nil))
	row := func(runs ...Run) []sentRow { return []sentRow{{y: 0, line: line(runs...)}} }
	refuse("a row wider than the screen", none, encodeFrame(nil, h, nil, row(text("0123456789x"))))
	refuse("a wide character in the last column", none, encodeFrame(nil, h, nil, row(text("012345678\x01漢"))))
	refuse("a character joined to an empty cell", none, encodeFrame(nil, h, nil, row(text("\x00\x03́"))))
	refuse("a character joined at the start of a run", none, encodeFrame(nil, h, nil, row(text("a"), Run{Style: Style{Attrs: 1}, Text: []byte("\x03́")})))
	refuse("32 characters joined to one cell", none, encodeFrame(nil, h, nil, row(text("e"+strings.Repeat("\x03́", 32)))))
	refuse("a control character in a cell", none, encodeFrame(nil, h, nil, row(text("a\x1bb"))))
	refuse("a C1 control in a cell", none, encodeFrame(nil, h, nil, row(text("a\u0085"))))
	refuse("a cell that is not UTF-8", none, encodeFrame(nil, h, nil, row(text("a\xc3"))))
	refuse("a surrogate in a cell", none, encodeFrame(nil, h, nil, row(text("a\xed\xa0\x80"))))
	refuse("an empty run", none, encodeFrame(nil, h, nil, row(text(""))))
	refuse("a link with a control character", none, encodeFrame(nil, h, nil, row(Run{Link: "https://a/\x01", Text: []byte("x")})))
	refuse("a style past the table", none, edit(encodeFrame(nil, h, nil, row(text("x"))), func(b []byte) []byte {
		// The run's style index is the fourth byte from the end.
		b[len(b)-4] = 1
		return b
	}))
	refuse("a colour of an unknown kind", none, edit(encodeFrame(nil, h, nil, row(Run{Style: Style{Fg: Color{Tag: 1, R: 3}}, Text: []byte("x")})), func(b []byte) []byte {
		i := bytes.Index(b, []byte{1, 3, 0, 0}) // fg palette 3, no bg, no underline
		b[i] = 3
		return b
	}))
	refuse("rows out of order", none, encodeFrame(nil, h, nil, []sentRow{{y: 1, line: line(text("b"))}, {y: 0, line: line(text("a"))}}))
	refuse("a row sent twice", none, encodeFrame(nil, h, nil, []sentRow{{y: 1, line: line(text("b"))}, {y: 1, line: line(text("a"))}}))
	refuse("a row past the last", none, encodeFrame(nil, h, nil, []sentRow{{y: 3, line: line(text("b"))}}))
	refuse("an unknown row flag", none, encodeFrame(nil, h, nil, []sentRow{{y: 0, line: &Line{Flags: 4}}}))
	refuse("a move in a key frame", none, encodeFrame(nil, h, []move{{0, 1, 1}}, nil))
	delta := frameHead{epoch: base.view(t).Epoch, seq: 2, base: 1, cols: base.cols(t), rows: base.rows(t)}
	refuse("a move past the last row", one, encodeFrame(nil, delta, []move{{2, 3, 2}}, nil))
	refuse("a move of no rows", one, encodeFrame(nil, delta, []move{{0, 1, 0}}, nil))
	refuse("two moves to one row", one, encodeFrame(nil, delta, []move{{0, 1, 1}, {2, 1, 1}}, nil))
	refuse("a row moved to and sent", one, encodeFrame(nil, delta, []move{{0, 1, 1}}, []sentRow{{y: 1, line: line(text("x"))}}))
	refuse("a change of another size", one, encodeFrame(nil, frameHead{epoch: delta.epoch, seq: 2, base: 1, cols: 21, rows: 4}, nil, nil))
	refuse("a change to a frame of another screen", one, encodeFrame(nil, frameHead{epoch: delta.epoch + 2, seq: 2, base: 1, cols: 20, rows: 4}, nil, nil))
	refuse("colours of an unknown kind", none, edit(encodeFrame(nil, frameHead{key: true, seq: 1, cols: 10, rows: 3, colours: &Colours{}}, nil, nil), func(b []byte) []byte {
		b[len(b)-5] = 8 // the set byte, before n, the tables and the ops
		return b
	}))
	refuse("palette entries out of order", none, edit(encodeFrame(nil, frameHead{key: true, seq: 1, cols: 10, rows: 3, colours: &Colours{Palette: map[byte]RGB{1: {}, 2: {}}}}, nil, nil), func(b []byte) []byte {
		b[len(b)-11], b[len(b)-7] = 2, 1
		return b
	}))
	refuse("a patch in a key frame", none, encodeFrame(nil, h, nil, []sentRow{{y: 0, line: line(text("x")), x: 1, patch: true}}))
	refuse("a patch past the last column", one, encodeFrame(nil, delta, nil, []sentRow{{y: 0, line: line(text("x")), x: 20, patch: true}}))
	refuse("a patch wider than the row", one, encodeFrame(nil, delta, nil, []sentRow{{y: 0, line: line(text("xyz")), x: 18, patch: true}}))
	refuse("an empty patch", one, encodeFrame(nil, delta, nil, []sentRow{{y: 0, line: line(), x: 1, patch: true}}))
	refuse("a patch after a row", one, encodeFrame(nil, delta, nil, []sentRow{{y: 1, line: line(text("a"))}, {y: 0, line: line(text("x")), x: 1, patch: true}}))
	refuse("a row after a patch of it", one, encodeFrame(nil, delta, nil, []sentRow{{y: 1, line: line(text("x")), x: 1, patch: true}, {y: 1, line: line(text("a"))}}))
	wide := acceptedVector{}
	for _, a := range vs.Accepted {
		if a.Name == "wide and joined characters" {
			wide = a
		}
	}
	wh := frameHead{epoch: wide.view(t).Epoch, seq: 2, base: 1, cols: 10, rows: 3}
	refuse("a patch that starts inside a wide character", wide.Frames[:1], encodeFrame(nil, wh, nil, []sentRow{{y: 0, line: line(text("x")), x: 2, patch: true}}))
	refuse("a patch that ends inside a wide character", wide.Frames[:1], encodeFrame(nil, wh, nil, []sentRow{{y: 0, line: line(text("xx")), x: 0, patch: true}}))
	refuse("a change to a later frame", one, encodeFrame(nil, frameHead{epoch: delta.epoch, seq: 1, base: 1, cols: 20, rows: 4}, nil, nil))
	return vs
}

// cols and rows are the size of the case's first frame.
func (a acceptedVector) cols(t *testing.T) int { return a.view(t).Cols }
func (a acceptedVector) rows(t *testing.T) int { return a.view(t).Rows }
func (a acceptedVector) view(t *testing.T) View {
	var v View
	f, _ := hex.DecodeString(a.Frames[0])
	if err := v.Apply(f); err != nil {
		t.Fatal(err)
	}
	return v
}

// TestRowVectors holds the committed cases to what this package makes and
// reads.
func TestRowVectors(t *testing.T) {
	vs := makeVectors(t)
	for _, a := range vs.Accepted {
		if a.Name != "colours the program set" {
			continue
		}
		var v View
		want := []string{"- - - 1:18,52,86", "255,255,0 0,0,64 - 1:18,52,86", "255,255,0 0,0,64 255,0,255 1:18,52,86", "- 0,0,64 255,0,255 "}
		for i, f := range a.Frames {
			b, _ := hex.DecodeString(f)
			if err := v.Apply(b); err != nil {
				t.Fatal(err)
			}
			if got := colourCanon(v.Colours); got != want[i] {
				t.Errorf("colours after step %d: %q, want %q", i, got, want[i])
			}
		}
	}
	for _, a := range vs.Accepted {
		var v View
		for i, f := range a.Frames {
			b, _ := hex.DecodeString(f)
			if err := v.Apply(b); err != nil || v.digest() != a.Digests[i] {
				t.Fatalf("%s: frame %d: %v", a.Name, i, err)
			}
		}
	}
	for _, r := range vs.Refused {
		var v View
		for _, f := range r.Before {
			b, _ := hex.DecodeString(f)
			if err := v.Apply(b); err != nil {
				t.Fatalf("%s: a frame before it refused: %v", r.Name, err)
			}
		}
		was := v.digest()
		b, _ := hex.DecodeString(r.Frame)
		if err := v.Apply(b); err == nil {
			t.Errorf("%s: taken", r.Name)
		} else if v.digest() != was {
			t.Errorf("%s: refused, and the view changed", r.Name)
		} else {
			t.Logf("%s: %v", r.Name, err)
		}
	}
	out, err := json.MarshalIndent(vs, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	out = append(out, '\n')
	if have, _ := os.ReadFile(vectorsFile); !bytes.Equal(have, out) {
		// Between the marks, for whoever means to change the cases.
		fmt.Printf("<<<VECTORS\n%s>>>VECTORS\n", out)
		t.Fatalf("%s is not what this package makes; it is printed between <<<VECTORS and >>>VECTORS", vectorsFile)
	}
}

// manyStyles paints every cell of a screen of cols by rows in a colour of its own, as a picture
// in half blocks does, and gives links cells of their own.
func manyStyles(cols, rows, links int) string {
	var b strings.Builder
	n := 0
	for y := range rows {
		fmt.Fprintf(&b, "\x1b[%d;1H", y+1)
		for x := range cols {
			if n < links {
				fmt.Fprintf(&b, "\x1b]8;;l%d\x1b\\", n)
			}
			fmt.Fprintf(&b, "\x1b[38;2;%d;%d;%dm\x1b[48;2;%d;%d;%dm\u2580", n&255, n>>8, x&255, y&255, x>>8, 7)
			if n < links {
				b.WriteString("\x1b]8;;\x1b\\")
			}
			n++
		}
	}
	return b.String()
}
