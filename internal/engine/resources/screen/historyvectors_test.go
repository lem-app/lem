// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"strconv"
	"strings"
	"testing"
)

// The shared cases of history and find (historywire.go), which rows.js is held to as well.
const historyVectorsFile = "../../../../protocol/vectors/rows-history-v1.json"

type askVector struct {
	Name string         `json:"name"`
	Ask  map[string]any `json:"ask"`
	Hex  string         `json:"hex"`
}

type answerVector struct {
	Name   string `json:"name"`
	Hex    string `json:"hex"`
	Digest string `json:"digest"`
}

type refusedBytes struct {
	Name string `json:"name"`
	Hex  string `json:"hex"`
}

type historyVectors struct {
	About          string         `json:"about"`
	Asks           []askVector    `json:"asks"`
	RefusedAsks    []refusedBytes `json:"refused_asks"`
	Answers        []answerVector `json:"answers"`
	RefusedAnswers []refusedBytes `json:"refused_answers"`
}

// answerCanon is an answer as one string, the same as rows.js's answerCanon.
func answerCanon(a Answer) string {
	color := func(c Color) string {
		if c.Tag == 0 {
			return "0"
		}
		return fmt.Sprintf("%d,%d,%d,%d", c.Tag, c.R, c.G, c.B)
	}
	head := fmt.Sprintf("%d %d %016x %d %d %d %d", a.Kind, a.ID, a.Screen, a.Layout, a.Status, a.Oldest, a.Newest)
	parts := []string{head}
	if a.Kind == AskPage {
		parts = append(parts, fmt.Sprintf("%d %d %d", a.Cols, a.First, a.Gone))
		for _, l := range a.Lines {
			var cs []string
			for _, c := range l.Cells(a.Cols) {
				cs = append(cs, strings.Join([]string{c.Text, strconv.Itoa(int(c.Wide)), strconv.Itoa(int(c.Style.Attrs)),
					color(c.Style.Fg), color(c.Style.Bg), color(c.Style.Underl), c.Link}, "\x1f"))
			}
			parts = append(parts, fmt.Sprintf("%d:%s", l.Flags, strings.Join(cs, "\x1e")))
		}
		return strings.Join(parts, "\n")
	}
	more := "0"
	if a.More {
		more = "1"
	}
	parts = append(parts, more)
	for _, h := range a.Hits {
		parts = append(parts, fmt.Sprintf("%d:%d-%d:%d", h.Addr, h.X, h.EndAddr, h.EndX))
	}
	return strings.Join(parts, "\n")
}

func answerDigest(a Answer) string {
	h := sha256.Sum256([]byte(answerCanon(a)))
	return hex.EncodeToString(h[:])
}

func makeHistoryVectors(t *testing.T) historyVectors {
	vs := historyVectors{About: "History and find on a stream of frames, version 1 (internal/engine/resources/screen/historywire.go): " +
		"each ask is what rows.js encodeAsk writes for it; each answer decodes to a view whose answerCanon has the SHA-256 given; " +
		"each refused one is refused."}
	// Rows of a screen, to page.
	var v View
	for _, a := range makeVectors(t).Accepted {
		if a.Name == "styles" {
			v = a.view(t)
			for _, f := range a.Frames[1:] {
				b, _ := hex.DecodeString(f)
				if err := v.Apply(b); err != nil {
					t.Fatal(err)
				}
			}
		}
	}
	asks := []struct {
		name string
		a    Ask
		js   map[string]any
	}{
		{"a page", Ask{Kind: AskPage, ID: 1, Layout: 0, From: 0, Count: 40}, map[string]any{"kind": 1, "id": 1, "layout": 0, "from": 0, "count": 40}},
		{"a page far back, in a later layout", Ask{Kind: AskPage, ID: 4000000000, Layout: 3, From: 1 << 34, Count: 256}, map[string]any{"kind": 1, "id": 4000000000, "layout": 3, "from": 1 << 34, "count": 256}},
		{"a page at the last address there is", Ask{Kind: AskPage, ID: 5, Layout: 0, From: 1<<53 - 2, Count: 1}, map[string]any{"kind": 1, "id": 5, "layout": 0, "from": 1<<53 - 2, "count": 1}},
		{"a find", Ask{Kind: AskFind, ID: 7, Layout: 1, Needle: "Needle ünï"}, map[string]any{"kind": 2, "id": 7, "layout": 1, "needle": "Needle ünï"}},
		{"a stop", Ask{Kind: AskStop, ID: 7, Layout: 1}, map[string]any{"kind": 3, "id": 7, "layout": 1}},
	}
	for _, a := range asks {
		b := EncodeAsk(a.a)
		if back, err := DecodeAsk(b); err != nil || back != a.a {
			t.Fatalf("%s: read back as %+v: %v", a.name, back, err)
		}
		vs.Asks = append(vs.Asks, askVector{Name: a.name, Ask: a.js, Hex: hex.EncodeToString(b)})
	}
	refuseAsk := func(name string, b []byte) {
		if _, err := DecodeAsk(b); err == nil {
			t.Fatalf("ask %s: taken", name)
		}
		vs.RefusedAsks = append(vs.RefusedAsks, refusedBytes{name, hex.EncodeToString(b)})
	}
	page := EncodeAsk(Ask{Kind: AskPage, ID: 1, From: 5, Count: 1})
	refuseAsk("empty", nil)
	refuseAsk("version 2", append([]byte{2}, page[1:]...))
	refuseAsk("kind 4", append([]byte{1, 4}, page[2:]...))
	refuseAsk("a page of no rows", EncodeAsk(Ask{Kind: AskPage, ID: 1, From: 5, Count: 0}))
	refuseAsk("a page of 257 rows", EncodeAsk(Ask{Kind: AskPage, ID: 1, From: 5, Count: 257}))
	refuseAsk("an empty needle", EncodeAsk(Ask{Kind: AskFind, ID: 1}))
	refuseAsk("a needle with a control character", EncodeAsk(Ask{Kind: AskFind, ID: 1, Needle: "a\x1bb"}))
	refuseAsk("a needle of 257 bytes", EncodeAsk(Ask{Kind: AskFind, ID: 1, Needle: strings.Repeat("n", 257)}))
	refuseAsk("a needle that is not UTF-8", EncodeAsk(Ask{Kind: AskFind, ID: 1, Needle: "a\xffb"}))
	refuseAsk("an id past 32 bits", append([]byte{1, 1, 0x80, 0x80, 0x80, 0x80, 0x10}, page[3:]...))
	refuseAsk("a byte after the ask", append(bytes.Clone(page), 0))
	refuseAsk("cut short", page[:len(page)-1])
	const screen = 0x5eed_0000_0001_0001
	answers := []struct {
		name string
		a    Answer
	}{
		{"a page", Answer{Kind: AskPage, ID: 1, Screen: screen, Layout: 0, Oldest: 40, Newest: 110, Cols: v.Cols, First: 100, Lines: v.Lines}},
		{"a page partly gone, after a reflow", Answer{Kind: AskPage, ID: 2, Screen: screen, Layout: 2, Status: HistoryReflowed, Oldest: 40, Newest: 110, Cols: v.Cols, First: 40, Gone: 5, Lines: v.Lines[:1]}},
		{"no history on the alternate screen", Answer{Kind: AskPage, ID: 3, Screen: screen, Status: HistoryUnavailable, Oldest: 0, Newest: 23, Cols: 80, First: 0}},
		{"hits, more to come", Answer{Kind: AskFind, ID: 7, Screen: screen, Oldest: 0, Newest: 5000, More: true, Hits: []Hit{{Addr: 4990, X: 3, EndAddr: 4990, EndX: 8}, {Addr: 120, X: 78, EndAddr: 121, EndX: 1}}}},
		{"the last hits, cut", Answer{Kind: AskFind, ID: 7, Screen: screen, Status: HistoryCut, Oldest: 0, Newest: 5000, Hits: []Hit{{Addr: 3, X: 0, EndAddr: 3, EndX: 5}}}},
		{"hits after years of output", Answer{Kind: AskFind, ID: 9, Screen: screen, Oldest: 1<<53 - 9000, Newest: 1<<53 - 1, Hits: []Hit{{Addr: 1<<53 - 2, X: 0, EndAddr: 1<<53 - 1, EndX: 3}}}},
		{"a find that is busy", Answer{Kind: AskFind, ID: 8, Screen: screen, Status: HistoryBusy, Oldest: 0, Newest: 5000}},
	}
	for _, a := range answers {
		b := EncodeAnswer(a.a)
		back, err := DecodeAnswer(b)
		if err != nil {
			t.Fatalf("%s: %v", a.name, err)
		}
		vs.Answers = append(vs.Answers, answerVector{Name: a.name, Hex: hex.EncodeToString(b), Digest: answerDigest(back)})
	}
	refuseAnswer := func(name string, a Answer, edit func([]byte) []byte) {
		b := EncodeAnswer(a)
		if edit != nil {
			b = edit(bytes.Clone(b))
		}
		if _, err := DecodeAnswer(b); err == nil {
			t.Fatalf("answer %s: taken", name)
		}
		vs.RefusedAnswers = append(vs.RefusedAnswers, refusedBytes{name, hex.EncodeToString(b)})
	}
	good := answers[0].a
	refuseAnswer("version 2", good, func(b []byte) []byte { b[0] = 2; return b })
	refuseAnswer("kind 9", good, func(b []byte) []byte { b[1] = 9; return b })
	refuseAnswer("status 5", Answer{Kind: AskFind, Screen: screen, Status: 5}, nil)
	refuseAnswer("oldest after newest", Answer{Kind: AskFind, Screen: screen, Oldest: 9, Newest: 3}, nil)
	refuseAnswer("rows before the oldest", Answer{Kind: AskPage, Screen: screen, Oldest: 40, Newest: 110, Cols: v.Cols, First: 39, Lines: v.Lines}, nil)
	refuseAnswer("rows past the newest", Answer{Kind: AskPage, Screen: screen, Oldest: 40, Newest: 110, Cols: v.Cols, First: 109, Lines: v.Lines}, nil)
	refuseAnswer("a page of no columns", Answer{Kind: AskPage, Screen: screen, Oldest: 0, Newest: 1}, nil)
	refuseAnswer("a row wider than the page", Answer{Kind: AskPage, Screen: screen, Oldest: 0, Newest: 10, Cols: 3, First: 0, Lines: v.Lines[:1]}, nil)
	refuseAnswer("a hit that ends before it begins", Answer{Kind: AskFind, Screen: screen, Newest: 9, Hits: []Hit{{Addr: 5, X: 4, EndAddr: 5, EndX: 2}}}, nil)
	refuseAnswer("a hit of 258 rows", Answer{Kind: AskFind, Screen: screen, Newest: 999, Hits: []Hit{{Addr: 5, EndAddr: 262}}}, nil)
	refuseAnswer("an address past 2^53", Answer{Kind: AskFind, Screen: screen, Newest: 1<<53 - 1}, func(b []byte) []byte {
		// newest is the last 8-byte varint before more and nhits: make it 2^53.
		i := len(b) - 2 - 8
		copy(b[i:], []byte{0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x10})
		return b
	})
	refuseAnswer("a hit past the last column", Answer{Kind: AskFind, Screen: screen, Newest: 9, Hits: []Hit{{Addr: 5, X: 1000, EndAddr: 6}}}, nil)
	refuseAnswer("more 2", Answer{Kind: AskFind, Screen: screen, Newest: 9}, func(b []byte) []byte { b[len(b)-2] = 2; return b })
	refuseAnswer("a byte after the answer", good, func(b []byte) []byte { return append(b, 0) })
	refuseAnswer("cut short", good, func(b []byte) []byte { return b[:len(b)-1] })
	return vs
}

// TestHistoryVectors holds the committed cases to what this package writes and reads.
func TestHistoryVectors(t *testing.T) {
	vs := makeHistoryVectors(t)
	out, err := json.MarshalIndent(vs, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	out = append(out, '\n')
	if have, _ := os.ReadFile(historyVectorsFile); !bytes.Equal(have, out) {
		fmt.Printf("<<<VECTORS\n%s>>>VECTORS\n", out)
		t.Fatalf("%s is not what this package makes; it is printed between <<<VECTORS and >>>VECTORS", historyVectorsFile)
	}
}

// FuzzHistory reads any bytes as an ask and as an answer: each is taken or refused, never more,
// and what is taken is written back the same.
func FuzzHistory(f *testing.F) {
	b, err := os.ReadFile(historyVectorsFile)
	if err != nil {
		f.Fatal(err)
	}
	var vs historyVectors
	if err := json.Unmarshal(b, &vs); err != nil {
		f.Fatal(err)
	}
	for _, x := range vs.Asks {
		p, _ := hex.DecodeString(x.Hex)
		f.Add(p)
	}
	for _, x := range vs.Answers {
		p, _ := hex.DecodeString(x.Hex)
		f.Add(p)
	}
	f.Fuzz(func(t *testing.T, p []byte) {
		if a, err := DecodeAsk(p); err == nil {
			if back, err := DecodeAsk(EncodeAsk(a)); err != nil || back != a {
				t.Fatalf("an ask written back is not itself: %v", err)
			}
		}
		if a, err := DecodeAnswer(p); err == nil {
			back, err := DecodeAnswer(EncodeAnswer(a))
			if err != nil || answerCanon(back) != answerCanon(a) {
				t.Fatalf("an answer written back is not itself: %v", err)
			}
		}
	})
}
