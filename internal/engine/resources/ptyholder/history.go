// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"sync"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/screen"
)

// History and find on a subscription of frames (screen/historywire.go has the form): the
// engine passes a reader's ask on (msgRowsAsk), and the answer comes back in pieces
// (msgRowsAnswer) between the subscription's other messages.
//
// Each subscription answers its asks in order, one at a time, at a pace of its own; a find
// runs a bounded step at a time and gives the screen's lock up between steps, so no key of
// anyone's waits behind it. A guest's are slower, fewer and shorter, and a terminal runs one
// guest's find at a time: nothing a guest asks slows the owner.

// historyScreen is a screen that answers history and find: screen.Screen is one.
type historyScreen interface {
	Page(a screen.Ask) (screen.Answer, error)
	NewFind(needle string) *screen.Find
	Epoch() uint64
}

type historyPace struct {
	// The most hits a find answers.
	hits int
	// Pages a second, and a find's steps: the rest after each (a step reads a page's
	// piece, a screen's height or fewer rows), and the most time a find runs before it
	// answers that it was cut.
	pages    int
	rest     time.Duration
	findTime time.Duration
}

var (
	ownerPace = historyPace{hits: 1000, pages: 100, rest: time.Millisecond, findTime: 10 * time.Second}
	guestPace = historyPace{hits: 200, pages: 20, rest: 10 * time.Millisecond, findTime: 3 * time.Second}
)

const (
	// The least time between two guests' finds beginning on one terminal.
	guestFindGap = time.Second
	// Asks a subscription has waiting; past it one is answered busy.
	historyQueue = 4
	// The answers' pieces waiting to be written; past it an answer is not sent, and the
	// reader asks again.
	historyHeld = 1 << 20
)

// asker answers one subscription's asks.
type asker struct {
	s     *sub
	pace  historyPace
	asks  chan screen.Ask
	stop  chan uint32
	once  sync.Once
	done  chan struct{}
	pages []time.Time
}

func newAsker(s *sub) *asker {
	a := &asker{s: s, pace: ownerPace, asks: make(chan screen.Ask, historyQueue), stop: make(chan uint32, historyQueue), done: make(chan struct{})}
	if s.guest {
		a.pace = guestPace
	}
	go a.run()
	return a
}

func (a *asker) close() { a.once.Do(func() { close(a.done) }) }

// ask takes an ask's bytes from the engine; false for one that is not an ask, which ends the
// subscription.
func (a *asker) ask(body []byte) bool {
	q, err := screen.DecodeAsk(body)
	if err != nil {
		return false
	}
	if q.Kind == screen.AskStop {
		select {
		case a.stop <- q.ID:
		default:
		}
		return true
	}
	if q.Kind == screen.AskFind {
		// A new find ends the one that runs.
		select {
		case a.stop <- 0:
		default:
		}
	}
	select {
	case a.asks <- q:
	default:
		a.answer(screen.Answer{Kind: q.Kind, ID: q.ID, Status: screen.HistoryBusy, Cols: 1})
	}
	return true
}

func (a *asker) screen() historyScreen {
	t := a.s.t
	t.mu.Lock()
	defer t.mu.Unlock()
	h, _ := t.scr.(historyScreen)
	return h
}

func (a *asker) run() {
	for {
		select {
		case <-a.done:
			return
		case q := <-a.asks:
			scr := a.screen()
			if scr == nil {
				continue
			}
			func() {
				defer a.s.t.contain()
				switch q.Kind {
				case screen.AskPage:
					a.page(scr, q)
				case screen.AskFind:
					a.find(scr, q)
				}
			}()
		}
	}
}

func (a *asker) page(scr historyScreen, q screen.Ask) {
	now := time.Now()
	keep := a.pages[:0]
	for _, at := range a.pages {
		if now.Sub(at) < time.Second {
			keep = append(keep, at)
		}
	}
	a.pages = keep
	if len(a.pages) >= a.pace.pages {
		a.answer(screen.Answer{Kind: screen.AskPage, ID: q.ID, Screen: scr.Epoch(), Status: screen.HistoryBusy, Cols: 1})
		return
	}
	a.pages = append(a.pages, now)
	ans, err := scr.Page(q)
	if err != nil {
		return
	}
	a.answer(ans)
}

func (a *asker) find(scr historyScreen, q screen.Ask) {
	t := a.s.t
	if a.s.guest {
		// One guest's find at a time a terminal, and none begun sooner than guestFindGap
		// after the last began: a find's first feed holds the screen for some milliseconds.
		t.mu.Lock()
		busy := t.guestFind || time.Since(t.guestFindAt) < guestFindGap
		if !busy {
			t.guestFind, t.guestFindAt = true, time.Now()
		}
		t.mu.Unlock()
		if busy {
			a.answer(screen.Answer{Kind: screen.AskFind, ID: q.ID, Screen: scr.Epoch(), Status: screen.HistoryBusy})
			return
		}
		defer func() {
			t.mu.Lock()
			t.guestFind = false
			t.mu.Unlock()
		}()
	}
	// Stops asked before this find began were for finds that have ended, unless one names it.
	for drained := false; !drained; {
		select {
		case id := <-a.stop:
			if id == q.ID {
				return
			}
		default:
			drained = true
		}
	}
	f := scr.NewFind(q.Needle)
	defer f.Close()
	end := time.Now().Add(a.pace.findTime)
	sent := 0
	// Hits go as they are found, newest first, in answers of more; the last says it is.
	send := func(hits []screen.Hit, status byte, more bool) {
		ans := screen.Answer{Kind: screen.AskFind, ID: q.ID, Screen: scr.Epoch(), Layout: f.Layout(), Status: status, More: more, Hits: hits}
		if p, err := scr.Page(screen.Ask{Kind: screen.AskPage, Layout: f.Layout(), Count: 1}); err == nil {
			ans.Oldest, ans.Newest = p.Oldest, p.Newest
		}
		a.answer(ans)
	}
	for {
		done, err := f.Step()
		if err != nil {
			return
		}
		hits := f.Take()
		cut := false
		if left := a.pace.hits - sent; len(hits) >= left {
			hits, cut = hits[:left], true
		}
		for len(hits) > 0 {
			n := min(len(hits), 512)
			last := (done || cut) && n == len(hits)
			status := byte(screen.HistoryOK)
			if cut && last {
				status = screen.HistoryCut
			}
			send(hits[:n], status, !last)
			sent += n
			hits = hits[n:]
			if last {
				return
			}
		}
		if cut || done {
			status := byte(screen.HistoryOK)
			if cut {
				status = screen.HistoryCut
			}
			send(nil, status, false)
			return
		}
		if time.Now().After(end) {
			send(nil, screen.HistoryCut, false)
			return
		}
		select {
		case <-a.done:
			return
		case id := <-a.stop:
			if id == 0 || id == q.ID {
				return
			}
		case <-time.After(a.pace.rest):
		}
	}
}

// answer sends an answer in pieces, after what the subscription has waiting; an answer there
// is no room for is not sent.
func (a *asker) answer(ans screen.Answer) {
	b := screen.EncodeAnswer(ans)
	s, t := a.s, a.s.t
	var fs [][]byte
	for len(b) > 0 || fs == nil {
		n := min(len(b), RowsPiece)
		last := byte(0)
		if n == len(b) {
			last = 1
		}
		fs = append(fs, frame(msgRowsAnswer, append([]byte{last}, b[:n]...)))
		b = b[n:]
	}
	size := int64(0)
	for _, f := range fs {
		size += int64(len(f))
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if s.gone || s.queued+size > historyHeld {
		return
	}
	for _, f := range fs {
		s.t.srv.charge(int64(len(f)))
		s.enqueue(f)
	}
}
