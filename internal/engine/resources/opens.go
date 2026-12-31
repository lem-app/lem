// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log"
	"slices"
	"sync"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/agent"
	"github.com/lem-app/lem/internal/engine/resources/opener"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
)

// A program in a terminal that wants a web page opened has the owner asked, in the page of theirs
// that was typed in last. The address is the program's to choose and may hold a secret: it is in
// the stream to that page and nowhere else.

const (
	// A terminal's asks: so many at once, then one each openEvery.
	openBurst = 3
	openEvery = 20 * time.Second
	// The machine's, in any openWindow.
	openMost   = 10
	openWindow = 10 * time.Minute
	// A question its page has not said is gone holds up the terminal's next no longer than this.
	openKept = 10 * time.Minute
)

type opens struct {
	mu sync.Mutex
	// By terminal, then by connection.
	pages map[string]map[lease]*OpenPage
	asks  map[string]*openAsk
	spent map[string]openBudget
	// When the machine's last asks were made.
	recent []time.Time
}

type openBudget struct {
	left float64
	at   time.Time
}

type openAsk struct {
	id, address string
	page        *OpenPage
	at          time.Time
	// A sign-in that ends on the machine. back is where, until its page has said what with.
	signIn bool
	back   opener.Back
	// Closed once the page has answered, after shown is set.
	answered chan struct{}
	shown    bool
	// The helpers that wait for it.
	waiting int
}

var errNoOpenPage = errors.New("resources: no page takes asks")

// ErrOpenAnswer refuses a line of the page's that is no answer.
var ErrOpenAnswer = errors.New("resources: not an answer to an ask")

func (m *Manager) serveOpens(ctx context.Context) {
	err := opener.Serve(ctx, opener.Config{Socket: m.cfg.OpenSocket, Terminal: m.openTerminalOf, Ask: m.askOpen, Logf: log.Printf})
	if err != nil {
		log.Printf("open: no program can ask for a page: %v", err)
	}
}

// openTerminalOf is asked about each process up from a helper. Without a page that takes asks the
// holder is not troubled with it.
func (m *Manager) openTerminalOf(ctx context.Context, pid int) (string, error) {
	if !m.opens.any() {
		return "", errNoOpenPage
	}
	id, err := m.terminalOf(ctx, pid)
	if errors.Is(err, agent.ErrNoTerminal) {
		return "", nil
	}
	return id, err
}

// HasOpens says whether the owner's pages may take what programs want opened.
func (m *Manager) HasOpens() bool { return m.cfg.OpenSocket != "" }

// OpenPage is one page's reading of what the programs in a terminal want opened.
type OpenPage struct {
	m     *Manager
	l     lease
	ref   protocol.Ref
	out   chan []byte
	back  chan []byte // what became of a sign-in's return
	done  chan struct{}
	close func()
}

// OpenOpens opens that reading for the owner's typing permit of terminal ref. Anyone else, a guest
// who may type included, is refused as if the terminal did not exist. A connection has one: a
// second takes the place of the first.
func (m *Manager) OpenOpens(l *protocol.ConnectionLease, ref protocol.Ref) (*OpenPage, error) {
	return m.openOpens(l, ref)
}

func (m *Manager) openOpens(l lease, ref protocol.Ref) (*OpenPage, error) {
	if !m.HasOpens() {
		return nil, resource.NotFound()
	}
	if err := m.admitOwner(l, ref); err != nil {
		return nil, err
	}
	p := &OpenPage{m: m, l: l, ref: ref, out: make(chan []byte, 1), back: make(chan []byte, 1), done: make(chan struct{})}
	p.close = sync.OnceFunc(func() { close(p.done) })
	unregister, ok := m.register(ref.ID, p.close)
	if !ok {
		return nil, resource.NotFound()
	}
	if was := m.joinOpens(p); was != nil {
		was.close()
	}
	go func() {
		select {
		case <-l.Done():
		case <-p.done:
		}
		p.close()
		m.leaveOpens(p)
		unregister()
	}()
	return p, nil
}

func (m *Manager) joinOpens(p *OpenPage) (was *OpenPage) {
	m.opens.mu.Lock()
	defer m.opens.mu.Unlock()
	pages := m.opens.pages[p.ref.ID]
	if pages == nil {
		pages = map[lease]*OpenPage{}
		m.opens.pages[p.ref.ID] = pages
	}
	was = pages[p.l]
	pages[p.l] = p
	return was
}

func (m *Manager) leaveOpens(p *OpenPage) {
	m.opens.mu.Lock()
	defer m.opens.mu.Unlock()
	id := p.ref.ID
	if m.opens.pages[id][p.l] == p {
		delete(m.opens.pages[id], p.l)
	}
	if len(m.opens.pages[id]) == 0 {
		delete(m.opens.pages, id)
	}
	// The person is at a sign-in elsewhere, on a phone with this page asleep: it waits for them.
	if a := m.opens.asks[id]; a != nil && a.page == p && !(a.signIn && a.shown) {
		delete(m.opens.asks, id)
	}
}

func (o *opens) any() bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	return len(o.pages) > 0
}

// Next is the next ask, one withdrawn, or what became of a return, on a line of its own.
func (p *OpenPage) Next() ([]byte, error) {
	select {
	case line := <-p.out:
		return line, nil
	case line := <-p.back:
		return line, nil
	case <-p.done:
		return nil, agent.ErrClosed
	}
}

func (p *OpenPage) Done() <-chan struct{} { return p.done }

// Close ends the reading; it may be called more than once.
func (p *OpenPage) Close() { p.close() }

// Answer takes one line of the page's. One about an ask that is no longer waited for is none.
func (p *OpenPage) Answer(line []byte) error {
	var id, state, address string
	fields, err := protocol.ParseStrictObject(line)
	if err != nil || len(fields) != 2 || json.Unmarshal(fields["id"], &id) != nil {
		return ErrOpenAnswer
	}
	if json.Unmarshal(fields["return"], &address) == nil {
		p.giveBack(id, address)
		return nil
	}
	if json.Unmarshal(fields["state"], &state) != nil {
		return ErrOpenAnswer
	}
	o := &p.m.opens
	o.mu.Lock()
	defer o.mu.Unlock()
	a := o.of(p, id)
	mine := a != nil
	switch state {
	case "shown":
		if mine && !a.shown {
			a.shown = true
			close(a.answered)
		}
	case "refused", "closed":
		if mine {
			delete(o.asks, p.ref.ID)
			if !a.shown {
				close(a.answered)
			}
		}
	default:
		return ErrOpenAnswer
	}
	return nil
}

// giveBack gives the program that asked for sign-in id the address it ended on, and the page word
// of that. Once: then, or ten minutes after the ask, the program waits for no other.
func (p *OpenPage) giveBack(id, address string) {
	now := p.m.cfg.Now()
	_, err := p.m.ownerOnly(p.l, p.ref)
	var back opener.Back
	var left time.Duration
	o := &p.m.opens
	o.mu.Lock()
	if a := o.of(p, id); err == nil && a != nil && a.shown && a.back != nil && a.back.Takes(address) {
		if left = openKept - now.Sub(a.at); left > 0 {
			back, a.back = a.back, nil
		}
	}
	o.mu.Unlock()
	go func() {
		took := false
		if back != nil {
			// The program may be at work on it when this page goes, and is not to be cut short.
			ctx, cancel := context.WithTimeout(context.Background(), left)
			defer cancel()
			took = back.Give(ctx, address)
			log.Printf("open: a program in terminal %s took a sign-in's return: %v", p.ref.ID, took)
		}
		line, _ := json.Marshal(struct {
			ID       string `json:"id"`
			Returned bool   `json:"returned"`
		}{id, took}) // a string and a bool encode
		select {
		case p.back <- append(line, '\n'):
		default: // more than one at once is no page of ours
		}
	}()
}

// of is ask id where p may speak of it: p's own, or a sign-in whose page has lost its stream since,
// which is p's from then on.
func (o *opens) of(p *OpenPage, id string) *openAsk {
	a := o.asks[p.ref.ID]
	switch {
	case a == nil || a.id != id:
		return nil
	case a.page != p && !a.left():
		return nil
	}
	a.page = p
	return a
}

// left says whether a is a sign-in whose page has lost its stream.
func (a *openAsk) left() bool {
	select {
	case <-a.page.done:
		return a.signIn
	default:
		return false
	}
}

// typedLast is the connection whose attachment to terminal id was typed in last; nil when none was.
func (m *Manager) typedLast(id string) (last lease) {
	m.tsMu.Lock()
	defer m.tsMu.Unlock()
	var at time.Time
	for s := range m.tstreams[id] {
		s.mu.Lock()
		if s.userInputAt.After(at) {
			last, at = s.by, s.userInputAt
		}
		s.mu.Unlock()
	}
	return last
}

// askOpen has the page typed in last ask its person whether to open address, and says whether it
// does. No other page is asked in its place: the person is at that one. Not while a guest types
// either, as for copies: what runs may be theirs.
func (m *Manager) askOpen(ctx context.Context, id, address string, back opener.Back) bool {
	if m.copiesPaused(id) {
		return false
	}
	l := m.typedLast(id)
	if l == nil {
		return false
	}
	if _, err := m.ownerOnly(l, protocol.Ref{Kind: protocol.KindTerminal, ID: id}); err != nil {
		return false
	}
	a, p := m.opens.ask(id, address, back, l, m.cfg.Now())
	if a == nil {
		return false
	}
	select {
	case <-a.answered:
	case <-p.done:
	case <-ctx.Done():
	}
	return m.opens.settled(id, a)
}

// ask is the ask of terminal id for address in l's page: the one there is when it is the same,
// else a new one, or nil when there may be none; and that page. A sign-in whose page has lost its
// stream makes room.
func (o *opens) ask(id, address string, back opener.Back, l lease, now time.Time) (*openAsk, *OpenPage) {
	o.mu.Lock()
	defer o.mu.Unlock()
	p := o.pages[id][l]
	if p == nil {
		return nil, nil
	}
	if a := o.asks[id]; a != nil && now.Sub(a.at) < openKept && !a.left() {
		if a.page == p && a.address == address {
			a.waiting++
			return a, p
		}
		return nil, nil
	}
	if !o.spend(id, now) {
		return nil, nil
	}
	asked := openID()
	a := &openAsk{id: asked, address: address, page: p, at: now, signIn: back != nil, back: back,
		answered: make(chan struct{}), waiting: 1}
	select {
	case p.out <- openLine(asked, address):
	default:
		return nil, nil
	}
	o.asks[id] = a
	time.AfterFunc(openKept, func() { o.forget(id, asked) })
	log.Printf("open: a program in terminal %s asks for a page", id)
	return a, p
}

// forget lets ask asked of terminal id go, where it still is: its address may hold a secret, and its
// page may be gone for good.
func (o *opens) forget(id, asked string) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if a := o.asks[id]; a != nil && a.id == asked {
		delete(o.asks, id)
	}
}

// spend takes one ask off what terminal id and the machine have left.
func (o *opens) spend(id string, now time.Time) bool {
	o.recent = slices.DeleteFunc(o.recent, func(t time.Time) bool { return now.Sub(t) >= openWindow })
	for t, b := range o.spent {
		if b.left += float64(now.Sub(b.at)) / float64(openEvery); b.left >= openBurst {
			delete(o.spent, t)
			continue
		}
		b.at = now
		o.spent[t] = b
	}
	b, ok := o.spent[id]
	if !ok {
		b = openBudget{openBurst, now}
	}
	if b.left < 1 || len(o.recent) >= openMost {
		return false
	}
	b.left--
	o.spent[id] = b
	o.recent = append(o.recent, now)
	return true
}

// settled says whether a is shown, to a helper that waits for it no more. One that no helper waits
// for and its page has not answered is over: it holds up no other, and is taken back from the page,
// which may be a phone asleep. An address of "" takes it back; a page that knows nothing of that
// refuses it, as no address.
func (o *opens) settled(id string, a *openAsk) bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	a.waiting--
	if !a.shown && a.waiting == 0 && o.asks[id] == a {
		delete(o.asks, id)
		select {
		case <-a.page.out: // not sent yet
		default:
			a.page.out <- openLine(a.id, "")
		}
	}
	return a.shown
}

func openLine(id, address string) []byte {
	var b bytes.Buffer
	e := json.NewEncoder(&b)
	e.SetEscapeHTML(false)
	_ = e.Encode(struct {
		ID  string `json:"id"`
		URL string `json:"url"`
	}{id, address}) // two strings encode
	return b.Bytes()
}

func openID() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b) // never fails
	return hex.EncodeToString(b)
}
