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

package tmux

import (
	"bytes"
	"context"
	"io"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/internal/attach"
	"github.com/lem-app/lem/internal/engine/resources/internal/tmuxtest"
	"github.com/lem-app/lem/internal/engine/resources/provider"
)

// An attachment's first moments (bug 3 of #193's harness). tmux's attach
// client makes its terminal raw only once it runs. On a PTY still in the
// default cooked mode, a ^C, ^Z, ^\ or ^D sent at once was the line
// discipline's SIGINT, SIGTSTP, SIGQUIT or end of file to the client, and
// the attachment ended (the engine logged "signal=interrupt"): an owner's
// reconnecting tab with a key held, or a grantee's first keys. Sent before
// the client runs, the four bytes reach the pane as input on a control
// attachment and nowhere on a view one, and both attachments stay.
//
// Deterministic: the client starts half a second late (a shell sleeps,
// then execs it on the same PTY), and the keys are written at once, so
// they always arrive before it has run. On a cooked PTY the ^C is the
// waiting shell's SIGINT, and the attachment ends every time.
//
// tmux before 3.3 (3.2a, Ubuntu 22.04's) discards its terminal's unread
// input as it makes it raw: there the keys reach the pane only because
// they are held until the client's first output (HoldInput); without the
// hold the pane's input is empty every time.
func TestEarlyControlKeysAreInput(t *testing.T) {
	keys := []byte{0x03, 0x1a, 0x1c, 0x04}
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	for _, mode := range []provider.AttachMode{provider.AttachControl, provider.AttachView} {
		id := newID()
		create(t, p, id)
		// The pane records its input byte for byte.
		in := filepath.Join(s.Dir, id+".in")
		s.Must(t, "respawn-pane", "-k", "-t", exact(id)+":", "stty raw -echo; exec cat > "+in)
		if !tmuxtest.Eventually(5*time.Second, func() bool {
			c, _ := s.Run("display-message", "-p", "-t", exact(id)+":", "#{pane_current_command}")
			_, err := os.Stat(in)
			return c == "cat" && err == nil
		}) {
			t.Fatalf("%s: the pane's recorder did not start", mode)
		}

		cmd, err := p.Attach(context.Background(), id, mode)
		if err != nil {
			t.Fatalf("%s: attach: %v", mode, err)
		}
		cmd.Argv = append([]string{"/bin/sh", "-c", `sleep 0.5; exec "$@"`, "sh"}, cmd.Argv...)
		open := attach.Open
		if mode == provider.AttachView {
			open = attach.OpenView
		}
		var slots atomic.Int32
		st, err := open(cmd, 80, 24, func() (func(), string) {
			slots.Add(1)
			return func() { slots.Add(-1) }, ""
		})
		if err != nil {
			t.Fatalf("%s: open: %v", mode, err)
		}
		// At once: before the client has run.
		if _, err := st.Write(keys); err != nil {
			t.Fatalf("%s: write: %v", mode, err)
		}
		ended := make(chan struct{})
		go func() { _, _ = io.Copy(io.Discard, st); close(ended) }()

		got := func() []byte { b, _ := os.ReadFile(in); return b }
		if mode == provider.AttachControl {
			if !tmuxtest.Eventually(5*time.Second, func() bool { return bytes.Equal(got(), keys) }) {
				t.Errorf("control: the pane's input is %q, want %q", got(), keys)
			}
		}
		time.Sleep(time.Second)
		select {
		case <-ended:
			t.Errorf("%s: the attachment ended after ^C ^Z ^\\ ^D sent at once", mode)
		default:
		}
		if n := s.Clients(t, SessionName(id)); n != 1 {
			t.Errorf("%s: %d attach clients after the keys, want 1", mode, n)
		}
		if mode == provider.AttachView && len(got()) != 0 {
			t.Errorf("SECURE: a view attachment's keys reached the pane: %q", got())
		}
		_ = st.Close()
		<-ended
	}
}
