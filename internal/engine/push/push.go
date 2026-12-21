// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Package push tells the machine's owner, through the browser vendor's push service, that an
// agent's session waits for them or has finished. The engine does it alone: the owner's page gave
// it the browser's subscription, and the key that subscription was made for, inside its own
// connection to the machine. The control plane has no part in it and learns nothing of it.
package push

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"slices"
	"sort"
	"sync"
	"time"
)

// A session that asks again and again buzzes a phone once a minute for one terminal at most, and
// six times in ten minutes whatever the machine's sessions do.
const (
	PerTerminalWindow = time.Minute
	PerMachine        = 6
	PerMachineWindow  = 10 * time.Minute
)

// MaxSubscriptions is the most browsers a machine tells: the owner's phones and tablets.
const MaxSubscriptions = 8

// Stale is how long a subscription is kept with nothing delivered to it.
const Stale = 90 * 24 * time.Hour

// How long the push service keeps a message for a phone it cannot reach. The same for every
// message, so it says nothing of which one it is.
const messageTTL = time.Hour

// At most this many sends run at once; a message past it is dropped, never queued.
const maxInFlight = 8

// The most terminals whose last push is remembered.
const maxTerminals = 256

// The words a notification carries: all that is ever sent, whatever a session asked or said.
const (
	title        = "Lem"
	bodyNeedsYou = "A session needs you"
	bodyDone     = "A session finished"
)

// Why a push is sent: the agent hub's words.
const (
	NeedsYou = "needs_you"
	Done     = "done"
)

const stateFile = "push.json"

// Subscription is a browser of the owner's to tell: the push service's address for it, and its
// public key and secret for sealing a message to it, and the private key the page made for this
// subscription, under which the push service takes a message for it. The file they are kept in
// is the engine's user's alone: who reads it is that user, who could tell the phone anything
// through this key until the subscription ends, and nobody else's phone.
type Subscription struct {
	Endpoint string `json:"endpoint"`
	P256DH   []byte `json:"p256dh"`
	Auth     []byte `json:"auth"`
	Key      []byte `json:"key"`
	// Unix seconds: when it was given, and when the push service last took a message for it.
	Added  int64 `json:"added"`
	LastOK int64 `json:"last_ok,omitempty"`
}

// Files is where the subscriptions are kept: the engine's state directory, which only the
// engine's user reads.
type Files interface {
	ReadFile(name string, max int64) ([]byte, error)
	WriteFile(name string, data []byte) error
}

type Options struct {
	Files Files
	// The dashboard's origin: where a tapped notification opens.
	Origin string
	Now    func() time.Time
	Logf   func(format string, a ...any)
	// How the push service is reached. nil: the network.
	Transport http.RoundTripper
}

type Service struct {
	o    Options
	send *sender

	mu   sync.Mutex
	subs []Subscription
	// The header each subscription's sends go under, by endpoint, and when it was signed.
	tokens map[string]signed
	// The words do not fit a message: nothing is kept or sent.
	off bool
	// When each terminal was last told of, and when the machine's last pushes were.
	terminals map[string]time.Time
	recent    []time.Time

	slots chan struct{}
	wg    sync.WaitGroup
}

type signed struct {
	header string
	at     time.Time
}

// Open reads what the engine kept. A file it cannot read is as none: the owner turns the
// switch on again.
func Open(o Options) *Service {
	if o.Now == nil {
		o.Now = time.Now
	}
	if o.Logf == nil {
		o.Logf = func(string, ...any) {}
	}
	s := &Service{o: o, send: newSender(o.Transport), terminals: map[string]time.Time{}, tokens: map[string]signed{},
		slots: make(chan struct{}, maxInFlight)}
	// Once, here: a message is sealed to one size, and words that do not fit it would fail
	// every send.
	for _, why := range []string{NeedsYou, Done} {
		if len(payload(o.Origin, why)) > PlainSize {
			o.Logf("push: off: %s is too long an origin for a notification", o.Origin)
			s.off = true
			return s
		}
	}
	raw, err := o.Files.ReadFile(stateFile, 64<<10)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			o.Logf("push: subscriptions: %v", err)
		}
		return s
	}
	var kept struct {
		Subscriptions []Subscription `json:"subscriptions"`
	}
	if err := json.Unmarshal(raw, &kept); err != nil {
		o.Logf("push: subscriptions: %v", err)
		return s
	}
	for _, sub := range kept.Subscriptions {
		if len(s.subs) < MaxSubscriptions && usable(sub) == nil {
			s.subs = append(s.subs, sub)
		}
	}
	return s
}

// usable says whether a message could be sent and sealed to sub.
func usable(sub Subscription) error {
	if err := CheckEndpoint(sub.Endpoint); err != nil {
		return err
	}
	if _, err := Encrypt(rand.Reader, sub.P256DH, sub.Auth, nil); err != nil {
		return err
	}
	_, _, err := signingKey(sub.Key)
	return err
}

// The caller holds s.mu.
func (s *Service) save() {
	// However a subscription went, its key goes with it: no signed header outlives it.
	for endpoint := range s.tokens {
		if !slices.ContainsFunc(s.subs, func(sub Subscription) bool { return sub.Endpoint == endpoint }) {
			delete(s.tokens, endpoint)
		}
	}
	raw, err := json.Marshal(struct {
		Subscriptions []Subscription `json:"subscriptions"`
	}{s.subs})
	if err == nil {
		err = s.o.Files.WriteFile(stateFile, raw)
	}
	if err != nil {
		s.o.Logf("push: subscriptions: %v", err)
	}
}

// prune drops what nothing was delivered to for Stale. The caller holds s.mu.
func (s *Service) prune(now time.Time) {
	kept := s.subs[:0]
	for _, sub := range s.subs {
		if last := max(sub.Added, sub.LastOK); now.Sub(time.Unix(last, 0)) < Stale {
			kept = append(kept, sub)
		}
	}
	if len(kept) != len(s.subs) {
		s.subs = kept
		s.save()
	}
}

// Subscribe keeps a browser of the owner's to tell, in place of the one at the same address.
// Only the owner's own page reaches this: the caller has checked. The answer is "" or why not.
func (s *Service) Subscribe(endpoint string, p256dh, auth, key []byte) string {
	sub := Subscription{Endpoint: endpoint, P256DH: p256dh, Auth: auth, Key: key, Added: s.o.Now().Unix()}
	if usable(sub) != nil {
		return "invalid"
	}
	// Nothing is kept on a machine that could never send to it.
	if s.off {
		return "unsupported"
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	// A page gives what it has each time it opens: the same again changes nothing, and writes
	// nothing.
	for _, old := range s.subs {
		// Past a day it is written again, with today's date: a browser that still gives it is
		// not stale.
		if old.Endpoint == endpoint && bytes.Equal(old.P256DH, p256dh) && bytes.Equal(old.Auth, auth) && bytes.Equal(old.Key, key) &&
			sub.Added-old.Added < 24*60*60 && sub.Added >= old.Added {
			return ""
		}
	}
	delete(s.tokens, endpoint)
	s.prune(s.o.Now())
	kept := s.subs[:0]
	for _, old := range s.subs {
		if old.Endpoint != endpoint {
			kept = append(kept, old)
		}
	}
	s.subs = kept
	if len(s.subs) >= MaxSubscriptions {
		// The one the push service has taken nothing for the longest makes room.
		sort.SliceStable(s.subs, func(i, j int) bool {
			return max(s.subs[i].Added, s.subs[i].LastOK) > max(s.subs[j].Added, s.subs[j].LastOK)
		})
		s.subs = s.subs[:MaxSubscriptions-1]
	}
	s.subs = append(s.subs, sub)
	s.save()
	return ""
}

// Unsubscribe forgets the browser at endpoint: the owner turned the switch off, or signed out.
func (s *Service) Unsubscribe(endpoint string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.drop(endpoint)
}

// The caller holds s.mu.
func (s *Service) drop(endpoint string) {
	kept := s.subs[:0]
	for _, old := range s.subs {
		if old.Endpoint != endpoint {
			kept = append(kept, old)
		}
	}
	delete(s.tokens, endpoint)
	if len(kept) != len(s.subs) {
		s.subs = kept
		s.save()
	}
}

// Subscriptions is how many browsers the machine tells.
func (s *Service) Subscriptions() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.subs)
}

func payload(origin, why string) []byte {
	body := bodyNeedsYou
	if why == Done {
		body = bodyDone
	}
	type notification struct {
		Title    string `json:"title"`
		Body     string `json:"body"`
		Navigate string `json:"navigate"`
	}
	// The form a browser shows by itself, with no code of the page's running: 8030 marks it.
	raw, _ := json.Marshal(struct {
		WebPush      int          `json:"web_push"`
		Notification notification `json:"notification"`
	}{8030, notification{title, body, origin + "/workspaces"}})
	return raw
}

// allowed counts a push for terminal against the limits. The caller holds s.mu.
func (s *Service) allowed(terminal string, now time.Time) bool {
	if last, ok := s.terminals[terminal]; ok && now.Sub(last) < PerTerminalWindow && !now.Before(last) {
		return false
	}
	recent := s.recent[:0]
	for _, t := range s.recent {
		if now.Sub(t) < PerMachineWindow && !now.Before(t) {
			recent = append(recent, t)
		}
	}
	s.recent = recent
	if len(s.recent) >= PerMachine {
		return false
	}
	for id, t := range s.terminals {
		if now.Sub(t) >= PerTerminalWindow || now.Before(t) {
			delete(s.terminals, id)
		}
	}
	if len(s.terminals) >= maxTerminals {
		return false
	}
	s.terminals[terminal] = now
	s.recent = append(s.recent, now)
	return true
}

// Attention tells the owner's browsers that an agent's session in terminal waits for them
// (NeedsYou) or has finished (Done). The message says which of the two in fixed words, and
// nothing of the terminal or the session.
func (s *Service) Attention(terminal, why string) {
	if s.off || (why != NeedsYou && why != Done) {
		return
	}
	now := s.o.Now()
	s.mu.Lock()
	s.prune(now)
	if len(s.subs) == 0 || !s.allowed(terminal, now) {
		s.mu.Unlock()
		return
	}
	type one struct {
		sub    Subscription
		header string
	}
	var todo []one
	for _, sub := range s.subs {
		header, err := s.header(sub, now)
		if err != nil {
			// The key was checked as it was given: this is no word on the subscription.
			s.o.Logf("push: not sent: %v", err)
			continue
		}
		todo = append(todo, one{sub, header})
	}
	s.mu.Unlock()
	plain := payload(s.o.Origin, why)
	for _, t := range todo {
		select {
		case s.slots <- struct{}{}:
		default:
			// Dropped, not queued: a message that waits says a session waits that may not.
			continue
		}
		s.wg.Add(1)
		go func() {
			defer s.wg.Done()
			defer func() { <-s.slots }()
			s.deliver(t.sub, t.header, plain)
		}()
	}
}

// header is what sub's sends go under now: signed anew when the last is an hour old. The caller
// holds s.mu.
func (s *Service) header(sub Subscription, now time.Time) (string, error) {
	if t, ok := s.tokens[sub.Endpoint]; ok && now.Sub(t.at) < tokenReuse && !now.Before(t.at) {
		return t.header, nil
	}
	h, err := authorization(sub.Key, s.o.Origin, now)
	if err != nil {
		return "", err
	}
	s.tokens[sub.Endpoint] = signed{h, now}
	return h, nil
}

func (s *Service) deliver(sub Subscription, token string, plain []byte) {
	res, status := s.send.send(context.Background(), sub, token, plain, messageTTL)
	s.mu.Lock()
	defer s.mu.Unlock()
	switch res {
	case Delivered:
		for i := range s.subs {
			if s.subs[i].Endpoint == sub.Endpoint {
				s.subs[i].LastOK = s.o.Now().Unix()
				s.save()
			}
		}
	case Gone:
		s.drop(sub.Endpoint)
	default:
		s.o.Logf("push: not delivered: status %d", status)
	}
}

// Wait returns when every send under way has ended.
func (s *Service) Wait() { s.wg.Wait() }
