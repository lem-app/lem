// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Package holdertest runs a terminal holder inside a test's own process, with real shells
// and the real emulator, for tests outside the resources package that need a manager whose
// terminals are real.
package holdertest

import (
	"context"
	"errors"
	"log"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/internal/hostuser"
	"github.com/lem-app/lem/internal/engine/resources/ptyholder"
	"github.com/lem-app/lem/internal/engine/resources/screen"
)

func init() {
	if !testing.Testing() {
		panic("holdertest is for tests only")
	}
}

var warm sync.Once

// Warm makes and frees one screen, once in a process. The emulator's runtime sets up a
// little state of its own the first time it is used, without a lock: a holder process has
// one pool and never meets that, but a test binary with several holders in it would.
func Warm() {
	warm.Do(func() {
		pool := screen.NewPool(screen.Limits{})
		if s, err := pool.New(80, 24); err == nil {
			_ = s
		}
		pool.Close()
	})
}

// Holder is a running holder and the client to it. It is what resources.Config.Holder asks.
type Holder struct {
	Client *ptyholder.Client

	stop sync.Once
}

// Start runs a holder until the test ends. Its shells are /bin/sh in a home of their own.
func Start(t testing.TB) *Holder {
	t.Helper()
	if !testing.Testing() {
		panic("holdertest is for tests only")
	}
	// Short: a socket's path is limited to about a hundred bytes.
	root, err := os.MkdirTemp("", "lh")
	if err != nil {
		t.Fatal(err)
	}
	home := filepath.Join(root, "home")
	if err := os.Mkdir(home, 0o700); err != nil {
		t.Fatal(err)
	}
	h := &Holder{Client: &ptyholder.Client{Socket: filepath.Join(root, "run", "holder.sock")}}
	Warm()
	ctx, cancel := context.WithCancel(context.Background())
	newScreen, done := ptyholder.Emulator(screen.Limits{})
	served := make(chan error, 1)
	go func() {
		served <- ptyholder.Serve(ctx, ptyholder.Config{Socket: h.Client.Socket, NewScreen: newScreen, Logf: log.Printf,
			Env:  []string{"PATH=" + os.Getenv("PATH"), "PS1=$ ", "ENV=", "GORACE=" + os.Getenv("GORACE")},
			User: hostuser.Account{UID: uint32(os.Getuid()), Home: home, Shell: "/bin/sh"}})
	}()
	t.Cleanup(func() {
		h.stop.Do(func() {
			cancel()
			select {
			case <-served:
			case <-time.After(15 * time.Second):
				t.Error("the holder did not stop")
			}
			if done != nil {
				done()
			}
			_ = os.RemoveAll(root)
		})
	})
	for end := time.Now().Add(10 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		if _, err := h.Client.Hello(context.Background()); err == nil {
			return h
		}
		if time.Now().After(end) {
			t.Fatal("the holder never answered")
		}
	}
}

func (h *Holder) Provider() *ptyholder.Provider {
	return &ptyholder.Provider{Client: h.Client, BootID: func() (string, error) { return "boot-test", nil }}
}

// OnRun is never called: this holder runs once.
func (h *Holder) OnRun(func(ptyholder.Info)) {}

// Lacks is nothing: it is of the release under test, and so is never restarted.
func (h *Holder) Lacks() []string { return nil }

func (h *Holder) Restart(context.Context) error { return errors.New("holdertest: it runs once") }
