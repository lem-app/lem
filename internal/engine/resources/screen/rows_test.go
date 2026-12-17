// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

// The fidelity corpus: recorded sessions, and the sizes their terminals had.
const corpusDir = "../../../vtfidelity/testdata/corpus"

type corpusRec struct {
	Name    string `json:"name"`
	Cols    int    `json:"cols"`
	Rows    int    `json:"rows"`
	Cuts    []int  `json:"cuts"`
	Resizes []struct {
		At, Cols, Rows int
	} `json:"resizes"`
	data []byte
}

func loadCorpus(t testing.TB) []corpusRec {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(corpusDir, "corpus.json"))
	if err != nil {
		t.Fatal(err)
	}
	var m struct {
		Recordings []corpusRec `json:"recordings"`
	}
	if err := json.Unmarshal(b, &m); err != nil {
		t.Fatal(err)
	}
	for i := range m.Recordings {
		r := &m.Recordings[i]
		if r.data, err = os.ReadFile(filepath.Join(corpusDir, r.Name+".rec")); err != nil {
			t.Fatal(err)
		}
	}
	if len(m.Recordings) < 8 {
		t.Fatalf("the corpus has %d recordings", len(m.Recordings))
	}
	return m.Recordings
}

// canon is the view as one string, the same as rows.js's canon.
func (v *View) canon() string {
	var b strings.Builder
	wrong := 0
	if v.Wrong {
		wrong = 1
	}
	fmt.Fprintf(&b, "%016x %d %d %d %d\n%d %d %d %d\n%d %d %d\n%s\x1f%s\n%s", v.Epoch, v.Seq, v.Cols, v.Rows, wrong,
		v.Cursor.X, v.Cursor.Y, v.Cursor.Flags, v.Cursor.Shape, v.Modes, v.Mouse, v.Kitty, v.Title, v.Status, colourCanon(v.Colours))
	color := func(c Color) string {
		if c.Tag == 0 {
			return "0"
		}
		return fmt.Sprintf("%d,%d,%d,%d", c.Tag, c.R, c.G, c.B)
	}
	for _, l := range v.Lines {
		fmt.Fprintf(&b, "\n%d:", l.Flags)
		for x, c := range l.Cells(v.Cols) {
			if x > 0 {
				b.WriteByte(0x1e)
			}
			b.WriteString(strings.Join([]string{c.Text, strconv.Itoa(int(c.Wide)), strconv.Itoa(int(c.Style.Attrs)),
				color(c.Style.Fg), color(c.Style.Bg), color(c.Style.Underl), c.Link}, "\x1f"))
		}
	}
	return b.String()
}

func (v *View) digest() string {
	h := sha256.Sum256([]byte(v.canon()))
	return hex.EncodeToString(h[:])
}

// libraryScreen is the terminal's active screen as the library itself
// reports it, cell by cell through grid references: nothing of the render
// state or of this package's reading of the packed cell is in it.
func libraryScreen(t *testing.T, s *Screen) (lines [][]Cell, flags []byte, cx, cy int, alt bool) {
	t.Helper()
	s.mu.Lock()
	defer s.mu.Unlock()
	lines, flags = libraryLines(s, pointActive, 0, s.rows)
	cx, cy = s.t.cursor()
	return lines, flags, cx, cy, s.t.alternate()
}

// libraryLines is n rows from row y0 of the given kind of point, as the library reports
// them. The screen's lock is held.
func libraryLines(s *Screen, tag uint32, y0, n int) (lines [][]Cell, flags []byte) {
	tm, m := s.t, s.m
	tmp := m.alloc(4096)
	defer m.call("ghostty_wasm_free", tmp, 4096)
	pt, ref, out, buf := tmp, tmp+32, tmp+64, tmp+128
	u8 := func(p uint32) byte { return m.view(p, 1)[0] }
	color := func(c []byte) Color {
		switch c[0] {
		case 1:
			return Color{Tag: 1, R: c[1]}
		case 2:
			return Color{Tag: 2, R: c[1], G: c[2], B: c[3]}
		}
		return Color{}
	}
	for y := y0; y < y0+n; y++ {
		row := make([]Cell, s.cols)
		var f byte
		for x := 0; x < s.cols; x++ {
			clear(m.view(pt, 24))
			m.put32(pt, tag)
			binary.LittleEndian.PutUint16(m.view(pt+8, 2), uint16(x))
			m.put32(pt+12, uint32(y))
			m.ok("ghostty_terminal_grid_ref", tm.h, pt, ref)
			if x == 0 {
				m.ok("ghostty_grid_ref_row", ref, out)
				r := binary.LittleEndian.Uint64(m.view(out, 8))
				for _, k := range []struct {
					data uint64
					flag byte
				}{{rowDataWrap, RowWrapped}, {rowDataContinuation, RowContinuation}} {
					clear(m.view(out+8, 8))
					m.ok64("ghostty_row_get", r, k.data, uint64(out+8))
					if u8(out+8) != 0 {
						f |= k.flag
					}
				}
			}
			m.ok("ghostty_grid_ref_cell", ref, out)
			cell := binary.LittleEndian.Uint64(m.view(out, 8))
			get := func(data uint64) uint32 {
				clear(m.view(out+8, 8))
				m.ok64("ghostty_cell_get", cell, data, uint64(out+8))
				return m.u32(out + 8)
			}
			c := &row[x]
			switch get(3) { // GHOSTTY_CELL_DATA_WIDE
			case wideWide:
				c.Wide = 1
			case wideTail:
				c.Wide = 2
				continue
			case wideHead:
				c.Wide = 3
			}
			switch get(2) { // GHOSTTY_CELL_DATA_CONTENT_TAG
			case tagBgPalette:
				c.Style.Bg = Color{Tag: 1, R: byte(get(10))}
				continue
			case tagBgRGB:
				v := get(11)
				c.Style.Bg = Color{Tag: 2, R: byte(v), G: byte(v >> 8), B: byte(v >> 16)}
				continue
			}
			m.ok("ghostty_grid_ref_style", ref, out+16)
			st := m.view(out+16, 16)
			c.Style = Style{Attrs: binary.LittleEndian.Uint16(st[12:]) & wireStyleAttrsK, Fg: color(st[0:4]), Bg: color(st[4:8]), Underl: color(st[8:12])}
			if c.Wide != 3 {
				m.ok("ghostty_grid_ref_graphemes", ref, buf, 64, out+40)
				n := m.u32(out + 40)
				for i := uint32(0); i < min(n, 1+wireJoinMax); i++ {
					r := rune(m.u32(buf + 4*i))
					if control(r) || !utf8.ValidRune(r) {
						r = utf8.RuneError
					}
					c.Text += string(r)
				}
			}
			if get(7) != 0 { // GHOSTTY_CELL_DATA_HAS_HYPERLINK
				if int32(m.call("ghostty_grid_ref_hyperlink_uri", ref, buf+256, 3000, out+44)) == 0 {
					n := m.u32(out + 44)
					l := string(m.view(buf+256, n))
					ok := n > 0 && n <= wireLinkMax && utf8.ValidString(l)
					for _, r := range l {
						ok = ok && !control(r)
					}
					if ok {
						c.Link = l
					}
				}
			}
		}
		lines = append(lines, row)
		flags = append(flags, f)
	}
	return lines, flags
}

// differs says where a view is not the library's screen.
func differs(t *testing.T, s *Screen, v *View) string {
	lines, flags, cx, cy, alt := libraryScreen(t, s)
	if v.Rows != len(lines) || v.Cols != s.cols {
		return fmt.Sprintf("the view is %dx%d, the screen %dx%d", v.Cols, v.Rows, s.cols, len(lines))
	}
	for y, want := range lines {
		if v.Lines[y].Flags != flags[y] {
			return fmt.Sprintf("row %d: flags %d, the library's %d", y, v.Lines[y].Flags, flags[y])
		}
		got := v.Lines[y].Cells(v.Cols)
		for x := range got {
			if got[x].Wide == 2 {
				got[x] = Cell{Wide: 2}
			}
			if got[x] != want[x] {
				return fmt.Sprintf("row %d col %d: %+v, the library's %+v", y, x, got[x], want[x])
			}
		}
	}
	if v.Cursor.Flags&CursorInView != 0 && (v.Cursor.X != cx || v.Cursor.Y != cy) {
		return fmt.Sprintf("cursor at %d,%d, the library's at %d,%d", v.Cursor.X, v.Cursor.Y, cx, cy)
	}
	if (v.Modes&ModeAltScreen != 0) != alt {
		return fmt.Sprintf("alternate screen %v, the library's %v", !alt, alt)
	}
	return ""
}

type viewer struct {
	every int
	// Always asks from nothing: every frame it gets is a key frame.
	fresh  bool
	v      View
	frames int
	keys   int
	bytes  int
}

// A recorded run of the row stream, for the browser's reader to be held to.
type streamCase struct {
	Name    string   `json:"name"`
	Frames  []string `json:"frames"`
	Digests []string `json:"digests"`
}

// TestRowsMatchTheLibrary feeds each recording of the fidelity corpus to a
// terminal in pieces of random sizes, and at random places takes frames for
// readers that ask at different rates: every place, every third, every
// seventeenth, and one that always asks from nothing. Each reader's view,
// the frames it was sent applied in order, is compared cell by cell with the
// screen the library itself reports.
func TestRowsMatchTheLibrary(t *testing.T) {
	seed := uint64(time.Now().UnixNano())
	if s := os.Getenv("LEM_ROWS_SEED"); s != "" {
		seed, _ = strconv.ParseUint(s, 10, 64)
	}
	t.Logf("seed %d (LEM_ROWS_SEED)", seed)
	rng := rand.New(rand.NewPCG(seed, 0))
	var streams []streamCase
	// One pool for every recording: compiling the library is most of a recording's time, many seconds
	// under the race detector, and each recording has a terminal of its own all the same.
	p := NewPool(Limits{})
	defer p.Close()
	for _, rec := range loadCorpus(t) {
		streams = append(streams, rowsAgainstLibrary(t, p, rng, rec))
	}
	agreeJS(t, streams, mutated(t, rng, streams))
}

func rowsAgainstLibrary(t *testing.T, p *Pool, rng *rand.Rand, rec corpusRec) streamCase {
	s, err := p.New(uint16(rec.Cols), uint16(rec.Rows))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	// Places: random ones, the idle ones, each resize and the end.
	// Under the race detector, fewer random places: the idle ones, each resize and the end are
	// all still taken, and the whole run is had without it.
	places := []int{len(rec.data)}
	for range max(10, raceShare(40)) {
		places = append(places, rng.IntN(len(rec.data)+1))
	}
	places = append(places, rec.Cuts...)
	for _, r := range rec.Resizes {
		places = append(places, r.At)
	}
	slices.Sort(places)
	places = slices.Compact(places)
	viewers := []*viewer{{every: 1}, {every: 3}, {every: 17}, {every: 2, fresh: true}}
	sc := streamCase{Name: rec.Name}
	fed, ri := 0, 0
	for i, at := range places {
		for fed < at {
			n := min(at-fed, 1+rng.IntN(4096))
			s.Write(rec.data[fed : fed+n])
			fed += n
		}
		for ri < len(rec.Resizes) && rec.Resizes[ri].At <= fed {
			r := rec.Resizes[ri]
			if err := s.Resize(uint16(r.Cols), uint16(r.Rows)); err != nil {
				t.Fatalf("%s: resize to %dx%d: %v", rec.Name, r.Cols, r.Rows, err)
			}
			ri++
		}
		for k, vw := range viewers {
			if i%vw.every != 0 && i != len(places)-1 {
				continue
			}
			since := vw.v.Seq
			if vw.fresh {
				since = 0
				vw.v = View{}
			}
			f, seq, err := s.frame(vw.v.Epoch, since, true, false, false)
			if err != nil {
				t.Fatalf("%s: frame: %v", rec.Name, err)
			}
			if f == nil {
				if seq != vw.v.Seq {
					t.Fatalf("%s at %d: no frame for a reader at %d, and the screen is at %d", rec.Name, at, vw.v.Seq, seq)
				}
				continue
			}
			if err := vw.v.Apply(f); err != nil {
				t.Fatalf("%s at %d, reader %d: its own frame refused: %v", rec.Name, at, k, err)
			}
			if vw.v.Wrong {
				t.Fatalf("%s at %d, reader %d: the frame's digest is not the view's", rec.Name, at, k)
			}
			vw.frames++
			vw.bytes += len(f)
			if f[1]&flagKey != 0 {
				vw.keys++
			}
			if d := differs(t, s, &vw.v); d != "" {
				t.Fatalf("%s after %d bytes, reader %d (every %d, frame %d from %d): %s", rec.Name, at, k, vw.every, seq, since, d)
			}
			if k == 0 {
				sc.Frames = append(sc.Frames, hex.EncodeToString(f))
				sc.Digests = append(sc.Digests, vw.v.digest())
			}
		}
	}
	for k, vw := range viewers {
		t.Logf("%s: reader %d took %d frames, %d of them whole, %d bytes", rec.Name, k, vw.frames, vw.keys, vw.bytes)
	}
	if viewers[0].keys != 1+len(rec.Resizes) {
		t.Errorf("%s: the reader at every place was sent the whole screen %d times; once and at each of %d resizes", rec.Name, viewers[0].keys, len(rec.Resizes))
	}
	return sc
}

// A mutated case is frames a reader takes, then one more that may be refused.
type mutatedCase struct {
	Before []string `json:"before"`
	Frame  string   `json:"frame"`
	// What the Go reader made of it: "" when refused, else the view's digest.
	digest string
}

// mutated makes frames that are wrong in small ways from the corpus's.
func mutated(t *testing.T, rng *rand.Rand, streams []streamCase) []mutatedCase {
	var out []mutatedCase
	// Under the race detector, an eighth of the frames: each way of making one wrong is still
	// tried many times, and every one of them without it.
	for range raceShare(4000) {
		sc := streams[rng.IntN(len(streams))]
		k := rng.IntN(len(sc.Frames))
		f, _ := hex.DecodeString(sc.Frames[k])
		f = slices.Clone(f)
		switch rng.IntN(6) {
		case 0:
			f[rng.IntN(len(f))] ^= byte(1 << rng.IntN(8))
		case 1:
			f = f[:rng.IntN(len(f))]
		case 2:
			i := rng.IntN(len(f) + 1)
			f = slices.Insert(f, i, byte(rng.IntN(256)))
		case 3:
			if len(f) > 1 {
				i := rng.IntN(len(f) - 1)
				f = slices.Delete(f, i, i+1)
			}
		case 4:
			f[rng.IntN(len(f))] = byte(rng.IntN(256))
		case 5:
			// A frame applied to the wrong base.
			if k > 0 {
				k--
			}
		}
		c := mutatedCase{Before: sc.Frames[:k], Frame: hex.EncodeToString(f)}
		var v View
		for _, b := range c.Before {
			bb, _ := hex.DecodeString(b)
			if err := v.Apply(bb); err != nil {
				t.Fatalf("a recorded frame refused: %v", err)
			}
		}
		was := v.digest()
		if err := v.Apply(f); err == nil {
			c.digest = v.digest()
			// What a reader holds is a screen: sent whole, it is the same.
			again := View{}
			err := again.Apply(keyFrameOf(&v))
			again.Wrong = v.Wrong
			if err != nil || again.digest() != c.digest {
				t.Fatalf("a view sent whole is not itself: %v", err)
			}
		} else if v.digest() != was {
			t.Fatalf("a refused frame changed the view: %v", err)
		}
		out = append(out, c)
	}
	return out
}

// keyFrameOf is the whole of a view as one frame.
func keyFrameOf(v *View) []byte {
	h := frameHead{key: true, epoch: v.Epoch, seq: v.Seq, cols: v.Cols, rows: v.Rows, cursor: v.Cursor, modes: v.Modes, mouse: v.Mouse, kitty: v.Kitty}
	if !sameColours(v.Colours, Colours{}) {
		h.colours = &v.Colours
	}
	if v.Title != "" {
		h.title = &v.Title
	}
	if v.Status != "" {
		h.status = &v.Status
	}
	var rows []sentRow
	for y := range v.Lines {
		if l := &v.Lines[y]; l.Flags != 0 || len(l.Runs) > 0 {
			rows = append(rows, sentRow{y: y, line: l})
		}
	}
	return encodeFrame(nil, h, nil, rows)
}

// agreeJS has rows.js read the same frames: the streams in order, and each
// mutated frame after the frames before it. It must make the same views, and
// refuse the same frames.
func agreeJS(t *testing.T, streams []streamCase, cases []mutatedCase) {
	node, err := exec.LookPath("node")
	if err != nil {
		if os.Getenv("LEM_REQUIRE_NODE") != "" {
			t.Fatal("node not found and LEM_REQUIRE_NODE is set")
		}
		t.Skip("node not found")
	}
	b, err := json.Marshal(map[string]any{"streams": streams, "cases": cases})
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "rows.json")
	if err := os.WriteFile(path, b, 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(node, "internal/control/web/test/rows-agree.mjs", path)
	cmd.Dir = "../../../.."
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("rows-agree.mjs: %v\n%s", err, stderr.String())
	}
	var js struct {
		Streams [][]string `json:"streams"`
		Cases   []string   `json:"cases"`
	}
	if err := json.Unmarshal(out, &js); err != nil {
		t.Fatalf("rows-agree.mjs: %v", err)
	}
	if len(js.Streams) != len(streams) || len(js.Cases) != len(cases) {
		t.Fatalf("rows-agree.mjs answered %d streams and %d cases of %d and %d", len(js.Streams), len(js.Cases), len(streams), len(cases))
	}
	for i, sc := range streams {
		if !slices.Equal(js.Streams[i], sc.Digests) {
			t.Errorf("%s: the browser's reader made other views of the same frames", sc.Name)
		}
	}
	refused := 0
	for i, c := range cases {
		if js.Cases[i] != c.digest {
			t.Errorf("mutated frame %d (%s): Go %q, JS %q", i, c.Frame, c.digest, js.Cases[i])
		}
		if c.digest == "" {
			refused++
		}
	}
	t.Logf("Go and JS agree on %d streams and %d mutated frames, %d of them refused: %s", len(streams), len(cases), refused, strings.TrimSpace(stderr.String()))
}

func colourCanon(c Colours) string {
	rgb := func(x *RGB) string {
		if x == nil {
			return "-"
		}
		return fmt.Sprintf("%d,%d,%d", x.R, x.G, x.B)
	}
	parts := []string{}
	for i := 0; i < 256; i++ {
		if x, ok := c.Palette[byte(i)]; ok {
			parts = append(parts, fmt.Sprintf("%d:%s", i, rgb(&x)))
		}
	}
	return rgb(c.Fg) + " " + rgb(c.Bg) + " " + rgb(c.Cursor) + " " + strings.Join(parts, " ")
}

// nodeOf is the page row y of the screen is in, as the library's grid reference names it.
func nodeOf(s *Screen, y int) uint32 {
	s.mu.Lock()
	defer s.mu.Unlock()
	m := s.m
	tmp := m.alloc(64)
	defer m.call("ghostty_wasm_free", tmp, 64)
	clear(m.view(tmp, pointSize))
	m.put32(tmp, pointActive)
	m.put32(tmp+pointY, uint32(y))
	m.ok("ghostty_terminal_grid_ref", s.t.h, tmp, tmp+32)
	return m.u32(tmp + 32)
}

// A style's number means something only in its page: two rows of the same characters and the
// same style number in two pages are not the same row. The planted case: a red row in one
// page is read, then a blue one of the same characters in the next, whose style has the same
// number there.
func TestRowsInTwoPagesAreNotTakenForEachOther(t *testing.T) {
	p := NewPool(Limits{})
	defer p.Close()
	s, _ := p.New(20, 10)
	boundary := -1
	for i := 0; i < 200000 && boundary < 0; i++ {
		s.Write(fmt.Appendf(nil, "plain %d\r\n", i))
		if i%10 == 9 && nodeOf(s, 0) != nodeOf(s, 9) {
			for y := 1; y < 10; y++ {
				if nodeOf(s, y) != nodeOf(s, 0) {
					boundary = y
					break
				}
			}
		}
	}
	if boundary < 0 {
		t.Fatal("the screen never spanned two pages")
	}
	var v View
	take := func() {
		f, _, err := s.Frame(v.Epoch, v.Seq)
		if err != nil {
			t.Fatal(err)
		}
		if f != nil {
			if err := v.Apply(f); err != nil {
				t.Fatal(err)
			}
		}
		if d := differs(t, s, &v); d != "" {
			t.Fatal(d)
		}
	}
	s.Write([]byte("\x1b[1;1H\x1b[2K\x1b[31mXX\x1b[m"))
	take()
	s.Write(fmt.Appendf(nil, "\x1b[%d;1H\x1b[2K\x1b[34mXX\x1b[m", boundary+1))
	take()
	t.Logf("pages meet at row %d", boundary)
}

// Frames that change nothing, made for subscribers that come again and again, push no
// reader's base out of the frames kept.
func TestMintedFramesKeepEveryBase(t *testing.T) {
	p := NewPool(Limits{})
	defer p.Close()
	s, _ := p.New(20, 5)
	s.Write([]byte("one\r\n\x1b[m"))
	var old View
	f, _, _ := s.Frame(0, 0)
	if err := old.Apply(f); err != nil {
		t.Fatal(err)
	}
	s.Write([]byte("two\r\n\x1b[m"))
	_, seq, _ := s.Frame(s.Epoch(), 0)
	for range 4 * framesKept {
		_, seq, _ = s.FrameNow(s.Epoch(), seq)
	}
	s.Write([]byte("three\x1b[m"))
	if s.Whole(old.Epoch, old.Seq) {
		t.Fatal("a reader's base was pushed out by frames that change nothing")
	}
	f, _, _ = s.Frame(old.Epoch, old.Seq)
	if err := old.Apply(f); err != nil || f[1]&flagKey != 0 {
		t.Fatalf("not a change: %v", err)
	}
	if d := differs(t, s, &old); d != "" {
		t.Fatal(d)
	}
}
