// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"crypto/ecdh"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/gate"
	"github.com/lem-app/lem/internal/engine/push"
	"github.com/lem-app/lem/internal/protocol/lock"
	"github.com/lem-app/lem/internal/protocol/lock/locktest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// newsTold returns once the news there is so far has been told.
func (r *lockRig) newsTold() {
	r.mu.Lock()
	a := r.engine
	r.mu.Unlock()
	a.lockNews()
}

// The machine's journal names each change to the lock once, and one it refused not at all.
func TestLockNewsIsLogged(t *testing.T) {
	parallel(t)
	var logs syncBuffer
	r := newLockRig(t, harnessOpts{logTo: &logs})
	r.turnOn()
	third := locktest.NewPasskey()
	r.change(r.passkey, locktest.Add(third))
	again := locktest.Take(r.lock.Head(), r.lock.Changes...)
	r.ask(1, &again)
	stranger := locktest.NewPasskey()
	forged := locktest.Take(r.lock.Head(), r.lock.Next(stranger, locktest.Add(stranger)))
	if rep := r.ask(1, &forged); rep.Refused == "" {
		t.Fatalf("a stranger's Change: %+v", rep)
	}
	r.change(r.other, locktest.Remove(2))
	r.change(r.passkey, locktest.TurnOff)
	r.newsTold()
	mine, other, theirs := r.passkey.Entry().Name(), r.other.Entry().Name(), third.Entry().Name()
	for _, want := range []string{
		"lock: on, turned on with passkey " + mine + "; to turn it off for this machine: lem lock off\n",
		"lock: passkey " + theirs + " added, signed with passkey " + mine + "\n",
		"lock: passkey " + theirs + " removed, signed with passkey " + other + "\n",
		"lock: turned off, signed with passkey " + mine + "\n",
	} {
		if n := strings.Count(logs.String(), want); n != 1 {
			t.Errorf("%d times in the log: %s", n, want)
		}
	}
	if strings.Contains(logs.String(), stranger.Entry().Name()) {
		t.Error("a refused passkey is in the log as if it were added")
	}
}

// A Change can be on disk before the engine has read it, as after a read that failed. Whoever makes
// it read the file next, the news is told then.
func TestLockNewsNeedsNoLockRequest(t *testing.T) {
	parallel(t)
	var logs syncBuffer
	r := newLockRig(t, harnessOpts{logTo: &logs})
	r.turnOn()
	g, err := gate.Open(gate.Config{Dir: r.dir, Account: r.cp.owner.Subject, Now: r.now, Machine: r.machine()})
	if err != nil {
		t.Fatal(err)
	}
	third := locktest.NewPasskey()
	c := r.lock.Change(r.passkey, locktest.Add(third))
	if refused := g.Take(locktest.Take(r.lock.Head(), c)); refused != "" {
		t.Fatal(refused)
	}
	r.enter(r.browser)
	want := "lock: passkey " + third.Entry().Name() + " added"
	for end := time.Now().Add(waitLong); !strings.Contains(logs.String(), want); time.Sleep(10 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatalf("a connection was let in at the new state, and the log has not %q", want)
		}
	}
}

// pushService stands where Apple's does, and keeps where each message went.
type pushService struct {
	mu  sync.Mutex
	got []string
}

func (p *pushService) RoundTrip(r *http.Request) (*http.Response, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.got = append(p.got, r.URL.String())
	return &http.Response{StatusCode: http.StatusCreated, Header: http.Header{}, Body: io.NopCloser(strings.NewReader("")), Request: r}, nil
}

func (p *pushService) take() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	got := p.got
	p.got = nil
	return got
}

const phoneAddress = "https://web.push.apple.com/OWNERSPHONE"

func subscribed(t *testing.T, r *lockRig, apple *pushService) *push.Service {
	t.Helper()
	s := push.Open(push.Options{Files: r.dir, Origin: r.cp.origin, Transport: apple})
	browser, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	page, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	if code := s.Subscribe(phoneAddress, browser.PublicKey().Bytes(), make([]byte, 16), page.Bytes()); code != "" {
		t.Fatal(code)
	}
	return s
}

// Whether or not the machine tells a phone, the control plane gets one answer to each thing it brought
// and the inventory again for each new secret, and nothing in them names the phone or what it was
// told. The Agent view is off here, by the control plane's word: that keeps no push for the lock back.
func TestAPushForTheLockTellsTheControlPlaneNothing(t *testing.T) {
	parallel(t)
	for _, told := range []bool{true, false} {
		apple := &pushService{}
		var pushes *push.Service
		r := newLockRig(t, harnessOpts{lockChanged: func(what, head string, n int, done func()) {
			if pushes == nil {
				done()
				return
			}
			pushes.LockChanged(what, head, n, done)
		}})
		if told {
			pushes = subscribed(t, r, apple)
		}
		pushed := func(what string, want int) {
			t.Helper()
			r.newsTold()
			if pushes == nil {
				want = 0
			} else {
				pushes.Wait()
			}
			if got := apple.take(); len(got) != want || want > 0 && got[0] != phoneAddress {
				t.Errorf("%s: pushed to %v, want %d", what, got, want)
			}
		}
		r.turnOn()
		pushed("on", 1)
		r.change(r.passkey, locktest.Add(locktest.NewPasskey()))
		pushed("added", 1)
		again := locktest.Take(r.lock.Head(), r.lock.Changes...)
		r.ask(1, &again)
		r.ask(1, nil)
		pushed("the same Change again", 0)
		forged := locktest.Take(r.lock.Head(), r.lock.Next(locktest.NewPasskey(), locktest.TurnOff))
		if rep := r.ask(1, &forged); rep.Refused == "" {
			t.Fatalf("a stranger's Change: %+v", rep)
		}
		pushed("a refused Change", 0)
		r.change(r.passkey, locktest.NewEpoch)
		pushed("other browsers signed out", 0)
		r.change(r.passkey, locktest.Remove(2))
		pushed("removed", 1)
		r.change(r.passkey, locktest.TurnOff)
		pushed("off", 1)

		var answers []string
		inventories := 0
		r.mu.Lock()
		for _, m := range r.log {
			b, err := json.Marshal(m)
			if err != nil {
				t.Fatal(err)
			}
			if _, ok := m.(*wire.InventorySnapshot); ok {
				inventories++
			} else {
				answers = append(answers, fmt.Sprintf("%T", m))
			}
			for _, secret := range []string{"OWNERSPHONE", "push.apple", "passkey", "lock_added", "lock_removed", "lock_off"} {
				if strings.Contains(string(b), secret) {
					t.Errorf("the control plane is sent %q in %s", secret, b)
				}
			}
		}
		r.mu.Unlock()
		place, answer := "*wire.LockPlace", "*wire.LockResult"
		want := slices.Concat([]string{place, place, "*wire.OperationResult", place, answer, answer, answer, answer},
			slices.Repeat([]string{place, answer}, 3))
		if !slices.Equal(answers, want) || inventories > 1+4 {
			t.Errorf("a phone to tell %t: the control plane gets %v and %d inventories, want %v", told, answers, inventories, want)
		}
	}
}

// tellings is what the engine had told, and whether it hears that the owner has it.
type tellings struct {
	mu      sync.Mutex
	got     []string
	reached bool
	// A kind that does not reach the owner even so.
	but string
}

func (w *tellings) hear(what, head string, n int, done func()) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.got = append(w.got, fmt.Sprintf("%d %s %s", n, what, head))
	if w.reached && what != w.but {
		done()
	}
}

func (r *lockRig) told(w *tellings) []string {
	r.newsTold()
	w.mu.Lock()
	defer w.mu.Unlock()
	got := w.got
	w.got = nil
	return got
}

// The owner's new passkey and a thief's in one Change, which one touch signs.
func TestTwoPasskeysInOneChangeAreToldAsTwo(t *testing.T) {
	parallel(t)
	w := &tellings{reached: true}
	r := newLockRig(t, harnessOpts{lockChanged: w.hear})
	r.turnOn()
	r.told(w)
	r.change(r.passkey, func(s *lock.Trust) { locktest.Add(locktest.NewPasskey())(s); locktest.Add(locktest.NewPasskey())(s) })
	head := locktest.Take(r.lock.Head()).Head
	if got := r.told(w); !slices.Equal(got, []string{"2 lock_added " + head}) {
		t.Errorf("told %v", got)
	}
}

// A machine that was away takes several Changes at once, and tells each kind with its count.
func TestChangesTakenTogetherAreCounted(t *testing.T) {
	parallel(t)
	w := &tellings{reached: true}
	r := newLockRig(t, harnessOpts{lockChanged: w.hear})
	r.turnOn()
	r.told(w)
	for range 3 {
		r.lock.Change(r.passkey, locktest.Add(locktest.NewPasskey()))
	}
	last := locktest.Take(r.lock.Head()).Head
	r.lock.Change(r.passkey, locktest.TurnOff)
	take := locktest.Take(r.lock.Head(), r.lock.Changes...)
	if rep := r.ask(1, &take); rep.Refused != "" {
		t.Fatalf("%+v", rep)
	}
	if got := r.told(w); !slices.Equal(got, []string{"3 lock_added " + last, "1 lock_off " + take.Head}) {
		t.Errorf("told %v", got)
	}
}

// The engine stops while a push waits for its next try, or for the limit.
func TestNewsNoPhoneHasIsToldAgainAfterARestart(t *testing.T) {
	parallel(t)
	w := &tellings{reached: true}
	r := newLockRig(t, harnessOpts{lockChanged: w.hear})
	r.turnOn()
	r.told(w)
	w.mu.Lock()
	w.reached = false
	w.mu.Unlock()
	r.change(r.passkey, locktest.Add(locktest.NewPasskey()))
	want := []string{"1 lock_added " + locktest.Take(r.lock.Head()).Head}
	if got := r.told(w); !slices.Equal(got, want) {
		t.Fatalf("told %v", got)
	}
	w.mu.Lock()
	w.reached = true
	w.mu.Unlock()
	r.restart()
	if got := r.told(w); !slices.Equal(got, want) {
		t.Errorf("after a restart, told %v, want %v again", got, want)
	}
	r.restart()
	if got := r.told(w); len(got) != 0 {
		t.Errorf("the owner had it, and is told again: %v", got)
	}
}

// The first kind reaches the owner before the second is handed over.
func TestOneKindToldDoesNotSettleAnother(t *testing.T) {
	parallel(t)
	w := &tellings{reached: true, but: gate.TurnedOff}
	r := newLockRig(t, harnessOpts{lockChanged: w.hear})
	r.turnOn()
	r.told(w)
	r.lock.Change(r.passkey, locktest.Add(locktest.NewPasskey()))
	r.lock.Change(r.passkey, locktest.TurnOff)
	take := locktest.Take(r.lock.Head(), r.lock.Changes...)
	if rep := r.ask(1, &take); rep.Refused != "" {
		t.Fatalf("%+v", rep)
	}
	r.told(w)
	r.restart()
	if got := r.told(w); !slices.Contains(got, "1 lock_off "+take.Head) {
		t.Errorf("that Lock was turned off reached nobody, and after a restart is told no more: %v", got)
	}
}

// failingAddress has the push service refuse one address each time, and take the rest.
type failingAddress struct{ pushService }

const badAddress = "https://web.push.apple.com/BAD"

func (p *failingAddress) RoundTrip(r *http.Request) (*http.Response, error) {
	res, err := p.pushService.RoundTrip(r)
	if r.URL.String() == badAddress {
		res.StatusCode = http.StatusForbidden
	}
	return res, err
}

func TestRestartsDoNotTellAPhoneWithoutEnd(t *testing.T) {
	parallel(t)
	apple := &failingAddress{}
	var pushes atomic.Pointer[push.Service]
	r := newLockRig(t, harnessOpts{lockChanged: func(what, head string, n int, done func()) {
		if s := pushes.Load(); s != nil {
			s.LockChanged(what, head, n, done)
			return
		}
		done()
	}})
	r.turnOn()
	r.newsTold()
	open := func() *push.Service {
		s := push.Open(push.Options{Files: r.dir, Origin: r.cp.origin, Transport: apple})
		pushes.Store(s)
		return s
	}
	s := open()
	for _, address := range []string{phoneAddress, badAddress} {
		phone, err := ecdh.P256().GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		vapid, err := ecdh.P256().GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		if refused := s.Subscribe(address, phone.PublicKey().Bytes(), make([]byte, 16), vapid.Bytes()); refused != "" {
			t.Fatal(refused)
		}
	}
	r.change(r.passkey, locktest.Add(locktest.NewPasskey()))
	r.newsTold()
	s.Wait()
	for range 8 {
		s = open()
		r.restart()
		r.newsTold()
		s.Wait()
	}
	told := 0
	for _, address := range apple.take() {
		if address == phoneAddress {
			told++
		}
	}
	if told != 3 {
		t.Errorf("one passkey added and 8 restarts: the phone that works is told %d times", told)
	}
}
