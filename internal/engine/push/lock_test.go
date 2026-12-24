// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package push

import (
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"sync"
	"testing"
	"time"
)

type timer struct {
	at time.Time
	f  func()
}

// lockWorld is a world whose timers run as its clock is moved.
type lockWorld struct {
	*world
	mu     sync.Mutex
	timers []timer
}

func newLockWorld(t *testing.T) *lockWorld {
	w := &lockWorld{world: newWorld(t)}
	w.open()
	return w
}

func (w *lockWorld) open() {
	w.s = Open(Options{Files: w.files, Origin: "https://app.lem.test", Transport: w.apple, Now: w.clock, After: func(d time.Duration, f func()) {
		w.mu.Lock()
		defer w.mu.Unlock()
		w.timers = append(w.timers, timer{w.clock().Add(d), f})
	}})
}

func (w *lockWorld) pass(d time.Duration) []sent {
	w.world.pass(d)
	w.mu.Lock()
	var due, later []timer
	for _, x := range w.timers {
		if x.at.After(w.clock()) {
			later = append(later, x)
		} else {
			due = append(due, x)
		}
	}
	w.timers = later
	w.mu.Unlock()
	for _, x := range due {
		x.f()
	}
	return w.reached()
}

func (w *lockWorld) reached() []sent {
	w.s.Wait()
	w.apple.mu.Lock()
	defer w.apple.mu.Unlock()
	got := w.apple.got
	w.apple.got = nil
	return got
}

func (w *lockWorld) changed(why, change string) []sent {
	return w.changes(why, change, 1, func() {})
}

func (w *lockWorld) changes(why, change string, n int, done func()) []sent {
	w.s.LockChanged(why, change, n, done)
	return w.reached()
}

type shownOnPhone struct {
	Title, Body, Navigate, Tag string
}

func (w *lockWorld) reads(p *phone, s sent) shownOnPhone {
	w.t.Helper()
	var m struct {
		WebPush      int `json:"web_push"`
		Notification shownOnPhone
	}
	if err := json.Unmarshal(open(w.t, p.key, p.auth, s.body), &m); err != nil || m.WebPush != 8030 {
		w.t.Fatalf("the phone reads %+v %v", m, err)
	}
	return m.Notification
}

func TestALockPushSaysWhichKindAndNoMore(t *testing.T) {
	w := newLockWorld(t)
	p := w.phone("phone")
	agents := w.attention("trm_a", NeedsYou)
	if len(agents) != 1 {
		t.Fatal(len(agents))
	}
	tags := map[string]bool{}
	for why, body := range map[string]string{
		"lock_added": "A passkey was added to Lock", "lock_removed": "A passkey was removed from Lock",
		"lock_on": "Lock was turned on", "lock_off": "Lock was turned off",
	} {
		got := w.changed(why, "HEAD")
		if len(got) != 1 {
			t.Fatalf("%s: %d pushes", why, len(got))
		}
		n := w.reads(p, got[0])
		tags[n.Tag] = true
		if n.Tag == "" || (n != shownOnPhone{"Lem", body, "https://app.lem.test/settings/lock", n.Tag}) {
			t.Errorf("%s: the phone reads %+v", why, n)
		}
		// The push service cannot tell it from an agent's.
		if len(got[0].body) != len(agents[0].body) || fmt.Sprint(got[0].header) != fmt.Sprint(agents[0].header) {
			t.Errorf("%s: %d bytes under %v\nan agent's: %d under %v", why, len(got[0].body), got[0].header, len(agents[0].body), agents[0].header)
		}
	}
	if len(tags) != 4 {
		t.Errorf("one kind would take another's place: %v", tags)
	}
	if got := w.changed("lock_renamed ABCD", "HEAD"); len(got) != 0 {
		t.Errorf("a word of nobody's was sent: %v", urls(got))
	}
}

// Three machines take one change: where the phone goes by the tag it shows one notification. Another
// change never takes the place of one the owner has not read.
func TestATagIsOfOneChange(t *testing.T) {
	a, b := newLockWorld(t), newLockWorld(t)
	p, q := a.phone("phone"), b.phone("phone")
	one := a.reads(p, a.changed(LockAdded, "HEAD1")[0]).Tag
	if two := b.reads(q, b.changed(LockAdded, "HEAD1")[0]).Tag; two != one {
		t.Errorf("one change at two machines: %s and %s", one, two)
	}
	b.pass(PerLockKindWindow)
	if other := b.reads(q, b.changed(LockAdded, "HEAD2")[0]).Tag; other == one {
		t.Error("two changes with one tag")
	}
}

func TestNoBrowserToTell(t *testing.T) {
	w := newLockWorld(t)
	if got := w.changed(LockAdded, "1"); len(got) != 0 {
		t.Fatalf("%d pushes", len(got))
	}
	w.phone("phone")
	if got := w.changed(LockAdded, "2"); len(got) != 1 {
		t.Fatalf("a push to nobody used up the hour: %d", len(got))
	}
}

func TestAFloodOfChangesIsThreePushesAnHourAndThenACount(t *testing.T) {
	w := newLockWorld(t)
	p := w.phone("phone")
	n := 0
	for i := range 1000 {
		n += len(w.changed(LockAdded, fmt.Sprint(i)))
	}
	if n != 3 {
		t.Fatalf("%d pushes for 1000 changes", n)
	}
	if got := w.pass(PerLockKindWindow - time.Second); len(got) != 0 {
		t.Fatalf("%d within the hour", len(got))
	}
	got := w.pass(time.Second)
	if len(got) != 1 {
		t.Fatalf("at the end of the hour: %d pushes", len(got))
	}
	if n := w.reads(p, got[0]); n.Body != "997 passkeys were added to Lock" || n.Tag != lockTag(LockAdded, "999") {
		t.Fatalf("at the end of the hour: %+v", n)
	}
	if got := w.pass(5 * PerLockKindWindow); len(got) != 0 {
		t.Fatalf("%d with nothing new", len(got))
	}
}

// The owner adds a passkey, and ten minutes later somebody else adds theirs.
func TestASecondAddWithinTheHourIsToldAtOnce(t *testing.T) {
	w := newLockWorld(t)
	w.phone("phone")
	w.changed(LockAdded, "OWNERS")
	w.pass(10 * time.Minute)
	if got := w.changed(LockAdded, "THIEFS"); len(got) != 1 {
		t.Fatalf("%d pushes", len(got))
	}
}

func TestSeveralAtOnceAreCounted(t *testing.T) {
	w := newLockWorld(t)
	p := w.phone("phone")
	for why, want := range map[string]string{LockAdded: "2 passkeys were added to Lock", LockRemoved: "2 passkeys were removed from Lock",
		LockOff: "Lock was turned off"} {
		got := w.changes(why, "1", 2, func() {})
		if len(got) != 1 || w.reads(p, got[0]).Body != want {
			t.Errorf("%s: %d pushes, want %q", why, len(got), want)
		}
	}
}

// Until then a restart has the machine tell it again.
func TestDoneOnceEveryPhoneHasItOrNoneIsLeftToTry(t *testing.T) {
	w := newLockWorld(t)
	done := 0
	count := func() { done++ }
	if w.changes(LockAdded, "1", 1, count); done != 1 {
		t.Errorf("with no phone: %d", done)
	}
	w.phone("one")
	w.phone("two")
	if w.changes(LockAdded, "2", 1, count); done != 2 {
		t.Errorf("with both told: %d", done)
	}
	w.apple.status = http.StatusServiceUnavailable
	if w.changes(LockAdded, "3", 1, count); done != 2 {
		t.Errorf("with none told: %d", done)
	}
	w.apple.status = 0
	if w.pass(lockRetries[0]); done != 3 {
		t.Errorf("told later: %d", done)
	}
	w.changes(LockAdded, "4", 1, count)
	w.changes(LockAdded, "5", 1, count)
	w.changes(LockAdded, "6", 1, count)
	if done != 4 {
		t.Errorf("with two past the limit: %d", done)
	}
	if w.pass(PerLockKindWindow); done != 6 {
		t.Errorf("once they went: %d", done)
	}
}

// Whoever keeps the agents busy silences no change to the lock, and one kind silences no other.
func TestAgentsCannotUseUpTheLocksPushes(t *testing.T) {
	w := newLockWorld(t)
	w.phone("phone")
	for i := range 2 * PerMachine {
		w.attention(fmt.Sprint(i), NeedsYou)
	}
	for range maxInFlight {
		w.s.slots <- struct{}{}
	}
	for _, why := range []string{LockAdded, LockRemoved, LockOff, LockOn} {
		if got := w.changed(why, "1"); len(got) != 1 {
			t.Errorf("%s: %d pushes", why, len(got))
		}
	}
	for range maxInFlight {
		<-w.s.slots
	}
	w.world.pass(PerMachineWindow)
	if got := w.attention("after", NeedsYou); len(got) != 1 {
		t.Errorf("an agent's after the lock's: %d", len(got))
	}
}

func TestALockPushNotTakenIsSentAgain(t *testing.T) {
	w := newLockWorld(t)
	w.phone("one")
	two := w.phone("two")
	w.apple.status = http.StatusServiceUnavailable
	if got := w.changed(LockAdded, "1"); len(got) != 2 {
		t.Fatalf("%d", len(got))
	}
	w.s.Unsubscribe(two.endpoint)
	// Away for longer than the first few tries.
	for range 4 {
		w.pass(5 * time.Minute)
	}
	w.apple.status = 0
	if got := urls(w.pass(lockRetries[1])); len(got) != 1 || got[0] == two.endpoint {
		t.Fatalf("again: %v", got)
	}
	if got := w.pass(24 * time.Hour); len(got) != 0 {
		t.Fatalf("again though it was taken: %d", len(got))
	}
	w.apple.status = http.StatusServiceUnavailable
	w.changed(LockOff, "2")
	for _, after := range []time.Duration{5 * time.Minute, 30 * time.Minute, 2 * time.Hour, 12 * time.Hour} {
		if got := w.pass(after - time.Second); len(got) != 0 {
			t.Errorf("tried before %v", after)
		}
		if got := w.pass(time.Second); len(got) != 1 {
			t.Errorf("after %v: %d tries", after, len(got))
		}
	}
	if got := w.pass(7 * 24 * time.Hour); len(got) != 0 {
		t.Errorf("%d tries after the last", len(got))
	}
}

func TestAPhoneThatWorksOutlastsAddressesNothingReached(t *testing.T) {
	w := newLockWorld(t)
	phone := w.phone("phone")
	w.changed(LockAdded, "1")
	for i := range 2 * MaxSubscriptions {
		w.pass(time.Hour)
		w.phone(fmt.Sprintf("new%d", i))
	}
	got := urls(w.changed(LockAdded, "2"))
	if len(got) != MaxSubscriptions || !slices.Contains(got, phone.endpoint) {
		t.Errorf("told %v", got)
	}
}

// A phone may be off for a day, and what kind of push waits for it does not show.
func TestEveryPushIsKeptForADay(t *testing.T) {
	w := newLockWorld(t)
	w.phone("phone")
	for why := range words {
		send := func() []sent { return w.changed(why, "HEAD") }
		if why == NeedsYou || why == Done {
			send = func() []sent { return w.attention("trm_a", why) }
		}
		got := send()
		if len(got) != 1 || got[0].header.Get("Ttl") != "86400" {
			t.Errorf("%s: %d pushes, not one kept for 86400 s", why, len(got))
		}
		w.pass(2 * time.Minute)
	}
}

// With other keys nothing was ever delivered to it.
func TestAPhoneThatWorksStaysSoWhenItsPageGivesTheSameAgain(t *testing.T) {
	for _, same := range []bool{true, false} {
		w := newLockWorld(t)
		p := w.phone("phone")
		w.changed(LockAdded, "1")
		w.pass(25 * time.Hour)
		auth := slices.Clone(p.auth)
		if !same {
			auth[0]++
		}
		if refused := w.s.Subscribe(p.endpoint, p.key.PublicKey().Bytes(), auth, p.vapid.Bytes()); refused != "" {
			t.Fatal(refused)
		}
		for i := range MaxSubscriptions {
			w.pass(time.Minute)
			w.phone(fmt.Sprintf("new%d", i))
		}
		if got := urls(w.changed(LockAdded, "2")); slices.Contains(got, p.endpoint) != same {
			t.Errorf("given again, the same: %v; told %v", same, got)
		}
	}
}

// failsAt has the push service refuse one address for now, and take the rest.
type failsAt struct {
	*apple
	url string
}

func (f failsAt) RoundTrip(r *http.Request) (*http.Response, error) {
	res, err := f.apple.RoundTrip(r)
	if err == nil && r.URL.String() == f.url {
		res.StatusCode = http.StatusServiceUnavailable
	}
	return res, err
}

func TestNotDoneWhileOnePhoneOfTwoIsStillToBeTried(t *testing.T) {
	for _, bad := range []string{"one", "two"} {
		w := newLockWorld(t)
		one, two := w.phone("one"), w.phone("two")
		at := failsAt{w.apple, map[string]*phone{"one": one, "two": two}[bad].endpoint}
		w.s.send.client.Transport = at
		done := 0
		if got := w.changes(LockAdded, "1", 1, func() { done++ }); len(got) != 2 || done != 0 {
			t.Errorf("%s fails: %d pushes, done %d times", bad, len(got), done)
		}
		for _, after := range lockRetries {
			if done != 0 {
				t.Errorf("%s fails: done before its last try", bad)
			}
			w.pass(after)
		}
		if done != 1 {
			t.Errorf("%s has failed each time: done %d times", bad, done)
		}
	}
}
