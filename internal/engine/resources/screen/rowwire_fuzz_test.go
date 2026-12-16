// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

import (
	"encoding/hex"
	"encoding/json"
	"os"
	"testing"
)

// FuzzRowFrame reads any bytes as a frame, onto an empty view and onto one
// that read a frame: a frame is taken or refused, never more, and a view
// that took one is a screen of the size it says, which sent whole is itself.
func FuzzRowFrame(f *testing.F) {
	b, err := os.ReadFile(vectorsFile)
	if err != nil {
		f.Fatal(err)
	}
	var vs rowVectors
	if err := json.Unmarshal(b, &vs); err != nil {
		f.Fatal(err)
	}
	for _, a := range vs.Accepted {
		for _, x := range a.Frames {
			fr, _ := hex.DecodeString(x)
			f.Add(fr)
		}
	}
	for _, r := range vs.Refused {
		fr, _ := hex.DecodeString(r.Frame)
		f.Add(fr)
	}
	first, _ := hex.DecodeString(vs.Accepted[0].Frames[0])
	f.Fuzz(func(t *testing.T, frame []byte) {
		var fresh, after View
		if err := after.Apply(first); err != nil {
			t.Fatal(err)
		}
		for _, v := range []*View{&fresh, &after} {
			was := v.canon()
			if err := v.Apply(frame); err != nil {
				if v.canon() != was {
					t.Fatalf("refused (%v), and the view changed", err)
				}
				continue
			}
			if v.Cols < 1 || v.Cols > sideMax || v.Rows < 1 || v.Rows > sideMax || len(v.Lines) != v.Rows {
				t.Fatalf("a view of %dx%d with %d lines", v.Cols, v.Rows, len(v.Lines))
			}
			var again View
			// A whole frame makes a view right: wrong is the only thing it may change.
			err := again.Apply(keyFrameOf(v))
			again.Wrong = v.Wrong
			if err != nil || again.canon() != v.canon() {
				t.Fatalf("a view sent whole is not itself: %v", err)
			}
		}
	})
}
