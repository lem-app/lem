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
	"sort"
	"strings"
	"testing"
)

// The scrollback the terminal under test keeps: more than the frame's 5,000
// rows, so that the frame, not the snapshot, decides where history ends.
const scrollbackLines = 10000

// An exception is a difference between the two xterm.js screens that is
// known and explained. A recording must show exactly count differences of
// the kind, over all its snapshots: one more fails the test, and so does one
// fewer, so that an entry cannot outlive its cause.
type exception struct {
	recording string
	kind      string
	count     int
	why       string
}

var exceptions = []exception{
	{"shell", "saved-cursor", 4, savedCursor},
	{"modes", "saved-cursor", 1, savedCursor},
	{"vim", "wrap", 2, "Emulators differ in when a redraw clears a row's soft-wrap mark. vim's first " +
		"draw ran a long line over the right edge and then drew the next row itself; when it redrew both " +
		"for its split, libghostty-vt cleared the mark and xterm.js kept it. The rows are drawn the same; " +
		"a selection copied across them is one line from the recording and two from the snapshot."},
	{"wide", "cell-text", 1, zeroWidthSpace},
	{"resize", "cell-text", 7, zeroWidthSpace},
	{"resize", "saved-cursor", 3, "No program saved a position here. xterm.js moves the one it would restore, " +
		"the home position in a new terminal, along with the rows when the terminal shrinks; a terminal that " +
		"took a snapshot afterwards starts at home again. Only a restore with no save before it would tell."},
	{"styles", "cell-attribute", 18, "xterm.js itself: after SGR 59 (default underline colour) it keeps a " +
		"white underline colour, where a terminal goes back to the text's own. libghostty-vt goes back, so " +
		"the snapshot's 18 cells are underlined in the text colour and the recording's in white."},
	{"reset", "cursor-hidden", 1, "xterm.js itself: a full reset (RIS) leaves a hidden cursor hidden. " +
		"libghostty-vt shows it again, as a terminal does, so the snapshot's cursor is visible."},
}

const (
	savedCursor = "The position saved by DECSC, or by entering the alternate screen, is not in the VT " +
		"text and the library's API does not give it. A program that restores the cursor without having " +
		"saved it since the snapshot lands at the home position instead."
	zeroWidthSpace = "libghostty-vt keeps no U+200B (zero width space); xterm.js, as the frame sets it up, " +
		"keeps it in the cell before it. It is drawn in neither; text selected and copied has it from the " +
		"recording and lacks it from the snapshot."
)

type difference struct {
	At       int    `json:"at"`
	Kind     string `json:"kind"`
	Where    string `json:"where"`
	Raw      string `json:"raw"`
	Snapshot string `json:"snapshot"`
}

type comparison struct {
	Name  string       `json:"name"`
	Cells int          `json:"cells"`
	Rows  int          `json:"rows"`
	Ms    int          `json:"ms"` // xterm.js taking the last snapshot
	Diffs []difference `json:"diffs"`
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
	m := loadManifest(t)
	if len(m.Recordings) == 0 {
		t.Fatal("the corpus is empty")
	}
	rt := newWazeroRuntime(t, readWasm(t, wasmPath, wasmSHA256))
	defer rt.close()

	dir := t.TempDir()
	var jobs []job
	sizes := map[string][3]int{}
	for _, rec := range m.Recordings {
		data, err := os.ReadFile(filepath.Join(corpusDir, rec.Name+".rec"))
		if err != nil {
			t.Fatal(err)
		}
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

	used := map[int]bool{}
	for _, res := range results {
		t.Run(res.Name, func(t *testing.T) {
			if res.Cells == 0 {
				t.Fatal("no cell was compared")
			}
			byKind := map[string][]difference{}
			for _, d := range res.Diffs {
				byKind[d.Kind] = append(byKind[d.Kind], d)
			}
			kinds := make([]string, 0, len(byKind))
			for k := range byKind {
				kinds = append(kinds, k)
			}
			sort.Strings(kinds)
			var known []string
			for i, e := range exceptions {
				if e.recording != res.Name {
					continue
				}
				used[i] = true
				got := byKind[e.kind]
				delete(byKind, e.kind)
				if len(got) != e.count {
					t.Errorf("exception %s: %d differences, the entry says %d (%s)\n%s", e.kind, len(got), e.count, e.why, sample(got))
					continue
				}
				known = append(known, fmt.Sprintf("%d %s", e.count, e.kind))
			}
			for _, k := range kinds {
				if got, ok := byKind[k]; ok {
					t.Errorf("%d differences of kind %s, none allowed\n%s", len(got), k, sample(got))
				}
			}
			s := sizes[res.Name]
			line := fmt.Sprintf("%d B recorded, last snapshot %d B (xterm.js took it in %d ms); %d snapshots, %d cells in %d rows compared, %d differences",
				s[0], s[1], res.Ms, s[2], res.Cells, res.Rows, len(res.Diffs))
			if len(known) > 0 {
				line += " (excepted: " + strings.Join(known, ", ") + ")"
			}
			t.Log(line)
		})
	}
	for i, e := range exceptions {
		if !used[i] {
			t.Errorf("exception for %s (%s) names no recording of the corpus", e.recording, e.kind)
		}
	}
}

func sample(d []difference) string {
	var b strings.Builder
	for i, x := range d {
		if i == 12 {
			fmt.Fprintf(&b, "    ... and %d more\n", len(d)-i)
			break
		}
		fmt.Fprintf(&b, "    after %d bytes, %s %s: recording %s | snapshot %s\n", x.At, x.Kind, x.Where, x.Raw, x.Snapshot)
	}
	return b.String()
}
