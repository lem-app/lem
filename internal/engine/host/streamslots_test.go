// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	swsp "github.com/lem-app/lem/internal/engine/protocol"
	"github.com/lem-app/lem/internal/engine/session"
	"github.com/lem-app/lem/internal/protocol"
)

// slotsPage takes every frame of its connection as a page would, and grants credit only when
// told to: a hostile page takes a stream's first window and never grants more.
type slotsPage struct {
	b     *browser
	grant bool

	mu    sync.Mutex
	got   map[uint32]uint64
	reply map[uint32]bool
	ended map[uint32]string
}

func newSlotsPage(b *browser, grant bool) *slotsPage {
	p := &slotsPage{b: b, grant: grant, got: map[uint32]uint64{}, reply: map[uint32]bool{}, ended: map[uint32]string{}}
	stop, stopped := make(chan struct{}), make(chan struct{})
	b.h.t.Cleanup(func() { close(stop); <-stopped })
	go func() {
		defer close(stopped)
		for {
			select {
			case f := <-b.frames:
				p.take(f)
			case <-stop:
				return
			}
		}
	}()
	return p
}

func (p *slotsPage) take(f swsp.Frame) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if f.StreamID == 0 {
		if controlType(f) == swsp.ControlStreamReset {
			var r swsp.StreamReset
			_ = json.Unmarshal(f.Payload, &r)
			p.ended[r.StreamID] = r.Code
		}
		return
	}
	switch {
	case f.IsSYN():
		p.reply[f.StreamID] = true
		return
	case f.IsFIN():
		p.ended[f.StreamID] = "fin"
	}
	p.got[f.StreamID] += f.FlowBytes()
	if p.grant && len(f.Payload) > 0 {
		u, _ := json.Marshal(swsp.WindowUpdate{Type: swsp.ControlWindowUpdate, StreamID: f.StreamID,
			MaxBytes: p.got[f.StreamID] + swsp.InitialStreamWindow})
		p.b.send(0, swsp.FlagSYN, u)
	}
}

// painted waits for the shell on stream id to say in done that it has drawn everything. How long the
// drawing takes is the machine's: what may take no longer than waitLong is the next of it to come.
func (p *slotsPage) painted(id uint32, done string) {
	p.b.h.t.Helper()
	last, at := uint64(0), time.Now()
	for {
		if _, err := os.Stat(done); err == nil {
			return
		}
		_, ended, got := p.state(id)
		if got != last {
			last, at = got, time.Now()
		}
		if ended != "" || time.Since(at) > waitLong {
			p.b.h.t.Fatalf("not all drawn: the page has %d bytes, the last %v ago, and its stream ended with %q", got, time.Since(at), ended)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func (p *slotsPage) refused(code string) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, c := range p.ended {
		if c == code {
			return true
		}
	}
	return false
}

func (p *slotsPage) state(id uint32) (replied bool, ended string, got uint64) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.reply[id], p.ended[id], p.got[id]
}

// open sends a SYN and says whether it was admitted.
func (p *slotsPage) open(id uint32, syn string) (bool, string) {
	p.b.send(id, swsp.FlagSYN, []byte(syn))
	var replied bool
	var ended string
	waitUntil(p.b.h.t, fmt.Sprintf("an answer to SYN %d", id), func() bool {
		replied, ended, _ = p.state(id)
		return replied || ended != ""
	})
	return replied, ended
}

// starve has the engine send stream id a whole window, so that it waits for credit that never
// comes, and then ends the page's side of it.
func (p *slotsPage) starve(id uint32) {
	waitUntil(p.b.h.t, fmt.Sprintf("stream %d to use up its window", id), func() bool {
		_, ended, got := p.state(id)
		return ended != "" || got+swsp.MaxChunkSize > swsp.InitialStreamWindow
	})
	p.b.send(id, swsp.FlagFIN, nil)
}

// slotsHarness is a real terminal that takes more than a stream's window to describe, shared with
// the guest as role, its terminal's stream slots and its guests' cut down so that the attack is
// quick: owner is the terminal's own budget.
//
// What fills a stream's window is its attachment's first snapshot, which is sent whole at
// whatever pace it is taken. Output a program goes on writing would not do: an attachment that
// falls behind it is sent the screen alone in its place, a guest's once a second, so how soon
// a window of it had gone would be the pace of the machine and nothing else.
func slotsHarness(t *testing.T, role protocol.Role, budgets bool) (h *harness, id string, owner *session.Budget) {
	owner = session.NewBudget(16, session.ResourceMaxQueuedBytes)
	h = newHarness(t, harnessOpts{real: true, agents: true, cp: func(cp *fakeCP) { cp.helloAckProto = engineVersion },
		hooks: hooks{noGuestBudgets: !budgets, resourceBudget: func() *session.Budget { return owner },
			guestBudget: func(kind string) *session.Budget {
				if kind == "app" {
					return session.NewBudget(12, session.GuestAppMaxQueuedBytes)
				}
				return nil
			}}})
	h.agentView(true)
	id = h.realTerminal()
	h.realShare(id, role)
	start := newSlotsPage(h.establish(browserOpts{res: id}), true)
	if ok, ended := start.open(1, terminalSYN(id)); !ok {
		t.Fatalf("the owner's first stream: %s", ended)
	}
	// Rows of plain text, nearly all of them scrolled off the screen: a snapshot a quarter longer
	// than a window, and quick to make, which counts because a guest's next one waits three
	// times as long as the last took. The shell says it is done in a file: all of it is then in
	// the terminal but what the line to it still holds, far less than that quarter.
	done := filepath.Join(t.TempDir(), "painted")
	start.b.send(1, swsp.FlagDAT, stdin(`yes "$(printf '%079d' 0)" | head -n 16000; touch `+done+"\n"))
	start.painted(1, done)
	start.b.send(1, swsp.FlagFIN, nil)
	waitUntil(t, "the owner's first stream to end", func() bool { _, ended, _ := start.state(1); return ended != "" })
	return h, id, owner
}

// ownerGetsIn is the property: whatever the terminal's guests did, its owner opens it, and its
// agent, at once.
func ownerGetsIn(h *harness, id string) {
	h.t.Helper()
	b := h.establish(browserOpts{res: id})
	if _, reset := b.open(1, terminalSYN(id)); reset != nil {
		h.t.Fatalf("the owner's terminal stream: %+v", reset)
	}
	if _, reset := b.open(3, agentSYN(id)); reset != nil {
		h.t.Fatalf("the owner's agent stream: %+v", reset)
	}
}

// abandon has a hostile page abandon n streams, each by round, which says how many it
// abandoned, or the code a SYN was refused with. It stops at a refusal for want of a slot: the
// guest has then filled what it may.
func abandon(t *testing.T, n int, round func() (int, string)) {
	t.Helper()
	for tries := 0; n > 0; tries++ {
		if tries == 4*n+40 {
			t.Fatalf("%d streams left to abandon", n)
		}
		k, refused := round()
		switch refused {
		case "":
		case session.BusyCode:
			t.Logf("the guest was refused a slot with %d streams left to abandon", n)
			return
		default:
			// Its last attachment may not have gone yet.
			time.Sleep(20 * time.Millisecond)
		}
		n -= k
	}
}

// A guest who may type, with a page made to keep the owner out: streams that take their window
// and are finished without being read on, and agent streams left open when the terminal they
// came with is detached, again and again. Every one of them gives its slot back, so the owner
// gets in, with the guests' budget or without it.
func TestTypingGuestCannotKeepTheOwnerOut(t *testing.T) {
	parallel(t)
	for _, budgets := range []bool{false, true} {
		t.Run(fmt.Sprintf("guest budgets %v", budgets), func(t *testing.T) {
			h, id, owner := slotsHarness(t, protocol.RoleTerminalTypist, budgets)
			g := newSlotsPage(h.establish(browserOpts{res: id, permitMut: guestPermit(protocol.ActTerminalAttach)}), false)
			next := uint32(1)
			stream := func() uint32 { next += 2; return next - 2 }
			abandon(t, 24, func() (int, string) {
				term := stream()
				if ok, refused := g.open(term, terminalSYN(id)); !ok {
					return 0, refused
				}
				n := 1
				for range 2 {
					ok, refused := g.open(stream(), agentSYN(id))
					if !ok {
						g.starve(term)
						return n, refused
					}
					n++
				}
				g.starve(term)
				return n, ""
			})
			ownerGetsIn(h, id)
			waitUntil(t, "the guest's streams to give their slots back", func() bool { n, _ := owner.Held(); return n == 2 })
		})
	}
}

// A guest who may only watch does the same with view streams.
func TestWatchingGuestCannotKeepTheOwnerOut(t *testing.T) {
	parallel(t)
	h, id, owner := slotsHarness(t, protocol.RoleTerminalViewer, false)
	g := newSlotsPage(h.establish(browserOpts{res: id, permitMut: guestPermit(protocol.ActTerminalView)}), false)
	next := uint32(1)
	abandon(t, 20, func() (int, string) {
		next += 2
		if ok, refused := g.open(next-2, viewSYN(id)); !ok {
			return 0, refused
		}
		g.starve(next - 2)
		return 1, ""
	})
	ownerGetsIn(h, id)
	waitUntil(t, "the guest's streams to give their slots back", func() bool { n, _ := owner.Held(); return n == 2 })
}

// A resource side that lets a guest hold as many attachments as it asks for: the budgets alone
// stand between the guest and the owner. One guest is held to its own budget; with that one out
// of the way, as if the terminal's guests were one, the guests' budget together still leaves the
// owner a quarter of the terminal's slots.
func TestGuestsLeaveTheOwnerAReserve(t *testing.T) {
	parallel(t)
	for _, c := range []struct {
		name   string
		person *session.Budget
		held   int
	}{
		{"one guest", nil, session.GuestPersonMaxStreams},
		{"guests together", session.NewBudget(1<<20, 1<<40), session.GuestAppMaxStreams},
	} {
		t.Run(c.name, func(t *testing.T) {
			h := newHarness(t, harnessOpts{cp: sharingCP, hooks: hooks{guestBudget: func(kind string) *session.Budget {
				if kind == "person" {
					return c.person
				}
				return nil
			}}})
			h.share(protocol.RoleTerminalTypist, time.Hour)
			held, refused := 0, ""
			for n := 0; n < 3 && refused == ""; n++ {
				g := h.establish(browserOpts{res: trmA, permitMut: guestPermit(protocol.ActTerminalAttach)})
				for s := uint32(1); s < 2*session.MaxStreams; s += 2 {
					if _, reset := g.open(s, terminalSYN(trmA)); reset != nil {
						refused = reset.Code
						break
					}
					held++
				}
			}
			if refused != session.BusyCode || held != c.held {
				t.Fatalf("the guest held %d of the terminal's %d slots, then: %q", held, session.ResourceMaxStreams, refused)
			}
			b := h.establish(browserOpts{res: trmA})
			if _, reset := b.open(1, terminalSYN(trmA)); reset != nil {
				t.Fatalf("the owner, past the guest's streams: %+v", reset)
			}
		})
	}
}

// A terminal that takes none of its input, so that what its pages send waits in their streams'
// queues. The guests' frames stop at three quarters of the terminal's bytes, so the owner's input
// still goes in; planted, a guests' budget with no bound on bytes, the guest's fill the
// terminal's and the owner's next frame is refused.
func TestGuestsLeaveTheOwnerBytes(t *testing.T) {
	parallel(t)
	const chunk, frames, streams = swsp.MaxChunkSize, 30, 4
	for _, planted := range []bool{false, true} {
		t.Run(fmt.Sprintf("planted %v", planted), func(t *testing.T) {
			res := session.NewBudget(session.ResourceMaxStreams, 4<<20)
			guests := session.NewBudget(session.GuestAppMaxStreams, 3<<20)
			if planted {
				guests = session.NewBudget(session.GuestAppMaxStreams, 1<<40)
			}
			hold := make(chan struct{})
			t.Cleanup(func() { close(hold) })
			h := newHarness(t, harnessOpts{cp: sharingCP,
				res: func(r *fakeResources) { r.holdInput = hold },
				hooks: hooks{resourceBudget: func() *session.Budget { return res }, guestBudget: func(kind string) *session.Budget {
					if kind == "app" {
						return guests
					}
					return nil
				}}})
			h.share(protocol.RoleTerminalTypist, time.Hour)
			g := newSlotsPage(h.establish(browserOpts{res: trmA, permitMut: guestPermit(protocol.ActTerminalAttach)}), false)
			in := stdin(strings.Repeat("x", chunk-1))
			for s := uint32(1); s < 2*streams; s += 2 {
				if ok, refused := g.open(s, terminalSYN(trmA)); !ok {
					t.Fatalf("the guest's stream %d: %s", s, refused)
				}
				for range frames {
					g.b.send(s, swsp.FlagDAT, in)
				}
			}
			waitUntil(t, "the guest's input to wait", func() bool {
				_, bytes := res.Held()
				return g.refused(session.BusyCode) || bytes >= streams*(frames-1)*chunk
			})
			_, before := res.Held()
			o := newSlotsPage(h.establish(browserOpts{res: trmA}), false)
			if ok, refused := o.open(1, terminalSYN(trmA)); !ok {
				t.Fatalf("the owner's stream: %s", refused)
			}
			for range 16 {
				o.b.send(1, swsp.FlagDAT, in)
			}
			waitUntil(t, "the owner's input to wait, or be refused", func() bool {
				_, ended, _ := o.state(1)
				_, bytes := res.Held()
				return ended != "" || bytes >= before+15*chunk
			})
			if _, ended, _ := o.state(1); (ended != "") != planted {
				t.Fatalf("the owner's input, planted %v: %q", planted, ended)
			}
		})
	}
}

// A typing guest whose page opens and ends attachments as fast as it can, each SYN carrying
// FIN, so that every attachment is closed the moment it opens, eight at a time. Each closed
// attachment gives its place back before the holder has let its subscription go: were the
// holder slower to, the guest could fill its subscribers and keep the owner out. Meanwhile the
// owner opens the terminal again and again, and always gets in.
func TestFinishedAtOnceCannotKeepTheOwnerOut(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{real: true, cp: sharingCP})
	id := h.realTerminal()
	h.realShare(id, protocol.RoleTerminalTypist)
	g := newSlotsPage(h.establish(browserOpts{res: id, permitMut: guestPermit(protocol.ActTerminalAttach)}), false)
	stop := make(chan struct{})
	done := make(chan int, 1)
	go func() {
		n := 0
		defer func() { done <- n }()
		for next := uint32(1); ; {
			burst := make([]uint32, 8)
			for i := range burst {
				burst[i] = next
				g.b.send(next, swsp.FlagSYN|swsp.FlagFIN, []byte(terminalSYN(id)))
				next += 2
			}
			for _, s := range burst {
				for end := time.Now().Add(waitLong); ; time.Sleep(time.Millisecond) {
					select {
					case <-stop:
						return
					default:
					}
					if replied, ended, _ := g.state(s); replied || ended != "" {
						break
					}
					if time.Now().After(end) {
						n = -1
						return
					}
				}
				n++
			}
		}
	}()
	finish := func() int { close(stop); return <-done }
	o := newSlotsPage(h.establish(browserOpts{res: id}), true)
	for s := uint32(1); s < 2*40; s += 2 {
		if ok, refused := o.open(s, terminalSYN(id)); !ok {
			finish()
			t.Fatalf("the owner's attachment %d: %s", s/2, refused)
		}
		o.b.send(s, swsp.FlagFIN, nil)
		waitUntil(t, "the owner's attachment to end", func() bool { _, ended, _ := o.state(s); return ended != "" })
	}
	n := finish()
	if n < 0 {
		t.Fatal("a guest's SYN went unanswered")
	}
	t.Logf("the guest opened and ended %d attachments meanwhile", n)
}

// slotOf is a real terminal's harness whose terminal's slots are counted in held.
func slotOf(t *testing.T, agents bool) (h *harness, held *session.Budget) {
	held = session.NewBudget(session.ResourceMaxStreams, session.ResourceMaxQueuedBytes)
	h = newHarness(t, harnessOpts{real: true, agents: agents, cp: func(cp *fakeCP) { cp.helloAckProto = engineVersion },
		hooks: hooks{resourceBudget: func() *session.Budget { return held }}})
	if agents {
		h.agentView(true)
	}
	return h, held
}

func heldIs(t *testing.T, b *session.Budget, n int) {
	t.Helper()
	waitUntil(t, fmt.Sprintf("%d slots held", n), func() bool { m, _ := b.Held(); return m == n })
}

// A watcher of a snapshot over a window long takes its first window and then nothing, and never
// finishes its side: the stall ends the attachment, and the stream with it.
func TestStalledSnapshotGivesTheSlotBack(t *testing.T) {
	parallel(t)
	h, held := slotOf(t, false)
	h.real.m.SetSnapshotStall(time.Second)
	id := h.realTerminal()
	h.realShare(id, protocol.RoleTerminalViewer)
	o := newSlotsPage(h.establish(browserOpts{res: id}), true)
	if ok, refused := o.open(1, fmt.Sprintf(`{"type":"terminal","resource":%q,"mode":"control","cols":300,"rows":250}`, id)); !ok {
		t.Fatalf("the owner's stream: %s", refused)
	}
	o.b.send(1, swsp.FlagDAT, resize(300, 250))
	// Cells of two colours, one after the other: a snapshot of them is several windows long.
	// The shell says it is done in a file, not on the screen: a snapshot of a screen that size,
	// asked for again and again while it is drawn, is itself the load that slows the holder.
	done := filepath.Join(t.TempDir(), "painted")
	o.b.send(1, swsp.FlagDAT, stdin(`yes "$(printf '\033[38;2;1;2;3mx\033[38;2;200;100;50my')" | head -n 40000 | tr -d '\n'; touch `+done+"\n"))
	o.painted(1, done)
	o.b.send(1, swsp.FlagFIN, nil)
	heldIs(t, held, 0)
	g := newSlotsPage(h.establish(browserOpts{res: id, permitMut: guestPermit(protocol.ActTerminalView)}), false)
	if ok, refused := g.open(1, viewSYN(id)); !ok {
		t.Fatalf("the guest's stream: %s", refused)
	}
	waitUntil(t, "the snapshot to fill the window", func() bool {
		_, ended, got := g.state(1)
		if ended != "" && got+swsp.MaxChunkSize <= swsp.InitialStreamWindow {
			t.Fatalf("the guest's stream ended with %q after %d bytes, before the window was full", ended, got)
		}
		return got+swsp.MaxChunkSize > swsp.InitialStreamWindow
	})
	heldIs(t, held, 0)
	// The slot is given back first; the reset follows on the connection.
	waitUntil(t, "the guest's stream to end", func() bool { _, ended, _ := g.state(1); return ended != "" })
	if _, ended, _ := g.state(1); ended != session.EndedCode {
		t.Fatalf("the guest's stream ended with %q", ended)
	}
}

// A typing guest's page takes a window of the agent's words and then nothing, and detaches the
// terminal: the reading goes with the attachment, and the agent stream with it.
func TestAgentOutOfCreditGivesTheSlotBack(t *testing.T) {
	parallel(t)
	h, held := slotOf(t, true)
	id := h.realTerminal()
	say, _ := h.agentIn(id, "hello")
	heldIs(t, held, 1)
	h.realShare(id, protocol.RoleTerminalTypist)
	g := newSlotsPage(h.establish(browserOpts{res: id, permitMut: guestPermit(protocol.ActTerminalAttach)}), false)
	if ok, refused := g.open(1, terminalSYN(id)); !ok {
		t.Fatalf("the guest's terminal: %s", refused)
	}
	if ok, refused := g.open(3, agentSYN(id)); !ok {
		t.Fatalf("the guest's agent: %s", refused)
	}
	text := strings.Repeat("x", 100000)
	for i := range 14 {
		say(fmt.Sprintf(`{"t":"event","event":{"kind":"message","id":"l%d","at":%d,"role":"assistant","text":%q,"done":true}}`, i, i+2, text))
	}
	waitUntil(t, "the agent's words to fill the window", func() bool {
		_, _, got := g.state(3)
		return got+swsp.MaxChunkSize > swsp.InitialStreamWindow
	})
	g.b.send(1, swsp.FlagFIN, nil)
	heldIs(t, held, 1)
	waitUntil(t, "the guest's agent stream to end", func() bool { _, ended, _ := g.state(3); return ended != "" })
}

// A typing guest's page that takes everything and never finishes its side: the shell exits,
// the page is sent the exit, and the stream ends without the page's FIN.
func TestExitedWithNoPageFINGivesTheSlotBack(t *testing.T) {
	parallel(t)
	h, held := slotOf(t, false)
	id := h.realTerminal()
	h.realShare(id, protocol.RoleTerminalTypist)
	g := newSlotsPage(h.establish(browserOpts{res: id, permitMut: guestPermit(protocol.ActTerminalAttach)}), true)
	if ok, refused := g.open(1, terminalSYN(id)); !ok {
		t.Fatalf("the guest's terminal: %s", refused)
	}
	g.b.send(1, swsp.FlagDAT, stdin("exit\n"))
	waitUntil(t, "the exit", func() bool { _, ended, _ := g.state(1); return ended != "" })
	if _, ended, _ := g.state(1); ended != "fin" {
		t.Fatalf("the stream ended with %q", ended)
	}
	heldIs(t, held, 0)
}
