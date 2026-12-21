// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package probe

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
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

var linkRe = regexp.MustCompile(`https://[a-z0-9.-]+/add#k=[A-Za-z0-9_-]{43}`)

// ShownLink waits for the link machine name's lem enroll shows on its terminal, which the
// harness records (e2e/config/machine-engine.sh, interactive).
func (tp Topology) ShownLink(t testing.TB, name string) string {
	t.Helper()
	var link string
	Eventually(t, 2*time.Minute, "the link in "+name+"-enroll.log", func() bool {
		link = linkRe.FindString(tp.Log(name + "-enroll.log"))
		return link != ""
	})
	return link
}

// HandLine gives a line's token to machine name's lem enroll (e2e/config/machine-engine.sh,
// unattended) through the FIFO that exists only while it waits for one; never through a log.
func (tp Topology) HandLine(name, token string, d time.Duration) error {
	fifo := filepath.Join(tp.Logs, name+"-enroll.line")
	deadline := time.Now().Add(d)
	for {
		// Non-blocking: with no reader yet the open fails (ENXIO) instead of hanging.
		f, err := os.OpenFile(fifo, os.O_WRONLY|syscall.O_NONBLOCK, 0)
		if err == nil {
			_, err = fmt.Fprintf(f, "%s\n", token)
			if cerr := f.Close(); err == nil {
				err = cerr
			}
			return err
		}
		if !errors.Is(err, os.ErrNotExist) && !errors.Is(err, syscall.ENXIO) {
			return err
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("machine %s is not waiting for a line", name)
		}
		time.Sleep(250 * time.Millisecond)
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
