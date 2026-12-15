// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The holder's command is the engine's to run: not in the usage text, and it refuses a socket
// in a directory that is not the user's alone before it listens.
func TestHolderCommand(t *testing.T) {
	stateHome(t)
	if strings.Contains(usage, holderCommand) {
		t.Error("the usage text names the holder's command")
	}
	if code, _, stderr := lem(t, holderCommand, "a", "b"); code != 2 || !strings.Contains(stderr, "lem pty-holder [SOCKET]") {
		t.Errorf("two arguments: exit %d, %q", code, stderr)
	}
	dir := filepath.Join(t.TempDir(), "run")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	sock := filepath.Join(dir, "holder.sock")
	if code, _, stderr := lem(t, holderCommand, sock); code != 1 || !strings.Contains(stderr, "open to others") {
		t.Errorf("a socket in a directory of mode 0755: exit %d, %q", code, stderr)
	}
	if _, err := os.Lstat(sock); err == nil {
		t.Error("a socket was made in a directory of mode 0755")
	}
}
