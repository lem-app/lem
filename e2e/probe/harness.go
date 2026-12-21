// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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

// scripts/e2e.sh holds the Docker CLI the probe lacks; action is one of its
// whitelisted lines ("restart
// stop
// start <service>"), requested as a file in <logs>/ctl.
func (tp Topology) Ask(t testing.TB, action string, d time.Duration) {
	t.Helper()
	if err := tp.AskErr(action, d); err != nil {
		t.Fatal(err)
	}
}

// AskErr is Ask for a goroutine, which may not stop the test.
func (tp Topology) AskErr(action string, d time.Duration) error {
	dir := filepath.Join(tp.Logs, "ctl")
	if err := os.MkdirAll(dir, 0o777); err != nil {
		return err
	}
	id := ULID()
	req := filepath.Join(dir, id+".req")
	if err := os.WriteFile(req+".tmp", []byte(action+"\n"), 0o666); err != nil {
		return err
	}
	if err := os.Rename(req+".tmp", req); err != nil {
		return err
	}
	done := filepath.Join(dir, id+".done")
	deadline := time.Now().Add(d)
	for {
		if _, err := os.Stat(done); err == nil {
			break
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("timed out after %s waiting for the harness to %s", d, action)
		}
		time.Sleep(250 * time.Millisecond)
	}
	b, _ := os.ReadFile(done)
	if s := strings.TrimSpace(string(b)); s != "ok" {
		return fmt.Errorf("harness: %s: %s", action, s)
	}
	return nil
}

func (tp Topology) Log(name string) string {
	b, _ := os.ReadFile(filepath.Join(tp.Logs, name))
	return string(b)
}

var (
	codeRe = regexp.MustCompile(`and type this code:\s+([BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4})`)
	fpRe   = regexp.MustCompile(`This machine's key fingerprint: ([A-Z2-7]{4}(?:-[A-Z2-7]{4}){4})`)
)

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

// The harness runs `lem enroll` under script(1) with its input from this FIFO.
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

// Must match e2e/testapp's newGen: xorshift32, little-endian words, so Fill takes
// multiples of 4.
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

// n must be a multiple of 4.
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
