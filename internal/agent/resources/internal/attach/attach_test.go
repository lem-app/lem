// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

package attach

import (
	"errors"
	"io"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/agent/resources/provider"
)

func slot(n *atomic.Int32) func() (func(), string) {
	return func() (func(), string) {
		n.Add(1)
		return func() { n.Add(-1) }, ""
	}
}

// A shell that ignores nothing exits on Close (OnReset's SIGHUP, then the
// handler's Close), and its slot is released.
func TestCloseEndsTheProcess(t *testing.T) {
	var n atomic.Int32
	cmd := provider.AttachCommand{Argv: []string{"/bin/sh"}, Env: []string{"PATH=" + os.Getenv("PATH"), "TERM=xterm-256color"}}
	s, err := Open(cmd, 80, 24, slot(&n))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Write([]byte("echo READY_$((1+1))\r")); err != nil {
		t.Fatal(err)
	}
	var buf strings.Builder
	b := make([]byte, 1024)
	deadline := time.Now().Add(3 * time.Second)
	for !strings.Contains(buf.String(), "READY_2") && time.Now().Before(deadline) {
		k, err := s.Read(b)
		buf.Write(b[:k])
		if err != nil {
			break
		}
	}
	if !strings.Contains(buf.String(), "READY_2") {
		t.Fatalf("no output: %q", buf.String())
	}
	_ = s.Close()
	select {
	case <-s.Done():
	case <-time.After(3 * time.Second):
		t.Fatal("Close did not end the stream")
	}
	deadline = time.Now().Add(3 * time.Second)
	for n.Load() != 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if n.Load() != 0 {
		t.Fatal("slot not released: the process is still running")
	}
	if _, err := s.Read(b); err != io.EOF {
		t.Fatalf("read after close: %v", err)
	}
	if _, err := s.Write([]byte("x")); err == nil {
		t.Fatal("write after close")
	}
}

func TestRefusedBySlot(t *testing.T) {
	cmd := provider.AttachCommand{Argv: []string{"/bin/true"}}
	_, err := Open(cmd, 80, 24, func() (func(), string) { return nil, "attachment limit reached" })
	var re *RefusedError
	if !errors.As(err, &re) || re.Msg != "attachment limit reached" || !errors.Is(err, ErrRefused) {
		t.Fatalf("%v", err)
	}
}
