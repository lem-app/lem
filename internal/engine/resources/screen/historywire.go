// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

// History and find on a stream of frames, version 1: what a reader asks of the rows that
// left the top of the screen, and what it is answered. internal/control/web/rows.js reads and
// writes the same form; protocol/vectors/rows-history-v1.json holds the cases both are held to.
//
//	ask    = version:u8 kind:u8 id layout body
//	         kind 1, a page: from count          (count 1..256)
//	         kind 2, find:   len needle          (1..256 bytes of UTF-8, no control)
//	         kind 3, stop:   nothing             (the find id asked)
//	answer = version:u8 kind:u8 id screen:u64 layout status:u8 oldest newest body
//	         kind 1, a page: cols first gone nstyles style* nlinks link* nrows row*
//	         kind 2, hits:   more:u8 nhits hit*  (hit = addr x endaddr endx)
//	row    = rflags:u8 nruns run*                (as in a frame's row)
//
// An address is a row of the primary screen and its scrollback, counted from the first row
// the terminal ever had, and stays the row's while output comes: the screen's top row has
// address newest-rows+1, its scrollback's oldest row the address oldest. A row whose address
// is less than oldest is gone. While the alternate screen shows, there is no history to read
// (status unavailable).
//
// screen is the screen's epoch, as its frames say it: an answer of another screen is not the
// reader's. layout counts the times the rows were laid out again at another width. After it, an
// address is the row as far from the screen's bottom row as the row of that address was:
// the bottom row keeps its address, and a reader keeps its place by its distance from the
// bottom. An answer to an ask made in another layout says so (status reflowed), and is
// answered in the layout that holds.
//
// A page is at most 256 rows, and a find at most 512 hits an answer: a find with more is
// answered in several, more set on all but the last, and stops at 1000 hits (status cut),
// the newest. A find goes on until a stop or a new find of the same reader.
const (
	historyVersion = 1

	AskPage = 1
	AskFind = 2
	AskStop = 3

	// Statuses.
	HistoryOK          = 0
	HistoryReflowed    = 1
	HistoryUnavailable = 2
	HistoryBusy        = 3
	HistoryCut         = 4

	historyPageMax   = 256
	historyNeedleMax = 256
	historyHitsMax   = 512
	// A hit spans no more rows than a needle has bytes.
	historyHitRows = historyNeedleMax
	// Addresses last: a number every JavaScript number holds exactly.
	historyAddrMax   = 1<<53 - 1
	historyLayoutMax = 1<<32 - 1
	historyIDMax     = 1<<32 - 1
	historyStatusMax = HistoryCut
	historyAskMax    = 16 + 5 + historyNeedleMax
)

// An Ask is what a reader asks of the history.
type Ask struct {
	Kind   byte
	ID     uint32
	Layout uint32
	From   uint64
	Count  int
	Needle string
}

// A Hit is where a match is: from the cell at X of row Addr to the cell at EndX of EndAddr,
// both included.
type Hit struct {
	Addr, EndAddr uint64
	X, EndX       int
}

// An Answer is what the reader is answered.
type Answer struct {
	Kind           byte
	ID             uint32
	Screen         uint64
	Layout         uint32
	Status         byte
	Oldest, Newest uint64
	// A page.
	Cols  int
	First uint64
	// Rows asked for that are gone, before First.
	Gone  uint64
	Lines []Line
	// Hits.
	More bool
	Hits []Hit
}

// DecodeAsk reads an ask, trusting nothing of it.
func DecodeAsk(b []byte) (Ask, error) {
	r := &frameReader{b: b}
	if len(b) > historyAskMax {
		return Ask{}, refuse("an ask of %d bytes", len(b))
	}
	if v := r.u8(); r.err == nil && v != historyVersion {
		return Ask{}, refuse("ask version %d", v)
	}
	a := Ask{Kind: r.u8()}
	a.ID = uint32(r.uv(historyIDMax, "id"))
	a.Layout = uint32(r.uv(historyLayoutMax, "layout"))
	switch a.Kind {
	case AskPage:
		a.From = r.uv(historyAddrMax, "from")
		a.Count = int(r.uv(historyPageMax, "count"))
		if r.err == nil && a.Count == 0 {
			r.fail("a page of no rows")
		}
	case AskFind:
		a.Needle = r.text(historyNeedleMax, "needle")
		if r.err == nil && a.Needle == "" {
			r.fail("an empty needle")
		}
	case AskStop:
	default:
		r.fail("ask kind %d", a.Kind)
	}
	if r.err != nil {
		return Ask{}, r.err
	}
	if r.at != len(b) {
		return Ask{}, refuse("%d bytes after the ask", len(b)-r.at)
	}
	return a, nil
}

// EncodeAsk writes an ask.
func EncodeAsk(a Ask) []byte {
	w := frameWriter{}
	w.u8(historyVersion)
	w.u8(a.Kind)
	w.uv(uint64(a.ID))
	w.uv(uint64(a.Layout))
	switch a.Kind {
	case AskPage:
		w.uv(a.From)
		w.uv(uint64(a.Count))
	case AskFind:
		w.str(a.Needle)
	}
	return w.b
}

// EncodeAnswer writes an answer.
func EncodeAnswer(a Answer) []byte {
	w := frameWriter{}
	w.u8(historyVersion)
	w.u8(a.Kind)
	w.uv(uint64(a.ID))
	w.u64(a.Screen)
	w.uv(uint64(a.Layout))
	w.u8(a.Status)
	w.uv(a.Oldest)
	w.uv(a.Newest)
	switch a.Kind {
	case AskPage:
		w.uv(uint64(a.Cols))
		w.uv(a.First)
		w.uv(a.Gone)
		lines := make([]*Line, len(a.Lines))
		for i := range a.Lines {
			lines[i] = &a.Lines[i]
		}
		si, li := w.tables(lines)
		w.uv(uint64(len(lines)))
		for _, l := range lines {
			w.line(l, si, li)
		}
	case AskFind:
		if a.More {
			w.u8(1)
		} else {
			w.u8(0)
		}
		w.uv(uint64(len(a.Hits)))
		for _, h := range a.Hits {
			w.uv(h.Addr)
			w.uv(uint64(h.X))
			w.uv(h.EndAddr)
			w.uv(uint64(h.EndX))
		}
	}
	return w.b
}

// DecodeAnswer reads an answer, trusting nothing of it.
func DecodeAnswer(b []byte) (Answer, error) {
	r := &frameReader{b: b}
	if v := r.u8(); r.err == nil && v != historyVersion {
		return Answer{}, refuse("answer version %d", v)
	}
	a := Answer{Kind: r.u8()}
	a.ID = uint32(r.uv(historyIDMax, "id"))
	a.Screen = r.u64()
	a.Layout = uint32(r.uv(historyLayoutMax, "layout"))
	a.Status = r.u8()
	if a.Status > historyStatusMax {
		r.fail("status %d", a.Status)
	}
	a.Oldest = r.uv(historyAddrMax, "oldest")
	a.Newest = r.uv(historyAddrMax, "newest")
	if r.err == nil && a.Oldest > a.Newest+1 {
		r.fail("oldest %d after newest %d", a.Oldest, a.Newest)
	}
	switch a.Kind {
	case AskPage:
		a.Cols = int(r.uv(wireSideMax, "cols"))
		a.First = r.uv(historyAddrMax, "first")
		a.Gone = r.uv(historyPageMax, "gone")
		if r.err == nil && a.Cols == 0 {
			r.fail("a page of no columns")
		}
		if r.err != nil {
			break
		}
		styles, links := r.tables(uint64(a.Cols) * historyPageMax)
		n := int(r.uv(historyPageMax, "rows"))
		if r.err == nil && n > 0 && (a.First < a.Oldest || a.First+uint64(n)-1 > a.Newest) {
			r.fail("rows %d to %d outside %d to %d", a.First, a.First+uint64(n)-1, a.Oldest, a.Newest)
		}
		for i := 0; i < n && r.err == nil; i++ {
			a.Lines = append(a.Lines, r.line(0, a.Cols, styles, links))
		}
	case AskFind:
		switch m := r.u8(); m {
		case 0, 1:
			a.More = m == 1
		default:
			r.fail("more %d", m)
		}
		n := int(r.uv(historyHitsMax, "hits"))
		for i := 0; i < n && r.err == nil; i++ {
			h := Hit{Addr: r.uv(historyAddrMax, "hit")}
			h.X = int(r.uv(wireSideMax-1, "hit column"))
			h.EndAddr = r.uv(historyAddrMax, "hit end")
			h.EndX = int(r.uv(wireSideMax-1, "hit end column"))
			if r.err == nil && (h.EndAddr < h.Addr || h.EndAddr-h.Addr > historyHitRows || (h.EndAddr == h.Addr && h.EndX < h.X)) {
				r.fail("a hit that ends before it begins or goes on too long")
			}
			a.Hits = append(a.Hits, h)
		}
	default:
		r.fail("answer kind %d", a.Kind)
	}
	if r.err != nil {
		return Answer{}, r.err
	}
	if r.at != len(b) {
		return Answer{}, refuse("%d bytes after the answer", len(b)-r.at)
	}
	return a, nil
}
