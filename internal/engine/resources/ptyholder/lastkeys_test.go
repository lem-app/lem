// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"net"
	"path/filepath"
	"testing"
	"time"
)

// A typist sends its last keys and is gone, as when a tab is closed right after Enter, while
// the terminal writes to it. The planted order: the holder finds that it is gone, by the write
// that fails, before it has read the keys. The control: they are there to be read all the same,
// and then the connection ends; and the typist is no subscriber any more.
func TestTheLastKeysOfATypistThatLeavesAreRead(t *testing.T) {
	ln, err := net.Listen("unix", filepath.Join(t.TempDir(), "s"))
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	client, err := net.Dial("unix", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	conn, err := ln.Accept()
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()

	tm := &term{srv: &Server{lim: Limits{}.withDefaults()}, subs: map[*sub]struct{}{}}
	s := &sub{t: tm, conn: conn, synced: true, wake: make(chan struct{}, 1)}
	tm.subs[s] = struct{}{}
	// Output it has not read when it goes, so that its end is a reset and not a plain end.
	if _, err := conn.Write([]byte("output never read")); err != nil {
		t.Fatal(err)
	}
	if _, err := client.Write(frame(msgInput, []byte("make\r"))); err != nil {
		t.Fatal(err)
	}
	_ = client.Close()

	tm.mu.Lock()
	tm.offer(s, frame(msgOutput, []byte("more output")), false)
	tm.mu.Unlock()
	ended := make(chan struct{})
	go func() { defer close(ended); s.run() }()
	select {
	case <-ended:
	case <-time.After(10 * time.Second):
		t.Fatal("the write to a typist that has gone did not end its subscription")
	}
	if len(tm.subs) != 0 {
		t.Error("a typist that has gone is still a subscriber")
	}
	typ, body, err := readFrame(conn)
	if err != nil || typ != msgInput || string(body) != "make\r" {
		t.Fatalf("the last keys are lost: a message of type %d, %q, %v", typ, body, err)
	}
	if _, _, err := readFrame(conn); err == nil {
		t.Error("there is more to read after them")
	}
}
