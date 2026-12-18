// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package selfupdate

import (
	"context"
	"errors"
	"net"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/lem-app/lem/internal/engine/resources/resource"
)

func userManager(t *testing.T) {
	rt := t.TempDir()
	if err := os.Mkdir(filepath.Join(rt, "systemd"), 0o700); err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("unix", filepath.Join(rt, "systemd", "private"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	t.Setenv("XDG_RUNTIME_DIR", rt)
}

func TestStartLinux(t *testing.T) {
	userManager(t)
	var argv []string
	s := &Starter{Self: "/l/lem", Run: func(_ context.Context, a []string) ([]byte, int, error) { argv = a; return nil, 0, nil }}
	if err := s.Start(context.Background(), "0.2.2"); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(argv[len(argv)-4:], []string{"/l/lem", "update", "--version", "v0.2.2"}) {
		t.Fatalf("argv %q", argv)
	}
	s.Run = func(context.Context, []string) ([]byte, int, error) {
		return []byte("Failed to start transient service unit: Unit lem-update.service already exists."), 1, nil
	}
	var re *resource.Error
	if err := s.Start(context.Background(), "0.2.2"); !errors.As(err, &re) || re.Code != resource.ErrBusy {
		t.Fatalf("an update already running: %v", err)
	}
	t.Setenv("XDG_RUNTIME_DIR", "")
	if err := s.Start(context.Background(), "0.2.2"); err == nil {
		t.Fatal("started without a user manager")
	}
}
