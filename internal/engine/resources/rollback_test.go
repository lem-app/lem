// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"context"
	"os"
	"testing"

	"github.com/lem-app/lem/internal/engine/resources/internal/tmux"
	"github.com/lem-app/lem/internal/engine/resources/internal/tmuxtest"
	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/resource"
)

// The update that moves terminals into the holder, and the way back from it, over one state
// file. The engine before the update kept its terminals in tmux, and that is the provider it
// is given here; what reconciles its records is the same code either way.
//
// At the update: a terminal recorded under the tmux server is lost, and shown so, and nothing
// is done to the tmux server, where its shell runs on.
//
// After a rollback: the engine on tmux again does not show that terminal as running, though
// its tmux session is still there. A record that has ended is not looked at again, and a
// session whose record still exists is not adopted. A terminal made in the holder meanwhile is
// lost to that engine too.
func TestTmuxTerminalsAreLostAtTheSwitchAndStayLostAfterARollback(t *testing.T) {
	parallel(t)
	srv := tmuxtest.Start(t)
	onTmux := func() provider.TerminalProvider {
		return tmux.New(tmux.Config{
			Runner: &tmux.ExecRunner{Bin: srv.Bin, Sock: srv.Sock, Env: srv.Env()}, Bin: srv.Bin, Sock: srv.Sock,
			User:       tmux.Account{UID: uint32(os.Getuid()), Home: srv.Home, Shell: "/bin/sh"},
			Supervisor: func() error { return nil }, BootID: func() (string, error) { return "boot-a", nil }, Env: srv.Env(),
			CopyDir: srv.CopyDir(),
		})
	}
	e := newEnv(t)
	e.terminals = onTmux
	e.restart()
	old := e.createTerminal("in tmux")
	session := tmux.SessionName(old)
	if r := e.row(old); r.Terminal.Status.State != resource.TermRunning || r.Terminal.Local.ServerPID == 0 {
		t.Fatalf("before the update: %+v %+v", r.Terminal.Status, r.Terminal.Local)
	}
	paneBefore := srv.Must(t, "display-message", "-p", "-t", "="+session+":", "#{pane_pid}")

	// The update: the same state, an engine whose terminals are the holder's.
	e.terminals = nil
	e.restart()
	r := e.row(old)
	if r.Terminal.Status.State != resource.TermLost || r.Terminal.EndedAt == nil {
		t.Fatalf("after the update the tmux terminal is not lost: %+v", r.Terminal.Status)
	}
	snap, _ := e.m.Snapshot()
	if len(snap.Resources) != 1 || snap.Resources[0].State != "lost" || snap.Resources[0].Label != "in tmux" {
		t.Fatalf("the inventory after the update: %+v", snap.Resources)
	}
	if err := openTerm(e, e.lease(trm(old), "terminal.attach"), trm(old)); resource.CodeOf(err) != resource.ErrNotFound {
		t.Fatalf("attach to the lost terminal: %v", err)
	}
	if got := srv.Must(t, "display-message", "-p", "-t", "="+session+":", "#{pane_pid}"); got != paneBefore {
		t.Fatalf("the shell in tmux did not outlive the update: pane pid %q, was %q", got, paneBefore)
	}
	held := e.createTerminal("in the holder")

	// The rollback: the engine on tmux again, over the state the newer engine left.
	e.terminals = onTmux
	e.restart()
	e.m.Reconcile(context.Background())
	if got := srv.Must(t, "display-message", "-p", "-t", "="+session+":", "#{pane_pid}"); got != paneBefore {
		t.Fatalf("the shell in tmux did not outlive the rollback: pane pid %q, was %q", got, paneBefore)
	}
	if r := e.row(old); r == nil || r.Terminal.Status.State != resource.TermLost {
		t.Fatalf("after the rollback the tmux terminal's record: %+v", r)
	}
	if r := e.row(held); r == nil || r.Terminal.Status.State != resource.TermLost {
		t.Fatalf("after the rollback the holder's terminal's record: %+v", r)
	}
	if n := len(e.m.cfg.Store.Snapshot().Resources); n != 2 {
		t.Fatalf("%d records after the rollback: a session was adopted beside its lost record", n)
	}
}
