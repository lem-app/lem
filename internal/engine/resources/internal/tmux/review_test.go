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
	"os"
	"path/filepath"
	"testing"

	"github.com/lem-app/lem/internal/engine/resources/resource"
)

// X12: absent from a server with the recorded PID but another start time
// (PID reuse) is a different server: lost, not exited.
func TestClassifyStartTimeDistinguishesPIDReuse(t *testing.T) {
	id := newID()
	l := resource.TerminalLocal{InitialPane: "%0", ServerPID: 42, ServerStart: 1000}
	st, _, _ := Classify("", Server{PID: 42, Start: 2000}, nil, map[string]resource.TerminalLocal{id: l}, nil)
	if st[id].State != resource.TermLost {
		t.Fatalf("PID reused by a new server: %+v", st[id])
	}
	st, _, _ = Classify("", Server{PID: 42, Start: 1000}, nil, map[string]resource.TerminalLocal{id: l}, nil)
	if st[id].State != resource.TermExited {
		t.Fatalf("same server: %+v", st[id])
	}
}

// X13: control characters in cwd are refused, in the input and in the
// resolved path.
func TestCwdControlCharacters(t *testing.T) {
	base := t.TempDir()
	nl := filepath.Join(base, "new\nline")
	if err := os.Mkdir(nl, 0o700); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(base, "plain")
	_ = os.Symlink(nl, link)
	for _, in := range []string{nl, link, filepath.Join(base, "tab\tdir")} {
		if _, err := ResolveCwd(in, uint32(os.Getuid()), base); resource.CodeOf(err) != resource.ErrInvalidArgument {
			t.Errorf("cwd %q: %v", in, err)
		}
	}
}
