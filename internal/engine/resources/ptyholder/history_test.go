// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/screen"
)

// answers reads a subscription of frames: frames into a view (acked), answers into a list.
type answers struct {
	mu   sync.Mutex
	v    screen.View
	got  []screen.Answer
	err  error
	at   map[string]time.Time
	seen func(string)
}

func readAnswers(t *testing.T, v *View, ack bool) *answers {
	a := &answers{}
	go func() {
		var fb, ab []byte
		for {
			ev, err := v.Next()
			if err != nil {
				a.mu.Lock()
				a.err = err
				a.mu.Unlock()
				return
			}
			switch ev.Kind {
			case EventRows:
				fb = append(fb, ev.Data...)
				if !ev.Last {
					continue
				}
				a.mu.Lock()
				err := a.v.Apply(fb)
				seq := a.v.Seq
				a.mu.Unlock()
				fb = nil
				if err != nil {
					t.Errorf("a frame refused: %v", err)
					return
				}
				if ack {
					_ = v.Ack(seq, 16*time.Millisecond, false)
				}
			case EventRowsAnswer:
				ab = append(ab, ev.Data...)
				if !ev.Last {
					continue
				}
				ans, err := screen.DecodeAnswer(ab)
				ab = nil
				if err != nil {
					t.Errorf("an answer refused: %v", err)
					return
				}
				a.mu.Lock()
				a.got = append(a.got, ans)
				a.mu.Unlock()
			}
		}
	}()
	return a
}

func (a *answers) ended() bool { return a.failure() != "" }

func (a *answers) failure() string {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.err == nil {
		return ""
	}
	return a.err.Error()
}

func (a *answers) of(id uint32) []screen.Answer {
	a.mu.Lock()
	defer a.mu.Unlock()
	var out []screen.Answer
	for _, x := range a.got {
		if x.ID == id {
			out = append(out, x)
		}
	}
	return out
}

func (a *answers) shows(text string) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	for _, l := range a.v.Lines {
		var b strings.Builder
		for _, c := range l.Cells(a.v.Cols) {
			b.WriteString(c.Text)
		}
		if strings.Contains(b.String(), text) {
			return true
		}
	}
	return false
}

func lineText(l screen.Line, cols int) string {
	var b strings.Builder
	for _, c := range l.Cells(cols) {
		b.WriteString(c.Text)
	}
	return b.String()
}

// History and find through the holder, for the owner's typist and viewer: a page
// of rows that left the screen, and a find's hits, which are those rows.
func TestHistoryAndFindThroughTheHolder(t *testing.T) {
	h := realHolder(t, nil)
	id := termID()
	h.create(id)
	ty, err := h.c.TypeRows(ctx(t), id, false, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer ty.Close()
	owner := readAnswers(t, &ty.View, true)
	gv, err := h.c.ViewRows(ctx(t), id, false, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer gv.Close()
	guest := readAnswers(t, gv, true)
	if err := ty.Input([]byte("i=0; while [ $i -lt 3000 ]; do echo history line $i; i=$((i+1)); done; echo done$((6*7))\r")); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the output", func() bool { return owner.shows("done42") })
	for _, c := range []struct {
		name string
		v    *View
		a    *answers
	}{{"owner", &ty.View, owner}, {"view", gv, guest}} {
		if err := c.v.Ask(screen.EncodeAsk(screen.Ask{Kind: screen.AskPage, ID: 1, From: 0, Count: 1})); err != nil {
			t.Fatal(err)
		}
		waitFor(t, c.name+"'s probe", func() bool { return len(c.a.of(1)) == 1 })
		probe := c.a.of(1)[0]
		from := probe.Newest - 100
		if err := c.v.Ask(screen.EncodeAsk(screen.Ask{Kind: screen.AskPage, ID: 2, Layout: probe.Layout, From: from, Count: 50})); err != nil {
			t.Fatal(err)
		}
		waitFor(t, c.name+"'s page", func() bool { return len(c.a.of(2)) == 1 })
		p := c.a.of(2)[0]
		if p.Status != screen.HistoryOK || len(p.Lines) != 50 || p.First != from {
			t.Fatalf("%s: a page of %d rows from %d, status %d", c.name, len(p.Lines), p.First, p.Status)
		}
		if !strings.Contains(lineText(p.Lines[0], p.Cols), "history line") {
			t.Fatalf("%s: the page's first row is %q", c.name, lineText(p.Lines[0], p.Cols))
		}
		if err := c.v.Ask(screen.EncodeAsk(screen.Ask{Kind: screen.AskFind, ID: 3, Layout: probe.Layout, Needle: "history line 2999"})); err != nil {
			t.Fatal(err)
		}
		waitFor(t, c.name+"'s find", func() bool { return len(c.a.of(3)) > 0 })
		f := c.a.of(3)[0]
		if len(f.Hits) == 0 {
			t.Fatalf("%s: no hits", c.name)
		}
		if err := c.v.Ask(screen.EncodeAsk(screen.Ask{Kind: screen.AskPage, ID: 4, Layout: f.Layout, From: f.Hits[0].Addr, Count: 1})); err != nil {
			t.Fatal(err)
		}
		waitFor(t, c.name+"'s page at the hit", func() bool { return len(c.a.of(4)) == 1 })
		at := c.a.of(4)[0]
		if !strings.Contains(lineText(at.Lines[0], at.Cols), "history line 2999") {
			t.Fatalf("%s: the hit's row is %q", c.name, lineText(at.Lines[0], at.Cols))
		}
	}
}

// The planted attacks: an ask that is not one, and a flood of asks. The controls: the first
// ends that subscription; the second is answered busy past the queue, and nothing waits
// unbounded.
func TestHostileAsks(t *testing.T) {
	h := realHolder(t, nil)
	id := termID()
	h.create(id)
	v, err := h.c.ViewRows(ctx(t), id, false, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer v.Close()
	a := readAnswers(t, v, true)
	for i := range 400 {
		if err := v.Ask(screen.EncodeAsk(screen.Ask{Kind: screen.AskPage, ID: uint32(i + 1), From: 0, Count: 256})); err != nil {
			t.Fatal(err)
		}
	}
	waitFor(t, "every ask answered", func() bool {
		a.mu.Lock()
		defer a.mu.Unlock()
		return len(a.got) == 400
	})
	busy := 0
	for _, x := range a.got {
		if x.Status == screen.HistoryBusy {
			busy++
		}
	}
	if busy == 0 {
		t.Error("400 asks at once, none answered busy")
	}
	t.Logf("400 asks at once: %d answered busy", busy)
	if err := v.Ask([]byte{1, 9, 0, 0}); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the subscription to end", func() bool {
		a.mu.Lock()
		defer a.mu.Unlock()
		return a.err != nil
	})
}

// Guests' finds, running without end on a long scrollback, do not slow what the owner's
// typing shows.
func TestGuestsFindsDoNotSlowTheOwner(t *testing.T) {
	skipGuestFrames(t)
	h := realHolder(t, nil)
	id := termID()
	h.create(id)
	ty, err := h.c.TypeRows(ctx(t), id, false, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer ty.Close()
	owner := readAnswers(t, &ty.View, true)
	if err := ty.Input([]byte("i=0; while [ $i -lt 20000 ]; do echo scrollback row $i of a long history; i=$((i+1)); done; echo ready$((6*7))\r")); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the output", func() bool { return owner.shows("ready42") })
	echo := func() []time.Duration {
		var lat []time.Duration
		for i := range 40 {
			k := string(rune('a' + i%26))
			marker := strings.Repeat(k, 3)
			t0 := time.Now()
			if err := ty.Input([]byte(marker)); err != nil {
				t.Fatal(err)
			}
			waitFor(t, "an echo", func() bool { return owner.shows(marker) })
			lat = append(lat, time.Since(t0))
			_ = ty.Input([]byte("\x15"))
			time.Sleep(20 * time.Millisecond)
		}
		slices.Sort(lat)
		return lat
	}
	alone := echo()
	stop := make(chan struct{})
	var wg sync.WaitGroup
	for g := range 4 {
		gv, err := h.c.ViewRows(ctx(t), id, true, 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		defer gv.Close()
		readAnswers(t, gv, true)
		wg.Add(1)
		go func() {
			defer wg.Done()
			for n := 0; ; n++ {
				select {
				case <-stop:
					return
				case <-time.After(5 * time.Millisecond):
				}
				_ = gv.Ask(screen.EncodeAsk(screen.Ask{Kind: screen.AskFind, ID: uint32(n + 1), Needle: "row " + string(rune('0'+(n+g)%10))}))
			}
		}()
	}
	beside := echo()
	close(stop)
	wg.Wait()
	q := func(d []time.Duration, x float64) time.Duration { return d[min(int(x*float64(len(d))), len(d)-1)] }
	t.Logf("the owner's echo: alone p50 %v p95 %v; beside four guests finding p50 %v p95 %v", q(alone, .5), q(alone, .95), q(beside, .5), q(beside, .95))
	if q(beside, .95) > q(alone, .95)+50*time.Millisecond {
		t.Errorf("the guests' finds slowed the owner's echo: p95 %v against %v", q(beside, .95), q(alone, .95))
	}
}

// A guest's find goes at a guest's pace: over the same rows, a find that finds nothing takes
// a guest many times what it takes the owner, and a common needle answers a guest no more
// hits than a guest's bound.
func TestGuestFindsGoAtTheirOwnPace(t *testing.T) {
	skipGuestFrames(t)
	h := realHolder(t, nil)
	id := termID()
	h.create(id)
	ty, err := h.c.TypeRows(ctx(t), id, false, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer ty.Close()
	owner := readAnswers(t, &ty.View, true)
	gv, err := h.c.ViewRows(ctx(t), id, true, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer gv.Close()
	guest := readAnswers(t, gv, true)
	if err := ty.Input([]byte("i=0; while [ $i -lt 3000 ]; do echo pace row $i; i=$((i+1)); done; echo ready$((6*7))\r")); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the output", func() bool { return owner.shows("ready42") })
	timed := func(v *View, a *answers, id uint32, needle string) (time.Duration, int) {
		t0 := time.Now()
		if err := v.Ask(screen.EncodeAsk(screen.Ask{Kind: screen.AskFind, ID: id, Needle: needle})); err != nil {
			t.Fatal(err)
		}
		waitFor(t, "the find's last answer", func() bool {
			for _, x := range a.of(id) {
				if !x.More {
					return true
				}
			}
			return false
		})
		hits := 0
		for _, x := range a.of(id) {
			hits += len(x.Hits)
		}
		return time.Since(t0), hits
	}
	ownerTook, _ := timed(&ty.View, owner, 1, "not there at all")
	guestTook, _ := timed(gv, guest, 2, "not there at all")
	t.Logf("a find of nothing over 3000 rows: the owner's %v, a guest's %v", ownerTook, guestTook)
	if guestTook < 3*ownerTook {
		t.Errorf("a guest's find took %v, the owner's %v: not at a guest's pace", guestTook, ownerTook)
	}
	_, ownerHits := timed(&ty.View, owner, 3, "pace row")
	time.Sleep(time.Second) // a guest's next find no sooner than a second after the last
	_, guestHits := timed(gv, guest, 4, "pace row")
	if guestHits != guestPace.hits || ownerHits != ownerPace.hits {
		t.Errorf("a common needle: %d hits to the owner, %d to a guest", ownerHits, guestHits)
	}
}

// One guest's find at a time a terminal: a second guest's, while the first runs, is answered
// busy at once, so that guests together cost the owner no more than one.
func TestOneGuestFindAtATime(t *testing.T) {
	skipGuestFrames(t)
	h := realHolder(t, nil)
	id := termID()
	h.create(id)
	ty, err := h.c.TypeRows(ctx(t), id, false, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer ty.Close()
	owner := readAnswers(t, &ty.View, true)
	if err := ty.Input([]byte("i=0; while [ $i -lt 3000 ]; do echo pace row $i; i=$((i+1)); done; echo ready$((6*7))\r")); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the output", func() bool { return owner.shows("ready42") })
	var guests []*answers
	var views []*View
	for range 2 {
		v, err := h.c.ViewRows(ctx(t), id, true, 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		defer v.Close()
		views = append(views, v)
		guests = append(guests, readAnswers(t, v, true))
	}
	// Hits found early, and the rest of the rows still to read.
	_ = views[0].Ask(screen.EncodeAsk(screen.Ask{Kind: screen.AskFind, ID: 1, Needle: "pace row 29"}))
	waitFor(t, "the first find under way", func() bool { return len(guests[0].of(1)) > 0 })
	_ = views[1].Ask(screen.EncodeAsk(screen.Ask{Kind: screen.AskFind, ID: 2, Needle: "not there either"}))
	waitFor(t, "the second guest's answer", func() bool { return len(guests[1].of(2)) > 0 })
	if a := guests[1].of(2)[0]; a.Status != screen.HistoryBusy {
		t.Errorf("a second guest's find while one ran: status %d", a.Status)
	}
	if first := guests[0].of(1); !first[0].More {
		t.Fatal("the first find had ended: the test asked too late")
	}
}

// skipGuestFrames skips a test of how the holder paces a guest's frames: the holder refuses
// guests frames until reading them cannot use up the terminal library's memory, and the
// pacing holds again once they are let back.
func skipGuestFrames(t *testing.T) {
	t.Helper()
	t.Skip("the holder sends a guest no frames")
}
