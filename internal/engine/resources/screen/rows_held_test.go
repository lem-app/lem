// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

// A frame gives the library a character the stream still keeps, and a
// character that joins it may come in the next write. Every reader of
// frames is then sent the joined cell; a browser that attached by a
// snapshot made at that moment joins it too, as one fed every byte does.
func TestRowsHeldCharacters(t *testing.T) {
	type heldCase struct {
		Cols     int    `json:"cols"`
		Rows     int    `json:"rows"`
		Snapshot string `json:"snapshot"`
		Live     string `json:"live"`
		Whole    string `json:"whole"`
	}
	writes := [][2]string{
		{"$ cafe", "́ ok"},
		{"x 👍", "\U0001F3FD!"},
		{"e", "́̂z"},
		{"\x1b[31mred e", "́\x1b[m."},
		{"wrap at the edge: abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNe", "́ next"},
		// Past the width it is resized to: laid out again, the character moves to the next row.
		{"$ " + strings.Repeat("x", 75) + "e", "́ next"},
	}
	// And each again with a resize after the frame and before the snapshot, which lays the
	// characters out again: the snapshot must not print them twice.
	var cases []heldCase
	var named [][2]string
	// One pool for every case: compiling the library is most of a case's time, many seconds
	// under the race detector, and each case has a terminal of its own all the same.
	p := NewPool(Limits{})
	defer p.Close()
	for i := range 2 * len(writes) {
		w, resized := writes[i%len(writes)], i >= len(writes)
		named = append(named, w)
		s, err := p.New(80, 6)
		if err != nil {
			t.Fatal(err)
		}
		var handed []byte
		write := func(b string) {
			out, _ := s.Write([]byte(b))
			handed = append(handed, out...)
		}
		readers := []*View{{}, {}}
		take := func(v *View) {
			f, _, err := s.Frame(v.Epoch, v.Seq)
			if err != nil {
				t.Fatal(err)
			}
			if f != nil {
				if err := v.Apply(f); err != nil {
					t.Fatal(err)
				}
			}
		}
		write(w[0])
		take(readers[0])
		if d := differs(t, s, readers[0]); d != "" {
			t.Fatalf("%q: %s", w[0], d)
		}
		cols := 80
		if resized {
			cols = 76
			if err := s.Resize(uint16(cols), 6); err != nil {
				t.Fatal(err)
			}
		}
		snap := s.Snapshot()
		s.mu.Lock()
		at := s.ground
		s.mu.Unlock()
		write(w[1])
		for _, v := range readers {
			take(v)
			if d := differs(t, s, v); d != "" {
				t.Fatalf("%q then %q: a reader of frames: %s", w[0], w[1], d)
			}
		}
		// Every byte handed on, once more, so that the library has all of it.
		write("\x1b[m")
		cases = append(cases, heldCase{Cols: cols, Rows: 6, Snapshot: hex.EncodeToString(snap),
			Live: hex.EncodeToString(handed[at:]), Whole: hex.EncodeToString(handed)})
		s.Close()
	}
	node, err := exec.LookPath("node")
	if err != nil {
		if os.Getenv("LEM_REQUIRE_NODE") != "" {
			t.Fatal("node not found and LEM_REQUIRE_NODE is set")
		}
		t.Skip("node not found")
	}
	b, _ := json.Marshal(cases)
	path := filepath.Join(t.TempDir(), "held.json")
	if err := os.WriteFile(path, b, 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(node, "testdata/held.mjs", path)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("held.mjs: %v\n%s", err, stderr.String())
	}
	var res []struct {
		Whole    [][][2]any `json:"whole"`
		Attached [][][2]any `json:"attached"`
	}
	if err := json.Unmarshal(out, &res); err != nil || len(res) != len(cases) {
		t.Fatalf("held.mjs: %v", err)
	}
	for i, r := range res {
		if !reflect.DeepEqual(r.Whole, r.Attached) {
			for y := range r.Whole {
				if !reflect.DeepEqual(r.Whole[y], r.Attached[y]) {
					t.Errorf("%q then %q: row %d attached by the snapshot is %v, fed every byte %v", named[i][0], named[i][1], y, r.Attached[y], r.Whole[y])
				}
			}
		}
	}
}
