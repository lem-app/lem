// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"encoding/json"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	swsp "github.com/lem-app/lem/internal/engine/protocol"
)

// The file with a title is read while a page reads the list and at no other time: not before one
// does, and no more once the page has ended its stream, by a FIN or by a reset. By the kernel's
// word on who opens it.
func TestSessionsStreamClosedByItsPage(t *testing.T) {
	parallel(t)
	claude := t.TempDir()
	h := newAgentHarnessOf(t, nil, claude)
	id := h.realTerminal()
	say, dir := h.agentIn(id, "x")
	file := titled(t, claude, dir, "Fix the login")
	fd, err := unix.InotifyInit1(unix.IN_NONBLOCK | unix.IN_CLOEXEC)
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Close(fd)
	if _, err := unix.InotifyAddWatch(fd, file, unix.IN_OPEN); err != nil {
		t.Fatal(err)
	}
	opened := func() bool {
		n, _ := unix.Read(fd, make([]byte, 64<<10))
		return n > 0
	}
	// Longer than the time between two lists with nothing told.
	const quiet = 5 * time.Second
	say(`{"t":"event","event":{"kind":"state","status":"busy"}}`)
	time.Sleep(quiet)
	if opened() {
		t.Fatal("read with no page there")
	}
	b := h.establish(browserOpts{res: id})
	for i, end := range map[uint32]func(stream uint32){
		1: func(stream uint32) { b.send(stream, swsp.FlagFIN, nil) },
		3: func(stream uint32) {
			r, _ := json.Marshal(swsp.StreamReset{Type: swsp.ControlStreamReset, StreamID: stream, Code: "cancel", Message: "x"})
			b.send(0, swsp.FlagSYN, r)
		},
	} {
		p := b.agentOpen(i, sessionsSYN(id))
		if l, ended := p.next(); ended != "" || len(l["sessions"].([]any)) != 1 {
			t.Fatalf("%v, %q", l, ended)
		}
		opened()
		time.Sleep(quiet)
		if !opened() {
			t.Fatal("not read again while a page reads")
		}
		end(i)
		time.Sleep(time.Second)
		opened()
		say(`{"t":"event","event":{"kind":"state","status":"idle"}}`)
		time.Sleep(quiet)
		if opened() {
			t.Fatalf("stream %d: still read once the page has gone", i)
		}
	}
}
