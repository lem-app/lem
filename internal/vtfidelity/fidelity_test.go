// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package vtfidelity

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
)

// The scrollback the terminal under test keeps: more than the frame's 5,000
// rows, so that the frame, not the snapshot, decides where history ends.
const scrollbackLines = 10000

// The checksum of testdata/corpus/corpus.json, which holds each recording's.
const manifestSHA256 = "e298776130b10e0b73b61851ecfd8520b9cc8ab06951f22553eb727556fcd75c"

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

var (
	underlineColour = regexp.MustCompile(`^primary row -9 col (1[3-9]|2[0-9]|30)$`)
	restoredAtSaved = regexp.MustCompile(`^primary row -14 col (39|4[0-9]|5[01])$`)
	restoredAtHome  = regexp.MustCompile(`^primary row -20 col ([1-9]|1[0-9]|2[0-9]|3[0-5])$`)
)

const (
	enteredSaves = "Entering the alternate screen saves the cursor of the primary one, and xterm.js keeps " +
		"that position after the program has left. The saved position is not in the VT text and the " +
		"library's API does not give it, so a terminal that attached after the program left has none."
	enteredSeen = "Nothing, unless a program later restores the cursor without having saved it first: it " +
		"then lands at the top left instead of where the last full-screen program was started."
	savedWhy = "The position, colour and character set saved by DECSC are not in the VT text, and the " +
		"library's API does not give them."
	savedSeen = "Nothing until the program restores the cursor. Then what it writes lands at the top left " +
		"of the screen (of the scroll region, in origin mode) in the default colour, over what is there, " +
		"instead of at the saved place in the saved colour."
	styleWhy = "The cursor's shape and blink (DECSCUSR) are no mode and the formatter does not write " +
		"them. The library's render state gives the shape; whatever takes the snapshot has to add the sequence."
	styleSeen = "The cursor is the frame's default block after an attach, where the program had set an underline."
	wrapWhy   = "Emulators differ in when a redraw clears a row's soft-wrap mark. vim's first draw ran a " +
		"long line over the right edge and then drew the next row itself; when it redrew both for its " +
		"split, libghostty-vt cleared the mark and xterm.js kept it."
	wrapSeen = "The rows are drawn the same. A selection copied across the two is one line in a live " +
		"terminal and two after an attach, until vim draws them again."
)

var exceptions = slices.Concat(
	group(enteredSaves, enteredSeen,
		one("shell", "snapshot", 84607, "primary-saved-cursor", "", "0,39", "0,0", "", ""),
		one("shell", "snapshot", 87118, "primary-saved-cursor", "", "0,17", "0,0", "", ""),
		one("shell", "snapshot", 90150, "primary-saved-cursor", "", "0,39", "0,0", "", ""),
		one("shell", "snapshot", 90248, "primary-saved-cursor", "", "0,37", "0,0", "", ""),
		one("shell", "continued", 90150, "primary-saved-cursor", "", "0,37", "0,0", "", ""),
		one("vim", "snapshot", 28802, "primary-saved-cursor", "", "0,39", "0,0", "", ""),
		one("vim", "snapshot", 28900, "primary-saved-cursor", "", "0,37", "0,0", "", ""),
		one("vim", "continued", 28802, "primary-saved-cursor", "", "0,37", "0,0", "", ""),
		one("htop", "snapshot", 12747, "primary-saved-cursor", "", "0,29", "0,0", "", ""),
		one("htop", "snapshot", 12845, "primary-saved-cursor", "", "0,27", "0,0", "", ""),
		one("htop", "continued", 12747, "primary-saved-cursor", "", "0,27", "0,0", "", ""),
		one("resize-vim", "snapshot", 25256, "primary-saved-cursor", "", "0,27", "0,0", "", ""),
		one("resize-vim", "snapshot", 25354, "primary-saved-cursor", "", "0,25", "0,0", "", ""),
		one("resize-vim", "continued", 25256, "primary-saved-cursor", "", "0,25", "0,0", "", ""),
	),
	group(wrapWhy, wrapSeen,
		one("vim", "snapshot", 25973, "wrap", "alternate row -29", "true", "false", "", ""),
		one("vim", "snapshot", 28622, "wrap", "alternate row -29", "true", "false", "", ""),
	),
	group(savedWhy, savedSeen,
		one("modes", "snapshot", 1574, "primary-saved-cursor", "", "39,10", "0,0", "", ""),
		one("modes", "snapshot", 1574, "primary-saved-pen", "", "fg=p5 bg=- underline-colour=p5", "fg=- bg=- underline-colour=-", "", ""),
		one("modes", "snapshot", 1574, "primary-saved-charset", "", "special", "ascii", "", ""),
		one("modes", "snapshot", 1670, "primary-saved-cursor", "", "39,10", "0,0", "", ""),
		one("modes", "snapshot", 1670, "primary-saved-pen", "", "fg=p5 bg=- underline-colour=p5", "fg=- bg=- underline-colour=-", "", ""),
		one("modes", "snapshot", 1670, "primary-saved-charset", "", "special", "ascii", "", ""),
		one("modes", "continued", 1574, "primary-saved-cursor", "", "39,10", "0,0", "", ""),
		one("modes", "continued", 1574, "primary-saved-pen", "", "fg=p5 bg=- underline-colour=p5", "fg=- bg=- underline-colour=-", "", ""),
		one("modes", "continued", 1574, "primary-saved-charset", "", "special", "ascii", "", ""),
		// The restore after the snapshot, on the screen: "restored here"
		// is missing from the saved place, and inserted at the top of the
		// scroll region, pushing that row's text along.
		exception{recording: "modes", phase: "continued", kind: "cell-text", count: 13, fits: func(d difference) bool {
			return d.At == 1574 && restoredAtSaved.MatchString(d.Where) && strings.HasSuffix(d.Raw, " w1 fg=p5 bg=-") && d.Snapshot == `"" w1 fg=- bg=-`
		}},
		exception{recording: "modes", phase: "continued", kind: "cell-text", count: 32, fits: func(d difference) bool {
			return d.At == 1574 && restoredAtHome.MatchString(d.Where) && strings.HasSuffix(d.Raw, " w1 fg=- bg=-") && strings.HasSuffix(d.Snapshot, " w1 fg=- bg=-")
		}},
	),
	group(styleWhy, styleSeen,
		one("modes", "snapshot", 1574, "mode-cursorStyle", "", "underline", "undefined", "", ""),
		one("modes", "snapshot", 1574, "mode-cursorBlink", "", "false", "undefined", "", ""),
		one("modes", "snapshot", 1670, "mode-cursorStyle", "", "underline", "undefined", "", ""),
		one("modes", "snapshot", 1670, "mode-cursorBlink", "", "false", "undefined", "", ""),
		one("modes", "continued", 1574, "mode-cursorStyle", "", "underline", "undefined", "", ""),
		one("modes", "continued", 1574, "mode-cursorBlink", "", "false", "undefined", "", ""),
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

// A snapshot was taken after At bytes of the recording.
type snapshot struct {
	At   int    `json:"at"`
	Path string `json:"path"`
}

// replay feeds data[from:to] to a terminal, resizing it where the recorded
// terminal was resized. A resize at to is left for the next call.
func replay(t *terminal, rec recording, data []byte, from, to int) {
	for _, r := range rec.Resizes {
		if r.At < from || r.At >= to {
			continue
		}
		t.write(data[from:r.At])
		t.resize(r.Cols, r.Rows)
		from = r.At
	}
	t.write(data[from:to])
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
	rt := newWazeroRuntime(t, readWasm(t, wasmPath, wasmSHA256))
	defer rt.close()

	dir := t.TempDir()
	var jobs []job
	sizes := map[string][3]int{}
	for _, rec := range m.Recordings {
		data := corpus[rec.Name]
		raw, err := filepath.Abs(filepath.Join(corpusDir, rec.Name+".rec"))
		if err != nil {
			t.Fatal(err)
		}
		j := job{Name: rec.Name, Cols: rec.Cols, Rows: rec.Rows, Resizes: rec.Resizes, Raw: raw}
		mc := rt.instance()
		term := newVT(mc).newTerminal(rec.Cols, rec.Rows, scrollbackLines)
		from, last := 0, 0
		for _, at := range append(append([]int(nil), rec.Cuts...), len(data)) {
			if at <= from || at > len(data) {
				t.Fatalf("%s: cut at %d after %d, of %d bytes", rec.Name, at, from, len(data))
			}
			replay(term, rec, data, from, at)
			from = at
			snap := term.snapshot()
			last = len(snap)
			path := filepath.Join(dir, fmt.Sprintf("%s.%d.vt", rec.Name, at))
			if err := os.WriteFile(path, snap, 0o600); err != nil {
				t.Fatal(err)
			}
			j.Snapshots = append(j.Snapshots, snapshot{At: at, Path: path})
		}
		mc.close()
		jobs = append(jobs, j)
		sizes[rec.Name] = [3]int{len(data), last, len(j.Snapshots)}
	}
	jb, err := json.Marshal(jobs)
	if err != nil {
		t.Fatal(err)
	}
	jobsPath := filepath.Join(dir, "jobs.json")
	if err := os.WriteFile(jobsPath, jb, 0o600); err != nil {
		t.Fatal(err)
	}

	cmd := exec.Command(node, "xterm.mjs", jobsPath)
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
