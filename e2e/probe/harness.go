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

package probe

import (
	"encoding/binary"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

// Ask asks the harness (scripts/e2e.sh, which holds the Docker CLI the
// probe does not) to act on the topology, and waits until it has: action
// is one of the whitelisted lines "restart <service>", "stop <service>",
// "start <service>". The request is a file in <logs>/ctl.
func (tp Topology) Ask(t testing.TB, action string, d time.Duration) {
	t.Helper()
	dir := filepath.Join(tp.Logs, "ctl")
	if err := os.MkdirAll(dir, 0o777); err != nil {
		t.Fatal(err)
	}
	id := ULID()
	req := filepath.Join(dir, id+".req")
	if err := os.WriteFile(req+".tmp", []byte(action+"\n"), 0o666); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(req+".tmp", req); err != nil {
		t.Fatal(err)
	}
	done := filepath.Join(dir, id+".done")
	Eventually(t, d, "the harness to "+action, func() bool { _, err := os.Stat(done); return err == nil })
	b, _ := os.ReadFile(done)
	if s := strings.TrimSpace(string(b)); s != "ok" {
		t.Fatalf("harness: %s: %s", action, s)
	}
}

// Log is one container's log file in the shared volume.
func (tp Topology) Log(name string) string {
	b, _ := os.ReadFile(filepath.Join(tp.Logs, name))
	return string(b)
}

var (
	codeRe = regexp.MustCompile(`and type this code:\s+([BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4})`)
	fpRe   = regexp.MustCompile(`This machine's key fingerprint: ([A-Z2-7]{4}(?:-[A-Z2-7]{4}){4})`)
)

// EnrollCode waits for `lem enroll`'s user code and key fingerprint in a
// log.
func (tp Topology) EnrollCode(t testing.TB, log string) (code, fingerprint string) {
	t.Helper()
	Eventually(t, 2*time.Minute, "the user code in "+log, func() bool {
		s := tp.Log(log)
		c, f := codeRe.FindStringSubmatch(s), fpRe.FindStringSubmatch(s)
		if c == nil || f == nil {
			return false
		}
		code, fingerprint = strings.ReplaceAll(c[1], "-", ""), f[1]
		return true
	})
	return code, fingerprint
}

// Answer writes a line to an interactive `lem enroll`'s terminal (the
// harness runs it under script(1) with its input from this FIFO).
func (tp Topology) Answer(t testing.TB, fifo, line string) {
	t.Helper()
	f, err := os.OpenFile(filepath.Join(tp.Logs, fifo), os.O_WRONLY, 0)
	if err != nil {
		t.Fatalf("answer fifo: %v", err)
	}
	defer f.Close()
	if _, err := fmt.Fprintf(f, "%s\n", line); err != nil {
		t.Fatal(err)
	}
}

// Gen is the test app's byte generator (e2e/testapp, newGen): xorshift32,
// one little-endian word per step. Fill must be given multiples of 4.
type Gen struct{ x uint32 }

func NewGen(seed uint32) *Gen { return &Gen{x: seed} }

func (g *Gen) Fill(b []byte) {
	for i := 0; i+4 <= len(b); i += 4 {
		g.x ^= g.x << 13
		g.x ^= g.x >> 17
		g.x ^= g.x << 5
		binary.LittleEndian.PutUint32(b[i:], g.x)
	}
}

// GenReader is n bytes of the generator (n a multiple of 4).
type GenReader struct {
	g    *Gen
	left int64
}

func NewGenReader(seed uint32, n int64) *GenReader { return &GenReader{g: NewGen(seed), left: n} }

func (r *GenReader) Read(p []byte) (int, error) {
	if r.left <= 0 {
		return 0, io.EOF
	}
	n := len(p) &^ 3
	if int64(n) > r.left {
		n = int(r.left)
	}
	r.g.Fill(p[:n])
	r.left -= int64(n)
	return n, nil
}
