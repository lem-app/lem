// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/ptyholder"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const (
	pageA = "https://a.example/login"
	pageB = "https://b.example/login"
)

// opening is an owner's page: attached to a terminal to type, and taking what is to be opened.
type opening struct {
	e  *env
	l  *fakeLease
	ts *TermStream
	p  *OpenPage

	mu    sync.Mutex
	asked []string // the addresses, in order
	ids   []string
	// The ids taken back.
	withdrawn []string
	took      chan bool // what became of each return
}

// attachOnly is a page that does not take what is to be opened, as one from before it could.
func attachOnly(e *env, id string) *opening {
	e.t.Helper()
	o := &opening{e: e, l: e.lease(trm(id), protocol.ActTerminalAttach), took: make(chan bool, 1)}
	var err error
	if o.ts, err = e.m.openTerminal(context.Background(), o.l, trm(id), provider.AttachControl, 80, 24); err != nil {
		e.t.Fatal(err)
	}
	return o
}

// openingIn answers every ask with states.
func openingIn(e *env, id string, states ...string) *opening {
	e.t.Helper()
	o := attachOnly(e, id)
	var err error
	if o.p, err = e.m.openOpens(o.l, trm(id)); err != nil {
		e.t.Fatal(err)
	}
	go func() {
		for {
			line, err := o.p.Next()
			if err != nil {
				return
			}
			var a struct {
				ID, URL  string
				Returned *bool
			}
			if json.Unmarshal(line, &a) != nil {
				e.t.Errorf("not an ask: %q", line)
			}
			if a.Returned != nil {
				o.took <- *a.Returned
				continue
			}
			if a.URL == "" {
				o.mu.Lock()
				o.withdrawn = append(o.withdrawn, a.ID)
				o.mu.Unlock()
				o.says(a.ID, "refused") // as a page that knows nothing of it
				continue
			}
			o.mu.Lock()
			o.asked, o.ids = append(o.asked, a.URL), append(o.ids, a.ID)
			o.mu.Unlock()
			for _, s := range states {
				o.says(a.ID, s)
			}
		}
	}()
	return o
}

func (o *opening) says(id, state string) {
	if err := o.p.Answer([]byte(fmt.Sprintf(`{"id":%q,"state":%q}`, id, state))); err != nil {
		o.e.t.Errorf("%s: %v", state, err)
	}
}

func (o *opening) types() {
	o.e.t.Helper()
	if _, err := o.ts.Write([]byte("\r")); err != nil {
		o.e.t.Fatal(err)
	}
}

func (o *opening) got() (addresses, ids []string) {
	o.mu.Lock()
	defer o.mu.Unlock()
	return append([]string(nil), o.asked...), append([]string(nil), o.ids...)
}

func newOpensEnv(t *testing.T) (*env, *atomic.Int64) {
	t.Helper()
	var after atomic.Int64
	e := newEnv(t)
	from := time.Now()
	e.wall = func() time.Time { return from.Add(time.Duration(after.Load())) }
	e.restart()
	e.m.cfg.OpenSocket = "/unused"
	return e, &after
}

// ask is a program's helper.
func (e *env) ask(id, address string) bool {
	ctx, cancel := context.WithTimeout(context.Background(), wire.OpenWaitSecs*time.Second)
	defer cancel()
	return e.m.askOpen(ctx, id, address, nil)
}

// over waits until terminal id has no question open: what a page says after "shown" comes once the
// helper has its answer.
func (e *env) over(id string) {
	e.t.Helper()
	if !eventually(10*time.Second, func() bool {
		e.m.opens.mu.Lock()
		defer e.m.opens.mu.Unlock()
		return e.m.opens.asks[id] == nil
	}) {
		e.t.Fatal("the question is never over")
	}
}

// The person is at the page they typed in last, and no other is asked, whether or not that one
// can ask them.
func TestOpenAsksThePageTypedInLast(t *testing.T) {
	parallel(t)
	e, _ := newOpensEnv(t)
	id := e.createTerminal("one")
	if e.ask(id, pageA) {
		t.Fatal("asked with no page")
	}
	a, b := openingIn(e, id, "shown", "closed"), openingIn(e, id, "shown", "closed")
	if e.ask(id, pageA) {
		t.Fatal("asked with nobody having typed")
	}
	a.types()
	b.types()
	if !e.ask(id, pageA) {
		t.Fatal("not shown")
	}
	e.over(id)
	a.types()
	// What the terminal's program asked of the page is not the person's.
	if _, err := b.ts.Write([]byte("\x1b[24;80R")); err != nil {
		t.Fatal(err)
	}
	if !e.ask(id, pageB) {
		t.Fatal("not shown")
	}
	gotA, _ := a.got()
	gotB, _ := b.got()
	if fmt.Sprint(gotA, gotB) != fmt.Sprint([]string{pageB}, []string{pageA}) {
		t.Fatalf("the first page was asked about %v, the second about %v", gotA, gotB)
	}
	old := attachOnly(e, id)
	old.types()
	if e.ask(id, pageA) {
		t.Fatal("asked, and not in the page typed in last")
	}
	other := e.createTerminal("two")
	if e.ask(other, pageA) {
		t.Fatal("another terminal's program asked in this one's page")
	}
	_ = old.ts.Close()
	a.l.end()
	b.l.end()
	if !eventually(10*time.Second, func() bool {
		e.m.opens.mu.Lock()
		defer e.m.opens.mu.Unlock()
		return len(e.m.opens.pages)+len(e.m.opens.asks) == 0
	}) {
		t.Fatal("a page is kept once its connection has ended")
	}
	if gotA2, _ := a.got(); e.ask(id, pageA) || len(gotA2) != 1 {
		t.Fatal("asked in a page that is gone")
	}
}

// The helper is told what came of it in the two seconds it has; an ask no page answered, or one a
// page refused, holds up no other.
func TestOpenIsShownOnlyWhenThePageSaysSo(t *testing.T) {
	parallel(t)
	for name, c := range map[string]struct {
		says []string
		want bool
	}{
		"shown":              {[]string{"shown"}, true},
		"refused":            {[]string{"refused"}, false},
		"closed, not shown":  {[]string{"closed"}, false},
		"nothing":            {nil, false},
		"shown, then closed": {[]string{"shown", "shown", "closed", "closed"}, true},
	} {
		t.Run(name, func(t *testing.T) {
			e, _ := newOpensEnv(t)
			id := e.createTerminal("one")
			p := openingIn(e, id, c.says...)
			p.types()
			if got := e.ask(id, pageA); got != c.want {
				t.Fatalf("shown %v", got)
			}
			if name == "shown" {
				return
			}
			e.over(id)
			e.ask(id, pageB)
			asked, ids := p.got()
			if len(asked) != 2 {
				t.Fatalf("the next was held up: %v", asked)
			}
			// Too late, and of no harm.
			p.says(ids[0], "shown")
		})
	}
}

// One question at a time in a terminal: the first stays, the same again is there already, and
// another is refused, until the page says it is gone or its time is over.
func TestOpenOneAtATime(t *testing.T) {
	parallel(t)
	e, after := newOpensEnv(t)
	id, other := e.createTerminal("one"), e.createTerminal("two")
	p, q := openingIn(e, id, "shown"), openingIn(e, other, "shown")
	p.types()
	q.types()
	if !e.ask(id, pageA) || !e.ask(id, pageA) || e.ask(id, pageB) {
		t.Fatal("the first question did not stay")
	}
	if !e.ask(other, pageB) {
		t.Fatal("one terminal's question holds up another's")
	}
	// The person is at another page now, where the question is not.
	r := openingIn(e, id, "shown")
	r.types()
	if e.ask(id, pageA) {
		t.Fatal("said to be shown in a page that does not show it")
	}
	p.types()
	_, ids := p.got()
	// Nobody but the page that shows it, and by its name, takes it away.
	q.says(ids[0], "closed")
	r.says(ids[0], "closed")
	p.says("0", "closed")
	if e.ask(id, pageB) {
		t.Fatal("the question was taken away")
	}
	p.says(ids[0], "closed")
	if !e.ask(id, pageB) {
		t.Fatal("held up by a question that is gone")
	}
	after.Add(int64(openKept))
	if !e.ask(id, pageA) {
		t.Fatal("held up for good by a page that never said it was gone")
	}
	if got, _ := p.got(); fmt.Sprint(got) != fmt.Sprint([]string{pageA, pageB, pageA}) {
		t.Fatalf("asked about %v", got)
	}
}

// Planted: a program that asks a thousand times. The page is told of three, then of one every
// twenty seconds, and of ten in ten minutes from the whole machine; and the terminal still types.
func TestOpenFloodIsBounded(t *testing.T) {
	parallel(t)
	e, after := newOpensEnv(t)
	id := e.createTerminal("one")
	p := openingIn(e, id, "shown", "closed")
	p.types()
	flood := func(id string) {
		var wg sync.WaitGroup
		for g := range 10 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for i := range 100 {
					e.ask(id, fmt.Sprintf("https://a.example/%d/%d", g, i))
				}
			}()
		}
		wg.Wait()
	}
	count := func(p *opening) int { got, _ := p.got(); return len(got) }
	flood(id)
	if n := count(p); n != openBurst {
		t.Fatalf("%d of a thousand asks reached the page", n)
	}
	p.types()
	after.Add(int64(openEvery - time.Second))
	flood(id)
	if n := count(p); n != openBurst {
		t.Fatalf("one more %v later: %d", openEvery-time.Second, n)
	}
	after.Add(int64(time.Second))
	flood(id)
	if n := count(p); n != openBurst+1 {
		t.Fatalf("%v later: %d", openEvery, n)
	}
	total := count(p)
	for i := range 4 {
		q := openingIn(e, e.createTerminal(fmt.Sprint("more", i)), "shown", "closed")
		q.types()
		flood(q.p.ref.ID)
		total += count(q)
	}
	if total != openMost {
		t.Fatalf("%d asks on one machine", total)
	}
	after.Add(int64(openWindow))
	if !e.ask(id, pageA) {
		t.Fatal("nothing is asked ever after")
	}
	e.m.opens.mu.Lock()
	defer e.m.opens.mu.Unlock()
	if len(e.m.opens.recent) != 1 || len(e.m.opens.spent) != 1 {
		t.Fatalf("kept: %v, %v", e.m.opens.recent, e.m.opens.spent)
	}
}

// Planted: a guest of each kind asks for the stream, whatever the streams' router let through; and
// a guest who may type runs the helper. The guest is refused, and the owner is not asked while the
// guest is there, nor just after.
func TestOpenIsTheOwnersAlone(t *testing.T) {
	parallel(t)
	e, _ := newOpensEnv(t)
	id := e.createTerminal("one")
	watcher := protocol.Principal{Issuer: owner.Issuer, Subject: "u_watcher", Tenant: owner.Tenant}
	if e.grantShare(shrA, id, watcher.Subject, protocol.RoleTerminalViewer, time.Hour, "Wim").State != resource.OpSucceeded ||
		e.grantShare(shrB, id, guest.Subject, protocol.RoleTerminalTypist, time.Hour, "Grace").State != resource.OpSucceeded {
		t.Fatal("share.grant")
	}
	p := openingIn(e, id, "shown", "closed")
	p.types()
	view, err := e.m.openTerminal(context.Background(), e.guestLease(watcher, shrA, trm(id), protocol.ActTerminalView), trm(id), provider.AttachView, 80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer view.Close()
	if !e.ask(id, pageA) {
		t.Fatal("a guest who only watches keeps the owner from being asked")
	}
	e.over(id)
	typing := guestTypes(e, shrB, id)
	for name, l := range map[string]*fakeLease{
		"a guest who watches":  e.guestLease(watcher, shrA, trm(id), protocol.ActTerminalView),
		"a guest who may type": e.guestLease(guest, shrB, trm(id), protocol.ActTerminalAttach),
		"the owner by a share": e.guestLease(owner, shrB, trm(id), protocol.ActTerminalAttach),
		"another terminal's":   e.lease(trm(resource.NewID(resource.PrefixTerminal, time.Now())), protocol.ActTerminalAttach),
	} {
		if p, err := e.m.openOpens(l, trm(id)); p != nil || resource.CodeOf(err) != resource.ErrNotFound {
			t.Errorf("%s: %v", name, err)
		}
	}
	p.types()
	if e.ask(id, pageB) {
		t.Fatal("asked with a guest at the keys")
	}
	_ = typing.Close()
	if !eventually(10*time.Second, func() bool { return e.m.Attached(id) == 2 }) {
		t.Fatal("the guest never left")
	}
	if e.ask(id, pageB) {
		t.Fatal("asked just after a guest left the keys")
	}
	if !eventually(20*time.Second, func() bool { return !e.m.copiesPaused(id) }) || !e.ask(id, pageB) {
		t.Fatal("the guest's leaving is never over")
	}
	if got, _ := p.got(); len(got) != 2 {
		t.Fatalf("asked about %v", got)
	}
}

// Who may is asked anew for each ask, whether or not the stream has been told that it is over.
func TestOpenPermitIsAskedForEachTime(t *testing.T) {
	parallel(t)
	e, _ := newOpensEnv(t)
	id := e.createTerminal("one")
	p := openingIn(e, id, "shown", "closed")
	p.types()
	p.l.mu.Lock()
	p.l.live = false
	p.l.mu.Unlock()
	if got, _ := p.got(); e.ask(id, pageA) || len(got) != 0 {
		t.Fatal("asked by a permit that has ended")
	}
}

func TestOpenAnswerIsHeldToItsForm(t *testing.T) {
	parallel(t)
	e, _ := newOpensEnv(t)
	id := e.createTerminal("one")
	p := openingIn(e, id)
	for _, line := range []string{``, `x`, `{}`, `{"id":"a"}`, `{"state":"shown"}`, `{"id":1,"state":"shown"}`, `{"id":"a","state":"opened"}`,
		`{"id":"a","state":"shown","url":"https://a.example/"}`, `{"id":"a","state":null}`, `{"return":"http://localhost:1/"}`,
		`{"id":"a","return":7}`, `{"id":"a","state":"closed","return":"http://localhost:1/"}`} {
		if err := p.p.Answer([]byte(line)); err != ErrOpenAnswer {
			t.Errorf("%s: %v", line, err)
		}
	}
	again, err := e.m.openOpens(p.l, trm(id))
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-p.p.Done():
	case <-time.After(10 * time.Second):
		t.Fatal("a connection has two")
	}
	again.Close()
	e.m.cfg.OpenSocket = ""
	if _, err := e.m.openOpens(p.l, trm(id)); resource.CodeOf(err) != resource.ErrNotFound || e.m.HasOpens() {
		t.Fatalf("an engine that takes no asks: %v", err)
	}
}

// Two programs ask for one address, and the page answers after the first has given up: the second is
// told. Once nobody waits, the question is taken back, by its name and once.
func TestOpenIsForWhoeverStillWaits(t *testing.T) {
	parallel(t)
	e, _ := newOpensEnv(t)
	id := e.createTerminal("one")
	p := openingIn(e, id)
	p.types()
	ask := func(d time.Duration) chan bool {
		was := e.waiting(id)
		got := make(chan bool, 1)
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), d)
			defer cancel()
			got <- e.m.askOpen(ctx, id, pageA, nil)
		}()
		if !eventually(10*time.Second, func() bool { return e.waiting(id) == was+1 }) {
			t.Fatal("never asked")
		}
		return got
	}
	second := ask(time.Minute)
	if <-ask(200 * time.Millisecond) {
		t.Fatal("shown by nobody")
	}
	_, ids := p.got()
	p.says(ids[0], "shown")
	if !<-second {
		t.Fatal("shown, and the second was told that it was not")
	}
	p.says(ids[0], "closed")
	if <-ask(200 * time.Millisecond) {
		t.Fatal("shown by nobody")
	}
	taken := func() []string {
		p.mu.Lock()
		defer p.mu.Unlock()
		return append([]string(nil), p.withdrawn...)
	}
	if !eventually(10*time.Second, func() bool { return len(taken()) > 0 }) {
		t.Fatal("a question nobody waits for stays in the page")
	}
	if _, ids = p.got(); len(ids) != 2 || fmt.Sprint(taken()) != fmt.Sprint(ids[1:]) {
		t.Fatalf("asked %v, took back %v", ids, taken())
	}
	// And the next is asked as ever.
	third := ask(time.Minute)
	_, ids = p.got()
	if !eventually(10*time.Second, func() bool { _, ids = p.got(); return len(ids) == 3 }) {
		t.Fatal("the next was held up")
	}
	p.says(ids[2], "shown")
	if !<-third {
		t.Fatal("the next was not shown")
	}
}

func (e *env) waiting(id string) int {
	e.m.opens.mu.Lock()
	defer e.m.opens.mu.Unlock()
	if a := e.m.opens.asks[id]; a != nil {
		return a.waiting
	}
	return 0
}

// Planted: a page that takes nothing, as a phone asleep. What was not sent when the program gave up
// is never sent.
func TestOpenNotSentIsNotSentLate(t *testing.T) {
	parallel(t)
	e, _ := newOpensEnv(t)
	id := e.createTerminal("one")
	o := attachOnly(e, id)
	p, err := e.m.openOpens(o.l, trm(id))
	if err != nil {
		t.Fatal(err)
	}
	o.types()
	for range 2 {
		if e.ask(id, pageA) {
			t.Fatal("shown by nobody")
		}
		if len(p.out) != 0 {
			t.Fatalf("still to be sent: %s", <-p.out)
		}
	}
}

// The page that is asked goes: the program has its answer at once and not when its time is up.
func TestOpenEndsWithItsPage(t *testing.T) {
	parallel(t)
	e, _ := newOpensEnv(t)
	id := e.createTerminal("one")
	p := openingIn(e, id)
	p.types()
	got := make(chan bool, 1)
	go func() { got <- e.m.askOpen(context.Background(), id, pageA, nil) }()
	if !eventually(10*time.Second, func() bool { asked, _ := p.got(); return len(asked) == 1 }) {
		t.Fatal("never asked")
	}
	p.p.Close()
	select {
	case shown := <-got:
		if shown {
			t.Fatal("shown by a page that is gone")
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the program waits for a page that is gone")
	}
}

const (
	pageIn   = "https://id.example/authorize?redirect_uri=http://localhost:1234/cb"
	returned = "http://localhost:1234/cb?code=a"
)

// program is one that waits for its sign-in to return.
type program struct {
	given  atomic.Int32
	left   atomic.Int64 // how long it was given
	refuse bool
}

func (p *program) Takes(address string) bool { return address == returned }

func (p *program) Give(ctx context.Context, _ string) bool {
	p.given.Add(1)
	end, _ := ctx.Deadline()
	p.left.Store(int64(time.Until(end)))
	return !p.refuse
}

func (e *env) signIn(id string, back *program) bool {
	ctx, cancel := context.WithTimeout(context.Background(), wire.OpenWaitSecs*time.Second)
	defer cancel()
	return e.m.askOpen(ctx, id, pageIn, back)
}

// gives has the page say that the sign-in of ask id ended on address, and is what it hears.
func (o *opening) gives(id, address string) bool {
	o.e.t.Helper()
	if err := o.p.Answer([]byte(fmt.Sprintf(`{"id":%q,"return":%q}`, id, address))); err != nil {
		o.e.t.Fatal(err)
	}
	select {
	case took := <-o.took:
		return took
	case <-time.After(10 * time.Second):
		o.e.t.Fatal("the page never hears")
		return false
	}
}

// lastID is the page's newest ask.
func (o *opening) lastID() string {
	o.e.t.Helper()
	_, ids := o.got()
	if len(ids) == 0 {
		o.e.t.Fatal("never asked")
	}
	return ids[len(ids)-1]
}

func TestOpenReturnIsGivenOnce(t *testing.T) {
	parallel(t)
	e, after := newOpensEnv(t)
	id := e.createTerminal("one")
	p := openingIn(e, id, "shown")
	p.types()
	var prog program
	if !e.signIn(id, &prog) {
		t.Fatal("not asked")
	}
	ask := p.lastID()
	for name, took := range map[string]bool{
		"another address": p.gives(ask, "http://localhost:1234/admin"),
		"another ask":     p.gives("0", returned),
	} {
		if took || prog.given.Load() != 0 {
			t.Errorf("%s: %v, given %d times", name, took, prog.given.Load())
		}
	}
	after.Add(int64(openKept - time.Minute))
	if !p.gives(ask, returned) || prog.given.Load() != 1 {
		t.Fatalf("given %d times", prog.given.Load())
	}
	if left := time.Duration(prog.left.Load()); left > time.Minute || left < 30*time.Second {
		t.Errorf("it has %v for its answer, and the ask a minute", left)
	}
	if p.gives(ask, returned) || prog.given.Load() != 1 {
		t.Fatalf("given %d times", prog.given.Load())
	}
	// The question is the page's to end.
	if e.ask(id, pageA) {
		t.Fatal("another is asked over it")
	}
	p.says(ask, "closed")
	if !e.ask(id, pageA) {
		t.Fatal("it holds up the next once it is over")
	}
	if p.gives(p.lastID(), returned) {
		t.Fatal("a page that is no sign-in was returned from")
	}
}

func TestOpenReturnRefusedByTheProgram(t *testing.T) {
	parallel(t)
	e, _ := newOpensEnv(t)
	id := e.createTerminal("one")
	p := openingIn(e, id, "shown")
	p.types()
	prog := program{refuse: true}
	if !e.signIn(id, &prog) || p.gives(p.lastID(), returned) || prog.given.Load() != 1 {
		t.Fatalf("given %d times", prog.given.Load())
	}
}

// Planted: an address for a sign-in that is over in each way it can be, and for one whose question
// nobody was shown.
func TestOpenReturnIsTakenOnlyWhileAsked(t *testing.T) {
	parallel(t)
	for name, c := range map[string]struct {
		states []string
		then   func(p *opening, ask string, after *atomic.Int64)
	}{
		"ten minutes on": {[]string{"shown"}, func(_ *opening, _ string, after *atomic.Int64) { after.Add(int64(openKept)) }},
		"closed":         {[]string{"shown"}, func(p *opening, ask string, _ *atomic.Int64) { p.says(ask, "closed") }},
		"the permit has ended": {[]string{"shown"}, func(p *opening, _ string, _ *atomic.Int64) {
			p.l.mu.Lock()
			p.l.live = false
			p.l.mu.Unlock()
		}},
		"refused": {[]string{"refused"}, func(*opening, string, *atomic.Int64) {}},
	} {
		e, after := newOpensEnv(t)
		id := e.createTerminal("one")
		p := openingIn(e, id, c.states...)
		p.types()
		var prog program
		e.signIn(id, &prog)
		c.then(p, p.lastID(), after)
		if p.gives(p.lastID(), returned) || prog.given.Load() != 0 {
			t.Errorf("%s: given %d times", name, prog.given.Load())
		}
	}
	e, _ := newOpensEnv(t)
	id := e.createTerminal("one")
	p := openingIn(e, id)
	p.types()
	var prog program
	asked := make(chan bool, 1)
	go func() { asked <- e.signIn(id, &prog) }()
	if !eventually(10*time.Second, func() bool { all, _ := p.got(); return len(all) == 1 }) {
		t.Fatal("never asked")
	}
	if p.gives(p.lastID(), returned) || prog.given.Load() != 0 {
		t.Error("given before the question was up")
	}
	if <-asked {
		t.Error("shown by nobody")
	}
}

// The person signs in elsewhere, and the page's connection does not outlive that: the page has a new
// stream, and what it says there of the sign-in counts. Planted: another page of the owner's, while
// the first has its stream.
func TestOpenSignInOutlivesItsStream(t *testing.T) {
	parallel(t)
	e, _ := newOpensEnv(t)
	id := e.createTerminal("one")
	p, other := openingIn(e, id, "shown"), openingIn(e, id, "shown")
	p.types()
	var prog program
	if !e.signIn(id, &prog) {
		t.Fatal("not asked")
	}
	ask := p.lastID()
	other.says(ask, "closed")
	if other.gives(ask, returned) || prog.given.Load() != 0 {
		t.Fatal("given by a page that was not asked")
	}
	p.p.Close()
	left := func() bool {
		e.m.opens.mu.Lock()
		defer e.m.opens.mu.Unlock()
		return len(e.m.opens.pages[id]) == 1
	}
	if !eventually(10*time.Second, left) {
		t.Fatal("the page never leaves")
	}
	if !other.gives(ask, returned) || prog.given.Load() != 1 {
		t.Fatalf("given %d times", prog.given.Load())
	}
	// It is that page's now, and holds up another ask as long as that one is there.
	other.types()
	if e.ask(id, pageA) {
		t.Fatal("another is asked over it")
	}
	other.says(ask, "closed")
	if !e.ask(id, pageA) {
		t.Fatal("it holds up the next once it is over")
	}
}

// A page that is gone for good leaves a sign-in nobody will end: the next ask takes its place.
func TestOpenSignInLeftBehindMakesRoom(t *testing.T) {
	parallel(t)
	e, _ := newOpensEnv(t)
	id := e.createTerminal("one")
	p := openingIn(e, id, "shown")
	p.types()
	var prog program
	if !e.signIn(id, &prog) {
		t.Fatal("not asked")
	}
	was := p.lastID()
	p.p.Close()
	next := openingIn(e, id, "shown")
	next.types()
	if !e.ask(id, pageA) {
		t.Fatal("held up by a page that is gone")
	}
	if next.gives(was, returned) || prog.given.Load() != 0 {
		t.Fatal("given for an ask that made room")
	}
}

// Planted: a sign-in shown and then left by a page that is gone for good. It is let go at its ten
// minutes, and one that took a closed one's place has ten of its own.
func TestOpenIsForgottenAtItsTime(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := &fakeLease{}
		p := &OpenPage{out: make(chan []byte, 1), done: make(chan struct{})}
		o := opens{pages: map[string]map[lease]*OpenPage{"one": {l: p}}, asks: map[string]*openAsk{}, spent: map[string]openBudget{}}
		ask := func() {
			if a, _ := o.ask("one", pageIn, &program{}, l, time.Now()); a == nil {
				t.Fatal("not asked")
			}
			<-p.out
		}
		later := func(d time.Duration) {
			time.Sleep(d) // wait-ok: the bubble's own clock, which takes no time
			synctest.Wait()
		}
		is := func(want int, when string) {
			t.Helper()
			o.mu.Lock()
			defer o.mu.Unlock()
			if len(o.asks) != want {
				t.Fatalf("%s: %d asks", when, len(o.asks))
			}
		}
		ask()
		later(time.Minute)
		delete(o.asks, "one")
		ask()
		close(p.done)
		later(openKept - time.Minute)
		is(1, "ten minutes after the first")
		later(time.Minute - time.Second)
		is(1, "a second before its end")
		later(time.Second)
		is(0, "at its end")
	})
}

// Planted: a program outside every terminal that asks. Until a page takes asks, the holder hears of
// none of its processes.
func TestOpenWithoutAPageAsksNoHolder(t *testing.T) {
	parallel(t)
	e, _ := newOpensEnv(t)
	id := e.createTerminal("one")
	var asked atomic.Int32
	was := e.m.terminals
	defer func() { e.m.terminals = was }()
	e.m.terminals = countWhose{was, &asked}
	if term, err := e.m.openTerminalOf(context.Background(), os.Getpid()); term != "" || err == nil || asked.Load() != 0 {
		t.Fatalf("%q, %v, the holder asked %d times", term, err, asked.Load())
	}
	e.m.terminals = was
	openingIn(e, id)
	e.m.terminals = countWhose{was, &asked}
	if term, err := e.m.openTerminalOf(context.Background(), os.Getpid()); term != "" || err != nil || asked.Load() != 1 {
		t.Fatalf("with a page: %q, %v, the holder asked %d times", term, err, asked.Load())
	}
}

type countWhose struct {
	provider.TerminalProvider
	n *atomic.Int32
}

func (c countWhose) Whose(context.Context, int) (string, error) {
	c.n.Add(1)
	return "", &ptyholder.Error{Code: ptyholder.CodeNotFound}
}
