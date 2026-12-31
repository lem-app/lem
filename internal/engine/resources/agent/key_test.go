// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package agent

import (
	"os"
	"regexp"
	"sync/atomic"
	"testing"

	"github.com/lem-app/lem/internal/engine/resources/internal/peer"
)

// keys waits until the sessions of the given names are what the hub has, and gives the key of each.
func (r *rig) keys(names ...string) map[string]string {
	r.t.Helper()
	got := map[string]string{}
	r.until("those sessions alone", func() bool {
		clear(got)
		for _, s := range r.hub.Apart() {
			got[s.ID] = s.Key
		}
		for _, name := range names {
			if got[name] == "" {
				return false
			}
		}
		return len(got) == len(names)
	})
	return got
}

// A session's key is its process's: the same in another conversation, as after /clear, and over a
// link that broke and came back; another once the number is another process's.
func TestAKeyLastsAsLongAsTheAgentsProcess(t *testing.T) {
	var later atomic.Bool
	kernel := peer.Real
	kernel.Status = func(pid int) (int, uint64, bool) {
		parent, start, ok := peer.Real.Status(pid)
		if pid == os.Getppid() && later.Load() {
			start++
		}
		return parent, start, ok
	}
	r := newRig(t, func(c *Config) { c.apart, c.kernel = false, &kernel })
	relink := func(c *conn, lines ...string) *conn {
		t.Helper()
		_ = c.Close()
		r.keys()
		return r.link(lines...)
	}
	other := `{"t":"begin","session":{"agent":"claude-code","version":"2","id":"s2","cwd":"/w"}}`
	c := r.link(begin, live)
	key := r.keys("s1")["s1"]
	if !regexp.MustCompile(`^[0-9a-f]{16}$`).MatchString(key) {
		t.Fatalf("a key: %q", key)
	}
	c.say(other, live)
	if got := r.keys("s2")["s2"]; got != key {
		t.Fatalf("another conversation has the key %s, not %s", got, key)
	}
	c = relink(c, begin, live)
	if got := r.keys("s1")["s1"]; got != key {
		t.Fatalf("after a link that broke: %s, not %s", got, key)
	}
	_ = c.Close()
	r.keys()
	later.Store(true)
	r.link(begin, live)
	if got := r.keys("s1")["s1"]; got == key {
		t.Fatal("another process of the same number has the key of the one before")
	}
}

// Planted: whoever knows an agent's process works out its key. Two engines give one process two keys.
func TestAKeyIsRandom(t *testing.T) {
	agent := peer.Process{PID: 10, Start: 1}
	one, two := &server{keys: map[peer.Process]string{}}, &server{keys: map[peer.Process]string{}}
	if one.keyOf(agent) == two.keyOf(agent) {
		t.Fatal("the key is made of the process")
	}
}

// Planted: agents that end, one whose number is given again. Nothing is kept of either.
func TestKeysOfEndedAgentsAreForgotten(t *testing.T) {
	starts := map[int]uint64{10: 1, 20: 1, 30: 1}
	s := &server{keys: map[peer.Process]string{}, cfg: Config{kernel: &peer.Kernel{Status: func(pid int) (int, uint64, bool) {
		start, ok := starts[pid]
		return 1, start, ok
	}}}}
	stays := peer.Process{PID: 30, Start: 1}
	key := s.keyOf(stays)
	if s.keyOf(peer.Process{PID: 10, Start: 1}) == s.keyOf(peer.Process{PID: 20, Start: 1}) {
		t.Fatal("two agents of one key")
	}
	delete(starts, 10)
	starts[20] = 2
	s.forgetKeys()
	if len(s.keys) != 1 || s.keyOf(stays) != key {
		t.Fatalf("kept %v", s.keys)
	}
}
