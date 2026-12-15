// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package vtfidelity

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/screen"
)

// The checksum of testdata/corpus/corpus.json, which holds each recording's.
const manifestSHA256 = "bf09f1127b938c6456494f8526b963ad9bcfb839243ccf211f468db1f381b0f6"

// An exception is one difference between the two xterm.js screens that is
// known and explained: in one recording, in one phase, of one kind, and
// either at one snapshot and place with both values given, or of a form that
// fits says. It must be met exactly count times. A difference that fits no
// exception fails the test whatever else is excepted, and so does an
// exception met more or fewer times than it says, so that an entry cannot
// outlive its cause or cover for another.
type exception struct {
	recording string
	phase     string // "snapshot", or "continued": after the rest of the recording
	kind      string
	at        int    // the snapshot, by the bytes before it; 0 with fits
	where     string // "" with fits
	raw       string
	snapshot  string
	fits      func(d difference) bool
	count     int
	why       string // the cause
	seen      string // what a person at the terminal gets
}

func (e exception) covers(rec string, d difference) bool {
	if e.recording != rec || e.phase != d.Phase || e.kind != d.Kind {
		return false
	}
	if e.fits != nil {
		return e.fits(d)
	}
	return e.at == d.At && e.where == d.Where && e.raw == d.Raw && e.snapshot == d.Snapshot
}

// one is an exception pinned to a snapshot and place, with both values.
func one(recording, phase string, at int, kind, where, raw, snapshot, why, seen string) exception {
	return exception{recording: recording, phase: phase, kind: kind, at: at, where: where,
		raw: raw, snapshot: snapshot, count: 1, why: why, seen: seen}
}

// group is one cause seen at several snapshots.
func group(why, seen string, e ...exception) []exception {
	for i := range e {
		e[i].why, e[i].seen = why, seen
	}
	return e
}

// zeroWidthSpace covers a cell that differs only in that the recording's
// side keeps a U+200B after its character.
func zeroWidthSpace(recording, phase string, count int) exception {
	return exception{recording: recording, phase: phase, kind: "cell-text", count: count,
		fits: func(d difference) bool {
			return strings.Contains(d.Raw, "\u200b") && strings.ReplaceAll(d.Raw, "\u200b", "") == d.Snapshot
		},
		why: "libghostty-vt keeps no U+200B (zero width space); xterm.js, as the frame sets it up, keeps it " +
			"in the cell of the character before it.",
		seen: "Nothing on the screen: neither draws it. Text selected and copied there has the character " +
			"from a live terminal and lacks it after an attach.",
	}
}

var underlineColour = regexp.MustCompile(`^primary row -9 col (1[3-9]|2[0-9]|30)$`)

const (
	wrapWhy = "Emulators differ in when a redraw clears a row's soft-wrap mark. vim's first draw ran a " +
		"long line over the right edge and then drew the next row itself; when it redrew both for its " +
		"split, libghostty-vt cleared the mark and xterm.js kept it."
	wrapSeen = "The rows are drawn the same. A selection copied across the two is one line in a live " +
		"terminal and two after an attach, until vim draws them again."
)

var exceptions = slices.Concat(
	group(wrapWhy, wrapSeen,
		one("vim", "snapshot", 25973, "wrap", "alternate row -29", "true", "false", "", ""),
		one("vim", "snapshot", 28622, "wrap", "alternate row -29", "true", "false", "", ""),
	),
	[]exception{
		zeroWidthSpace("wide", "snapshot", 1),
		zeroWidthSpace("resize", "snapshot", 7),
		zeroWidthSpace("resize", "continued", 6),
		{recording: "styles", phase: "snapshot", kind: "cell-attribute", count: 18,
			fits: func(d difference) bool {
				return d.At == 12449 && underlineColour.MatchString(d.Where) &&
					strings.HasSuffix(d.Snapshot, " underline:single") && d.Raw == d.Snapshot+":#ffffff"
			},
			why: "xterm.js itself: after SGR 59 (default underline colour) it keeps a white underline " +
				"colour, where a terminal goes back to the text's own. libghostty-vt goes back.",
			seen: "The 18 cells written after SGR 59 are underlined in white in a live terminal and in " +
				"the text's colour after an attach; the same on the frame's dark theme, where default text is near white."},
		one("reset", "snapshot", 4343, "cursor-hidden", "", "true", "false",
			"xterm.js itself: a full reset (RIS) leaves a hidden cursor hidden. libghostty-vt shows it again, as a terminal does.",
			"After a program hides the cursor and then resets the terminal, a live terminal shows no cursor and one that attached shows it."),
	},
)

type difference struct {
	At       int    `json:"at"`
	Phase    string `json:"phase"`
	Kind     string `json:"kind"`
	Where    string `json:"where"`
	Raw      string `json:"raw"`
	Snapshot string `json:"snapshot"`
}

type comparison struct {
	Name      string       `json:"name"`
	Cells     int          `json:"cells"`     // compared right after each snapshot
	Continued int          `json:"continued"` // and after the rest of the recording
	Ms        int          `json:"ms"`        // xterm.js taking the last snapshot
	Diffs     []difference `json:"diffs"`
}

type job struct {
	Name      string     `json:"name"`
	Cols      int        `json:"cols"`
	Rows      int        `json:"rows"`
	Resizes   []resize   `json:"resizes"`
	Raw       string     `json:"raw"`
	Snapshots []snapshot `json:"snapshots"`
}

// A snapshot was taken after At bytes of the recording, when Cut bytes had
// been handed on; it is of the first From of those.
type snapshot struct {
	At   int    `json:"at"`
	From int    `json:"from"`
	Cut  int    `json:"cut"`
	Path string `json:"path"`
}

// What a recording's program asked of the terminal besides drawing, as the
// terminal under test reported it.
type effects struct {
	copies   []string
	statuses []string
	titles   []string
}

func (e *effects) take(term *screen.Screen) {
	x := term.Effects()
	for _, c := range x.Clipboard {
		e.copies = append(e.copies, string(c))
	}
	if x.Status != nil {
		e.statuses = append(e.statuses, *x.Status)
	}
	if x.Title != nil {
		e.titles = append(e.titles, *x.Title)
	}
}

// The effects a recording must report, in order; a recording not named here
// must report no clipboard write and no status.
var wantEffects = map[string]effects{
	"effects": {
		copies:   []string{"copied, ended by BEL", "copied, ended by ST", "copied inside coloured text", "copied after the pause"},
		statuses: []string{"working", "done"},
	},
}

// attach replays a recording into a terminal of the package, resizing it
// where the recorded terminal was resized, and takes a snapshot at each of
// stops, which count the recording's bytes and ascend. The job it gives is
// over what the terminal handed on.
func attach(t *testing.T, pool *screen.Pool, dir string, rec recording, data []byte, stops []int) (job, effects) {
	t.Helper()
	term, err := pool.New(uint16(rec.Cols), uint16(rec.Rows))
	if err != nil {
		t.Fatal(err)
	}
	defer term.Close()
	j := job{Name: rec.Name, Cols: rec.Cols, Rows: rec.Rows}
	var (
		handed []byte
		got    effects
		ground uint64
	)
	for i, next := 0, 0; i < len(data); {
		for _, r := range rec.Resizes {
			if r.At == i {
				if err := term.Resize(uint16(r.Cols), uint16(r.Rows)); err != nil {
					t.Fatalf("%s: resize to %dx%d: %v", rec.Name, r.Cols, r.Rows, err)
				}
				j.Resizes = append(j.Resizes, resize{At: len(handed), Cols: r.Cols, Rows: r.Rows})
			}
		}
		// To the next stop or resize, and no more at once than the
		// engine reads of a terminal's output.
		to := min(len(data), i+32<<10)
		if next < len(stops) {
			to = min(to, stops[next])
		}
		for _, r := range rec.Resizes {
			if r.At > i {
				to = min(to, r.At)
			}
		}
		var out []byte
		out, ground = term.Write(data[i:to])
		if bytes.Contains(out, []byte("]52;")) {
			t.Fatalf("%s: a clipboard string was handed on: %q", rec.Name, out)
		}
		handed = append(handed, out...)
		got.take(term)
		i = to
		if next == len(stops) || stops[next] != i {
			continue
		}
		next++
		if ground > uint64(len(handed)) {
			t.Fatalf("%s: after %d bytes the terminal gives the offset %d, having handed on %d", rec.Name, i, ground, len(handed))
		}
		snap := term.Snapshot()
		if bytes.Contains(snap, []byte("]52;")) {
			t.Fatalf("%s: a clipboard string in the snapshot after %d bytes", rec.Name, i)
		}
		path := filepath.Join(dir, fmt.Sprintf("%s.%d.vt", rec.Name, i))
		if err := os.WriteFile(path, snap, 0o600); err != nil {
			t.Fatal(err)
		}
		j.Snapshots = append(j.Snapshots, snapshot{At: i, From: int(ground), Cut: len(handed), Path: path})
	}
	if n := term.Faults(); n != 0 {
		t.Fatalf("%s: the library failed %d times", rec.Name, n)
	}
	// Only a clipboard string makes what is handed on shorter.
	if short := bytes.Contains(data, []byte("\x1b]52;")); (len(handed) != len(data)) != short || len(handed) > len(data) {
		t.Fatalf("%s: %d bytes handed on of %d", rec.Name, len(handed), len(data))
	}
	j.Raw = filepath.Join(dir, rec.Name+".handed")
	if err := os.WriteFile(j.Raw, handed, 0o600); err != nil {
		t.Fatal(err)
	}
	return j, got
}

func TestFidelity(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		if os.Getenv("LEM_REQUIRE_NODE") != "" {
			t.Fatal("node not found and LEM_REQUIRE_NODE is set")
		}
		t.Skip("node not found")
	}
	m, corpus := loadManifest(t)
	pool := screen.NewPool(screen.Limits{})
	defer pool.Close()

	dir := t.TempDir()
	var jobs []job
	sizes := map[string][3]int{}
	for _, rec := range m.Recordings {
		data := corpus[rec.Name]
		stops := append(slices.Clone(rec.Cuts), len(data))
		if !slices.IsSorted(stops) || stops[0] <= 0 {
			t.Fatalf("%s: cuts %v of %d bytes", rec.Name, rec.Cuts, len(data))
		}
		j, got := attach(t, pool, dir, rec, data, stops)
		for _, s := range j.Snapshots {
			// The session was idle there: all of it is in the snapshot
			// but, at most, a last character that the next could join.
			if s.Cut-s.From > 4 {
				t.Fatalf("%s: idle after %d bytes, and the snapshot is of %d of the %d handed on", rec.Name, s.At, s.From, s.Cut)
			}
		}
		if want := wantEffects[rec.Name]; !slices.Equal(got.copies, want.copies) || !slices.Equal(got.statuses, want.statuses) {
			t.Errorf("%s: reported clipboard writes %q and statuses %q, not %q and %q", rec.Name, got.copies, got.statuses, want.copies, want.statuses)
		}
		last, err := os.Stat(j.Snapshots[len(j.Snapshots)-1].Path)
		if err != nil {
			t.Fatal(err)
		}
		jobs = append(jobs, j)
		sizes[rec.Name] = [3]int{len(data), int(last.Size()), len(j.Snapshots)}
	}
	compare(t, node, dir, jobs, sizes)
}

// compare has xterm.js draw each job's snapshots and what follows them,
// beside one sent everything, and holds the differences to the exceptions:
// each difference covered, and each exception met as often as it says.
func compare(t *testing.T, node, dir string, jobs []job, sizes map[string][3]int) {
	t.Helper()
	results := inXterm(t, node, dir, jobs)
	met := make([]int, len(exceptions))
	for i, res := range results {
		if res.Name != jobs[i].Name {
			t.Fatalf("xterm.mjs answered for %s where %s was asked", res.Name, jobs[i].Name)
		}
		t.Run(res.Name, func(t *testing.T) {
			s := sizes[res.Name]
			if res.Cells == 0 || (s[2] > 1 && res.Continued == 0) {
				t.Fatalf("compared %d cells at the snapshots and %d after the rest", res.Cells, res.Continued)
			}
			var loose []difference
			count := map[string]int{}
			for _, d := range res.Diffs {
				count[d.Phase]++
				covered := false
				for k, e := range exceptions {
					if e.covers(res.Name, d) {
						met[k]++
						covered = true
						break
					}
				}
				if !covered {
					loose = append(loose, d)
				}
			}
			if len(loose) > 0 {
				t.Errorf("%d differences that no exception covers\n%s", len(loose), sample(loose))
			}
			t.Logf("%d B recorded, last snapshot %d B (xterm.js took it in %d ms); %d snapshots; at the snapshots %d cells compared, %d differences; after the rest of the recording %d cells, %d differences",
				s[0], s[1], res.Ms, s[2], res.Cells, count["snapshot"], res.Continued, count["continued"])
		})
	}
	for k, e := range exceptions {
		if met[k] != e.count {
			t.Errorf("exception for %s (%s, %s) was met %d times, it says %d: %s", e.recording, e.phase, e.kind, met[k], e.count, e.why)
		}
	}
}

func sample(d []difference) string {
	var b strings.Builder
	for i, x := range d {
		if i == 40 {
			fmt.Fprintf(&b, "    ... and %d more\n", len(d)-i)
			break
		}
		fmt.Fprintf(&b, "    %s after %d bytes, %s %s: recording %s | snapshot %s\n", x.Phase, x.At, x.Kind, x.Where, x.Raw, x.Snapshot)
	}
	return b.String()
}

// inXterm runs the jobs through xterm.mjs.
func inXterm(t *testing.T, node, dir string, jobs []job) []comparison {
	t.Helper()
	jb, err := json.Marshal(jobs)
	if err != nil {
		t.Fatal(err)
	}
	jobsPath := filepath.Join(dir, "jobs.json")
	if err := os.WriteFile(jobsPath, jb, 0o600); err != nil {
		t.Fatal(err)
	}
	// Long enough for a loaded machine, and well short of the test's own
	// limit, which would say nothing of where node was.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, node, "xterm.mjs", jobsPath)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("xterm.mjs: %v\n%s", err, stderr.String())
	}
	var results []comparison
	if err := json.Unmarshal(out, &results); err != nil {
		t.Fatalf("xterm.mjs output: %v", err)
	}
	if len(results) != len(jobs) {
		t.Fatalf("xterm.mjs compared %d recordings of %d", len(results), len(jobs))
	}
	for i, res := range results {
		if res.Name != jobs[i].Name {
			t.Fatalf("xterm.mjs answered for %s where %s was asked", res.Name, jobs[i].Name)
		}
	}
	return results
}

// The differences TestFidelity pins, by their form alone: TestAttachAnywhere
// meets them at places of its own choosing.
func knownAnywhere(rec string, d difference) bool {
	switch {
	case d.Kind == "cell-text":
		return strings.Contains(d.Raw, "\u200b") && strings.ReplaceAll(d.Raw, "\u200b", "") == d.Snapshot
	case d.Kind == "wrap":
		return rec == "vim" && d.Where == "alternate row -29" && d.Raw == "true" && d.Snapshot == "false"
	case d.Kind == "cell-attribute":
		return rec == "styles" && d.Raw == d.Snapshot+":#ffffff"
	case d.Kind == "cursor-hidden":
		return rec == "reset" && d.Raw == "true" && d.Snapshot == "false"
	case d.Kind == "primary-saved-cursor":
		// After the scrollback is erased (ED 3) xterm.js still counts the
		// saved row from the old top, which can lie below the screen; a
		// snapshot can save no place but one on the screen, and saves the
		// last row. A restore lands there in both, until the screen has
		// scrolled by the difference; then the snapshot's lands that much
		// higher. The recording saves again before it restores.
		var rx, ry, sx, sy int
		fmt.Sscanf(d.Raw, "%d,%d", &rx, &ry)
		fmt.Sscanf(d.Snapshot, "%d,%d", &sx, &sy)
		return rec == "reset" && d.Phase == "snapshot" && rx == sx && sy == 23 && ry > sy
	}
	return false
}

// TestAttachAnywhere attaches where no session was idle: in the middle of
// output, of a line, of an escape sequence, of a character. The terminal is
// stopped after an arbitrary count of the recording's bytes and asked for
// its snapshot and the offset the snapshot was cut at. A browser's terminal
// that draws the snapshot and is then sent what was handed on from that
// offset has to end as one that was sent everything: nothing twice, nothing
// lost, no half of a sequence on either side of the cut.
func TestAttachAnywhere(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		if os.Getenv("LEM_REQUIRE_NODE") != "" {
			t.Fatal("node not found and LEM_REQUIRE_NODE is set")
		}
		t.Skip("node not found")
	}
	m, corpus := loadManifest(t)
	pool := screen.NewPool(screen.Limits{})
	defer pool.Close()
	dir := t.TempDir()
	var jobs []job
	inside := 0
	for _, rec := range m.Recordings {
		data := corpus[rec.Name]
		// The stops: spread over the recording, and after every so many
		// of its ESC bytes, so that many fall inside a sequence.
		stops := map[int]bool{}
		for i := 1; i <= 16; i++ {
			stops[i*len(data)/17+i%5] = true
		}
		for i, n := 0, 0; i < len(data)-1; i++ {
			if data[i] == 0x1b {
				if n++; n%(1+bytes.Count(data, []byte{0x1b})/16) == 0 {
					stops[i+1+n%3] = true
				}
			}
		}
		list := make([]int, 0, len(stops))
		for at := range stops {
			if at > 0 && at <= len(data) {
				list = append(list, at)
			}
		}
		slices.Sort(list)
		j, _ := attach(t, pool, dir, rec, data, list)
		for _, s := range j.Snapshots {
			if s.From != s.Cut {
				inside++
			}
		}
		jobs = append(jobs, j)
	}
	if inside < 20 {
		t.Fatalf("only %d stops fell inside a sequence or a character", inside)
	}
	for i, res := range inXterm(t, node, dir, jobs) {
		t.Run(res.Name, func(t *testing.T) {
			var loose []difference
			known := map[string]int{}
			for _, d := range res.Diffs {
				if knownAnywhere(res.Name, d) {
					known[d.Phase+" "+d.Kind]++
				} else {
					loose = append(loose, d)
				}
			}
			if len(loose) > 0 {
				t.Errorf("%d differences of no known form\n%s", len(loose), sample(loose))
			}
			want := wantAnywhere[res.Name]
			if want == nil {
				want = map[string]int{}
			}
			if !maps.Equal(known, want) {
				t.Errorf("differences of the known forms: %v, want %v", known, want)
			}
			t.Logf("%d attaches; at them %d cells compared, after the rest %d", len(jobs[i].Snapshots), res.Cells, res.Continued)
		})
	}
}

// How often TestAttachAnywhere meets each known form, so that none can grow
// unseen.
var wantAnywhere = map[string]map[string]int{
	"vim":    {"snapshot wrap": 4},
	"wide":   {"snapshot cell-text": 20, "continued cell-text": 20},
	"resize": {"snapshot cell-text": 6, "continued cell-text": 6},
	"reset":  {"snapshot cursor-hidden": 3, "continued cursor-hidden": 3, "snapshot primary-saved-cursor": 3},
}

// A sequence acts in xterm.js however long it is made: xterm.js passes over
// NUL inside one, and over the leading zeros of a parameter. The planted
// attack: a sequence longer than the terminal keeps for the library, so
// that the browser acts on it and the library never sees it, and every
// snapshot from then on is of a terminal in another mode than the browser's:
// on the other screen, with another scroll region, reset or not. The
// control: after each attack a browser that drew the snapshot is as one
// that was sent everything. A sequence under the bound acts in both.
func TestLongSequencesActInBothOrNeither(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		if os.Getenv("LEM_REQUIRE_NODE") != "" {
			t.Fatal("node not found and LEM_REQUIRE_NODE is set")
		}
		t.Skip("node not found")
	}
	pool := screen.NewPool(screen.Limits{})
	defer pool.Close()
	dir := t.TempDir()
	const before = "\x1b]2;a title\x07\x1b]7501;state=working\x07\x1b[5 q\x1b[1;32mtext before\r\n"
	long := 300 << 10
	var jobs []job
	for i, c := range []struct{ name, head, tail string }{
		{"the alternate screen", "\x1b[?1049", "h"},
		{"the alternate screen, left again", "\x1b[?1049h\x1b[?1049", "l"},
		{"bracketed paste", "\x1b[?2004", "h"},
		{"mouse reports", "\x1b[?1000", "h"},
		{"the mouse encoding", "\x1b[?1006", "h"},
		{"the cursor hidden", "\x1b[?25", "l"},
		{"application cursor keys", "\x1b[?1", "h"},
		{"wraparound off", "\x1b[?7", "l"},
		{"insert mode", "\x1b[4", "h"},
		{"a scroll region", "\x1b[5;10", "r"},
		{"a colour", "\x1b[31", "m"},
		{"the cursor moved", "\x1b[10;10", "H"},
		{"the screen erased", "\x1b[2", "J"},
		{"a soft reset", "\x1b[!", "p"},
		{"a full reset", "\x1b", "c"},
		{"the cursor saved", "\x1b", "7"},
		{"line drawing", "\x1b(", "0"},
		{"a tab stop", "\x1b", "H"},
		{"an 8-bit control sequence", "\u009b?1049", "h"},
	} {
		for _, pad := range []struct {
			name string
			text string
		}{
			{"NUL past what is kept", strings.Repeat("\x00", long)},
			{"zeros past what is kept", strings.Repeat("0", long)},
			{"NUL past the bound", strings.Repeat("\x00", 5000)},
			{"NUL under the bound", strings.Repeat("\x00", 3000)},
			{"other controls under the bound", strings.Repeat("\x00\x7f\x01", 1000)},
		} {
			if pad.text[0] == '0' && !strings.HasPrefix(c.head, "\x1b[") {
				continue
			}
			// Ended at the bound, the zeros are text, and so much text on
			// the alternate screen meets a difference that has nothing to
			// do with the sequence: the wrap of its first row.
			if pad.text[0] == '0' && len(pad.text) > 5000 && strings.Contains(c.name, "left again") {
				continue
			}
			head := c.head
			if pad.text[0] == '0' {
				// As a parameter's leading zeros.
				n := strings.LastIndexAny(head, "[?;") + 1
				head = head[:n] + pad.text + head[n:]
			} else {
				head += pad.text
			}
			data := []byte(before + head + c.tail)
			at := len(data)
			data = append(data, "text after\r\nand more\r\n"...)
			rec := recording{Name: fmt.Sprintf("%d %s, %s", i, c.name, pad.name), Cols: 80, Rows: 24}
			j, _ := attach(t, pool, dir, rec, data, []int{at, len(data)})
			jobs = append(jobs, j)
		}
	}
	for _, res := range inXterm(t, node, dir, jobs) {
		diffs := res.Diffs
		if strings.Contains(res.Name, "a full reset") {
			// Where the reset acts, in both: the frame ends the status record
			// there with a handler of its own that these terminals do not have.
			diffs = slices.DeleteFunc(slices.Clone(diffs), func(d difference) bool { return d.Kind == "status" })
		}
		if len(diffs) > 0 {
			t.Errorf("%s: a browser that drew the snapshot differs from one sent everything\n%s", res.Name, sample(diffs))
		}
	}
	t.Logf("%d sequences", len(jobs))
}

// xterm.js keeps a scroll region for each of the two screens, and gives the
// alternate screen the whole of it each time it is entered; the library
// keeps one region for both. A region set on one screen must not be the
// other's, in what is drawn while the program goes on and in a snapshot
// taken on either.
func TestEachScreenHasItsOwnScrollRegion(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		if os.Getenv("LEM_REQUIRE_NODE") != "" {
			t.Fatal("node not found and LEM_REQUIRE_NODE is set")
		}
		t.Skip("node not found")
	}
	pool := screen.NewPool(screen.Limits{})
	defer pool.Close()
	dir := t.TempDir()
	lines := func(name string, n int) string {
		var b strings.Builder
		for i := range n {
			fmt.Fprintf(&b, "\r\n%s %d", name, i)
		}
		return b.String()
	}
	var jobs []job
	for i, c := range []struct {
		name  string
		parts []string
	}{
		{"a region on the primary screen", []string{
			"first\r\n\x1b[5;10r\x1b[10;1H" + lines("primary", 8), "\x1b[?1049h", "\x1b[24;1H" + lines("alternate", 30),
			"\x1b[?1049l", "\x1b[10;1H" + lines("primary again", 8)}},
		// With these two the cursor is one for both screens, and xterm.js
		// has the primary screen's only once the program is back on it:
		// the places looked at are all on the primary screen.
		{"a region on the primary screen, entered the older ways", []string{
			"first\r\n\x1b[5;10r\x1b[10;1H" + lines("primary", 8),
			"\x1b[?47h\x1b[24;1H" + lines("alternate", 30) + "\x1b[?47l", "\x1b[10;1H" + lines("primary again", 8),
			"\x1b[?1047h\x1b[2;1H" + lines("alternate again", 30) + "\x1b[3;6r\x1b[?1047l", "\x1b[10;1H" + lines("primary once more", 8)}},
		{"a region on the alternate screen", []string{
			"first" + lines("primary", 30), "\x1b[?1049h\x1b[3;6r", "\x1b[6;1H" + lines("alternate", 8),
			"\x1b[?1049l", lines("primary again", 30)}},
		{"a region on each", []string{
			"first\r\n\x1b[5;10r\x1b[10;1H" + lines("primary", 8), "\x1b[?1049h", "\x1b[24;1H" + lines("alternate", 5), "\x1b[12;20r\x1b[20;1H" + lines("alternate", 12),
			"\x1b[?1049l", "\x1b[10;1H" + lines("primary again", 8), "\x1b[?1049h", "\x1b[24;1H" + lines("alternate again", 30), "\x1b[?1049l", lines("the end", 3)}},
	} {
		var data []byte
		var stops []int
		for _, p := range c.parts {
			data = append(data, p...)
			stops = append(stops, len(data))
		}
		j, _ := attach(t, pool, dir, recording{Name: fmt.Sprintf("%d %s", i, c.name), Cols: 80, Rows: 24}, data, stops)
		jobs = append(jobs, j)
	}
	for _, res := range inXterm(t, node, dir, jobs) {
		if len(res.Diffs) > 0 {
			t.Errorf("%s: a browser that drew the snapshot differs from one sent everything\n%s", res.Name, sample(res.Diffs))
		}
	}
}
