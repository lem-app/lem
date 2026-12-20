// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"encoding/json"
	"fmt"
	"sync"
	"testing"
	"time"

	swsp "github.com/lem-app/lem/internal/engine/protocol"
	"github.com/lem-app/lem/internal/engine/session"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// slotsPage takes every frame of its connection as a page would, and grants credit only when
// told to: a hostile page takes a stream's first window and never grants more.
type slotsPage struct {
	b     *browser
	grant bool

	mu    sync.Mutex
	got   map[uint32]uint64
	reply map[uint32]string
	ended map[uint32]string
}

func newSlotsPage(b *browser, grant bool) *slotsPage {
	p := &slotsPage{b: b, grant: grant, got: map[uint32]uint64{}, reply: map[uint32]string{}, ended: map[uint32]string{}}
	stop := make(chan struct{})
	b.h.t.Cleanup(func() { close(stop) })
	go func() {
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
		p.reply[f.StreamID] = string(f.Payload)
		return
	case f.IsFIN():
		p.ended[f.StreamID] = "fin"
	}
	p.got[f.StreamID] += f.FlowBytes()
	if p.grant && len(f.Payload) > 0 {
		u, _ := json.Marshal(swsp.WindowUpdate{Type: swsp.ControlWindowUpdate, StreamID: f.StreamID,
			MaxBytes: p.got[f.StreamID] + swsp.InitialStreamWindow})
		go p.b.send(0, swsp.FlagSYN, u)
	}
}

func (p *slotsPage) state(id uint32) (reply, ended string, got uint64) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.reply[id], p.ended[id], p.got[id]
}

// open sends a SYN and says whether it was admitted.
func (p *slotsPage) open(id uint32, syn string) (bool, string) {
	p.b.send(id, swsp.FlagSYN, []byte(syn))
	var reply, ended string
	waitUntil(p.b.h.t, fmt.Sprintf("an answer to SYN %d", id), func() bool {
		reply, ended, _ = p.state(id)
		return reply != "" || ended != ""
	})
	return reply != "", ended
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

// slotsHarness is a real terminal with a program writing to it without end, shared with the
// guest as role, its terminal's stream slots and its guests' cut down so that the attack is
// quick: owner is the terminal's own budget.
func slotsHarness(t *testing.T, role protocol.Role, budgets bool) (h *harness, id string, owner *session.Budget) {
	owner = session.NewBudget(16, session.ResourceMaxQueuedBytes)
	h = newHarness(t, harnessOpts{real: true, agents: true, cp: func(cp *fakeCP) { cp.helloAckProto = wire.VersionAgentView },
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
	start.b.send(1, swsp.FlagDAT, stdin("while :; do head -c 262144 /dev/zero | tr '\\0' x; sleep 0.05; done\n"))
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

// Planted: a resource side that lets a guest hold as many attachments as it asks for, and a
// guest with no budget of its own, as if the terminal's guests were one. Their budget together
// still leaves the owner a quarter of the terminal's slots.
func TestGuestsLeaveTheOwnerAReserve(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{cp: sharingCP, hooks: hooks{guestBudget: func(kind string) *session.Budget {
		if kind == "person" {
			return session.NewBudget(1<<20, 1<<40)
		}
		return nil
	}}})
	h.share(protocol.RoleTerminalTypist, time.Hour)
	held, refused := 0, ""
	for c := 0; c < 3 && refused == ""; c++ {
		g := h.establish(browserOpts{res: trmA, permitMut: guestPermit(protocol.ActTerminalAttach)})
		for s := uint32(1); s < 2*session.MaxStreams; s += 2 {
			if _, reset := g.open(s, terminalSYN(trmA)); reset != nil {
				refused = reset.Code
				break
			}
			held++
		}
	}
	if refused != session.BusyCode || held != session.GuestAppMaxStreams {
		t.Fatalf("the guest held %d of the terminal's %d slots, then: %q", held, session.ResourceMaxStreams, refused)
	}
	b := h.establish(browserOpts{res: trmA})
	if _, reset := b.open(1, terminalSYN(trmA)); reset != nil {
		t.Fatalf("the owner, past the guest's streams: %+v", reset)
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
	done := make(chan int)
	go func() {
		n := 0
		for next := uint32(1); ; {
			select {
			case <-stop:
				done <- n
				return
			default:
			}
			burst := make([]uint32, 8)
			for i := range burst {
				burst[i] = next
				g.b.send(next, swsp.FlagSYN|swsp.FlagFIN, []byte(terminalSYN(id)))
				next += 2
			}
			for _, s := range burst {
				for end := time.Now().Add(waitLong); ; time.Sleep(time.Millisecond) {
					if reply, ended, _ := g.state(s); reply != "" || ended != "" {
						break
					}
					if time.Now().After(end) {
						t.Errorf("no answer to the guest's SYN %d", s)
						done <- n
						return
					}
				}
				n++
			}
		}
	}()
	o := newSlotsPage(h.establish(browserOpts{res: id}), true)
	for s := uint32(1); s < 2*40; s += 2 {
		if ok, refused := o.open(s, terminalSYN(id)); !ok {
			close(stop)
			t.Fatalf("the owner's attachment %d: %s", s/2, refused)
		}
		o.b.send(s, swsp.FlagFIN, nil)
		waitUntil(t, "the owner's attachment to end", func() bool { _, ended, _ := o.state(s); return ended != "" })
	}
	close(stop)
	t.Logf("the guest opened and ended %d attachments meanwhile", <-done)
}
