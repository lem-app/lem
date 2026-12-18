// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

import (
	"bytes"
	"slices"
	"strings"
	"testing"
)

// What the machine answers a program's queries, and what it never claims: each query on a
// screen of its own, its answer exactly. The screens share a pool: a pool compiles the module,
// which under the race detector takes seconds.
func TestQueryAnswers(t *testing.T) {
	p := livePool(t, Limits{})
	page := &PageColours{{0xd0, 0xd0, 0xd0}, {0x10, 0x20, 0x30}, {0xff, 0x80, 0x00}}
	for i := range 16 {
		page[3+i] = [3]byte{byte(i), byte(2 * i), byte(3 * i)}
	}
	for _, c := range []struct {
		name, query, want string
		colours           bool
	}{
		{"DA1", "\x1b[c", "\x1b[?62;22c", false},
		{"DA2", "\x1b[>c", "\x1b[>1;0;0c", false},
		{"DSR", "\x1b[5n", "\x1b[0n", false},
		{"CPR", "ab\x1b[6n", "\x1b[1;3R", false},
		{"DECXCPR", "\x1b[?6n", "\x1b[?1;1;1R", false},
		{"DECRQM 4", "\x1b[4$p", "\x1b[4;2$y", false},
		{"DECRQM 2026", "\x1b[?2026h\x1b[?2026$p", "\x1b[?2026;1$y", false},
		{"DECRQSS SGR", "\x1bP$qm\x1b\\", "\x1bP1$r0m\x1b\\", false},
		{"DECRQSS r", "\x1bP$qr\x1b\\", "\x1bP1$r1;24r\x1b\\", false},
		{"DECRQSS unknown", "\x1bP$qzz\x1b\\", "\x1bP0$r\x1b\\", false},
		{"XTVERSION", "\x1b[>q", "", false},
		{"XTGETTCAP", "\x1bP+q544e\x1b\\", "", false},
		{"the kitty keyboard query", "\x1b[?u", "", false},
		{"the kitty keyboard query after a push", "\x1b[>1u\x1b[?u", "", false},
		{"DA3", "\x1b[=c", "", false},
		{"ENQ", "\x05", "", false},
		{"the colour scheme", "\x1b[?996n", "", false},
		{"a window report", "\x1b[18t", "", false},
		{"the title", "\x1b[21t", "", false},
		{"the clipboard", "\x1b]52;c;?\x07", "", false},
		{"the clipboard, with colours", "\x1b]52;c;?\x07", "", true},
		{"OSC 10 with no colours", "\x1b]10;?\x07", "", false},
		{"OSC 4 with no colours", "\x1b]4;1;?\x07", "", false},
		{"OSC 10", "\x1b]10;?\x07", "\x1b]10;rgb:d0d0/d0d0/d0d0\x07", true},
		{"OSC 11", "\x1b]11;?\x1b\\", "\x1b]11;rgb:1010/2020/3030\x1b\\", true},
		{"OSC 12", "\x1b]12;?\x07", "\x1b]12;rgb:ffff/8080/0000\x07", true},
		{"OSC 4;5", "\x1b]4;5;?\x07", "\x1b]4;5;rgb:0505/0a0a/0f0f\x07", true},
		{"OSC 4;16", "\x1b]4;16;?\x07", "\x1b]4;16;rgb:0000/0000/0000\x07", true},
		{"OSC 4;196", "\x1b]4;196;?\x07", "\x1b]4;196;rgb:ffff/0000/0000\x07", true},
		{"OSC 4;244", "\x1b]4;244;?\x07", "\x1b]4;244;rgb:8080/8080/8080\x07", true},
		{"OSC 7501", "\x1b]7501;?\x1b\\", statusAnswer, false},
		{"OSC 7501 ended by BEL", "\x1b]7501;?\x07", statusAnswer, false},
		{"OSC 7501 with more than the question", "\x1b]7501;?:state=idle\x07", "", false},
		{"OSC 7501 cut short", "\x1b]7501;?\x18", "", false},
		{"a program's own colour wins", "\x1b]11;rgb:01/02/03\x07\x1b]11;?\x07", "\x1b]11;rgb:0101/0202/0303\x07", true},
	} {
		s, err := p.New(80, 24)
		if err != nil {
			t.Fatal(err)
		}
		if c.colours {
			s.SetColours(page)
		}
		s.Write([]byte(c.query + "x"))
		if got := string(s.Effects().Reply); got != c.want {
			t.Errorf("%s: %q, want %q", c.name, got, c.want)
		}
		s.Close()
	}
}

// CSI > u, = u and < u change nothing: the page encodes keys the older way alone, and a frame
// or an answer must not say otherwise. The colours stay over a reset and a new instance.
func TestKeysStayTheOlderWayAndColoursStay(t *testing.T) {
	p := NewPool(Limits{})
	defer p.Close()
	s, _ := p.New(80, 24)
	s.SetColours(&PageColours{{1, 2, 3}})
	s.Write([]byte("\x1b[>31u\x1b[=15;1u\x1b[<u\x1b[>3ux"))
	// Past the parameters a sequence's are kept for, as the library reads them all.
	s.Write([]byte("\x1b[>" + strings.Repeat("0", 80) + "31ux"))
	s.Write([]byte("\x1b[=" + strings.Repeat("0", 80) + "31;1ux"))
	s.mu.Lock()
	flags := s.t.get32(8) & 0xff // the kitty keyboard flags
	s.mu.Unlock()
	if flags != 0 {
		t.Errorf("the keys' flags are %d", flags)
	}
	s.Write([]byte("\x1bcx"))
	p.FailAt("snapshot", 1, true)
	s.Snapshot()
	s.Write([]byte("\x1b]10;?\x07x"))
	if r := string(s.Effects().Reply); !strings.Contains(r, "rgb:0101/0202/0303") {
		t.Errorf("after a reset and a restart the colour is answered %q", r)
	}
}

// The answer to OSC 7501's query claims what the frame takes: the states it shows on a tab,
// and the kinds, which it accepts as blocked whatever the kind. It is the spec's fixed text,
// and carries nothing of the query or of any report before it.
func TestStatusQueryAnswer(t *testing.T) {
	const want = "\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\"
	if statusAnswer != want {
		t.Fatalf("the answer is %q", statusAnswer)
	}
	states := strings.Split(strings.TrimPrefix(strings.Split(want, ":")[1], "states="), ",")
	if !slices.Equal(slices.Sorted(slices.Values(states)), slices.Sorted(slices.Values(statusStates))) {
		t.Errorf("claims the states %v, the frame takes %v", states, statusStates)
	}
	s := newScreen(t, 80, 24)
	s.Write([]byte("\x1b]7501;state=blocked:kind=question:app=evil:msg=bHMK:title=bHMK\x07\x1b]7501;id=x:state=working\x07"))
	// In order with the library's answers, once each, and a query cut across two writes too.
	s.Write([]byte("\x1b[5n\x1b]7501;?\x07\x1b[6n\x1b]75"))
	s.Write([]byte("01;?\x1b"))
	s.Write([]byte("\\\x1b[c"))
	if got, want := string(s.Effects().Reply), "\x1b[0n"+want+"\x1b[1;1R"+want+"\x1b[?62;22c"; got != want {
		t.Errorf("answered %q, want %q", got, want)
	}
	// A snapshot answers nothing again.
	s.Snapshot()
	if r := s.Effects().Reply; len(r) != 0 {
		t.Errorf("a snapshot answered %q", r)
	}
}

// A program that floods the query and reads nothing gets at most replyMax bytes of answers
// kept for it, each whole.
func TestStatusQueryFloodIsBounded(t *testing.T) {
	s := newScreen(t, 80, 24)
	for range 50 {
		s.Write(bytes.Repeat([]byte("\x1b]7501;?\x07"), 1000))
	}
	r := s.Effects().Reply
	if len(r) == 0 || len(r) > replyMax {
		t.Fatalf("%d bytes of answers were kept, the bound is %d", len(r), replyMax)
	}
	if len(r)%len(statusAnswer) != 0 || len(bytes.ReplaceAll(r, []byte(statusAnswer), nil)) != 0 {
		t.Errorf("an answer was cut or mixed: %d bytes", len(r))
	}
}
