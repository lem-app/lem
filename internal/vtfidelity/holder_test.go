// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Not in the benchmark's build, which is the one made with vtw2g: its image
// holds the emulator and its modules alone, and the holder needs more.

//go:build !vtw2g

package vtfidelity

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/ptyholder"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/screen"
)

// The recordings again, and this time through the terminal holder: each is
// played into the PTY of a terminal that a holder made, by a program in it
// that writes what it is given, and where TestFidelity takes a snapshot of
// the emulator a viewer attaches to the holder. What that viewer is sent is
// drawn by xterm.js as the frame draws it and compared, there and after the
// rest of the recording, with a terminal that was sent everything the typist
// was. The three pieces agree when the differences are the ones the emulator
// alone has: the same exceptions, met as often.
func TestFidelityThroughTheHolder(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		if os.Getenv("LEM_REQUIRE_NODE") != "" {
			t.Fatal("node not found and LEM_REQUIRE_NODE is set")
		}
		t.Skip("node not found")
	}
	m, corpus := loadManifest(t)
	pool := screen.NewPool(screen.Limits{})
	defer pool.Close()

	// A socket's path is short: not under the test's own directory.
	root, err := os.MkdirTemp("", "lh")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(root) })
	home := filepath.Join(root, "home")
	if err := os.MkdirAll(home, 0o700); err != nil {
		t.Fatal(err)
	}
	// The terminal's program: the recording, as it comes down a pipe, with
	// the line discipline out of the way in both directions. What the
	// emulator answers the recording's queries with is input nobody wants;
	// it is read so that it cannot fill the PTY.
	shell := filepath.Join(root, "play")
	if err := os.WriteFile(shell, []byte("#!/bin/sh\nstty raw -echo\nexec 3<&0\ncat <&3 >/dev/null &\necho >ready\nexec cat in\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	emulator, done := ptyholder.Emulator(screen.Limits{})
	defer done()
	cfg := ptyholder.Config{Socket: filepath.Join(root, "run", "holder.sock"), NewScreen: emulator,
		Env: []string{"PATH=" + os.Getenv("PATH")}}
	cfg.User.UID, cfg.User.Home, cfg.User.Shell = uint32(os.Getuid()), home, shell
	c, cancel := context.WithCancel(context.Background())
	served := make(chan error, 1)
	go func() { served <- ptyholder.Serve(c, cfg) }()
	defer func() {
		cancel()
		if err := <-served; err != nil {
			t.Errorf("the holder: %v", err)
		}
	}()
	client := &ptyholder.Client{Socket: cfg.Socket}
	until(t, "the holder to answer", func() bool { _, err := client.Hello(c); return err == nil })

	dir := t.TempDir()
	var jobs []job
	sizes := map[string][3]int{}
	for _, rec := range m.Recordings {
		data := corpus[rec.Name]
		stops := append(slices.Clone(rec.Cuts), len(data))
		// What the emulator hands on of the recording, and where it was
		// resized in that: what the holder is to have sent a typist.
		j, _ := attach(t, pool, dir, rec, data, stops)
		want, err := os.ReadFile(j.Raw)
		if err != nil {
			t.Fatal(err)
		}
		j.Snapshots = through(t, c, client, home, dir, rec, data, j, want)
		last, err := os.Stat(j.Snapshots[len(j.Snapshots)-1].Path)
		if err != nil {
			t.Fatal(err)
		}
		jobs = append(jobs, j)
		sizes[rec.Name] = [3]int{len(data), int(last.Size()), len(j.Snapshots)}
	}
	compare(t, node, dir, jobs, sizes)
}

// through plays a recording into a new terminal of the holder and gives the
// snapshots a viewer was sent at each place ref has one. want is what a
// typist there from the start must have been sent by the end.
func through(t *testing.T, c context.Context, client *ptyholder.Client, home, dir string, rec recording, data []byte, ref job, want []byte) []snapshot {
	t.Helper()
	cwd := filepath.Join(home, rec.Name)
	if err := os.MkdirAll(cwd, 0o700); err != nil {
		t.Fatal(err)
	}
	fifo := filepath.Join(cwd, "in")
	if err := exec.Command("mkfifo", fifo).Run(); err != nil {
		t.Fatal(err)
	}
	id := resource.NewID(resource.PrefixTerminal, time.Now())
	if _, _, err := client.Create(c, id, cwd, uint16(rec.Cols), uint16(rec.Rows)); err != nil {
		t.Fatalf("%s: %v", rec.Name, err)
	}
	defer client.Close(c, id)
	typist, err := client.Type(c, id)
	if err != nil {
		t.Fatalf("%s: %v", rec.Name, err)
	}
	defer typist.Close()
	var (
		mu     sync.Mutex
		typed  []byte
		redraw int
		from   uint64
		// The typist was sent output that is not the next of what the
		// emulator hands on: it can no longer come to want.
		astray bool
		failed error
	)
	go func() {
		for {
			ev, err := typist.Next()
			mu.Lock()
			switch {
			case err != nil:
				failed = err
			case ev.Kind == ptyholder.EventSnapshot:
				if redraw++; redraw == 1 {
					from = ev.Offset
				}
			case ev.Kind == ptyholder.EventOutput:
				n := len(typed) + len(ev.Data)
				astray = astray || n > len(want) || !bytes.Equal(want[len(typed):n], ev.Data)
				typed = append(typed, ev.Data...)
			}
			mu.Unlock()
			if err != nil || ev.Kind == ptyholder.EventExit {
				return
			}
		}
	}()
	until(t, rec.Name+": the terminal's program to start", func() bool {
		_, err := os.Stat(filepath.Join(cwd, "ready"))
		return err == nil
	})
	// What the recording prints goes to the typist as output only once its
	// first snapshot is made: printed before that, it would be in the
	// snapshot, and want would never be reached. The program has printed
	// nothing yet, so the snapshot is of nothing.
	until(t, rec.Name+": the typist's first snapshot", func() bool {
		mu.Lock()
		defer mu.Unlock()
		return failed != nil || redraw > 0
	})
	mu.Lock()
	if failed != nil || from != 0 {
		mu.Unlock()
		t.Fatalf("%s: the typist's first snapshot is of %d bytes, before the program printed any (%v)", rec.Name, from, failed)
	}
	mu.Unlock()
	in, err := os.OpenFile(fifo, os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer in.Close()
	status := func() ptyholder.TermInfo {
		_, ti, err := client.Status(c, id)
		if err != nil {
			t.Fatalf("%s: %v", rec.Name, err)
		}
		return ti
	}

	var snaps []snapshot
	i := 0
	for n, s := range ref.Snapshots {
		// To the place of the snapshot, stopping where the recorded
		// terminal was resized: the holder's must have all that came
		// before when it is.
		for i < s.At {
			to := s.At
			for _, r := range rec.Resizes {
				if r.At > i {
					to = min(to, r.At)
				}
			}
			if _, err := in.Write(data[i:to]); err != nil {
				t.Fatalf("%s: %v", rec.Name, err)
			}
			i = to
			for k, r := range rec.Resizes {
				if r.At != i || i == s.At {
					continue
				}
				at := uint64(ref.Resizes[k].At)
				until(t, fmt.Sprintf("%s: %d bytes of output before the resize", rec.Name, at), func() bool { return status().Output == at })
				resizeTo(t, typist, status, rec.Name, r)
			}
		}
		until(t, fmt.Sprintf("%s: %d bytes of output", rec.Name, s.Cut), func() bool { return status().Output == uint64(s.Cut) })
		view, err := client.View(c, id)
		if err != nil {
			t.Fatalf("%s: %v", rec.Name, err)
		}
		ev, err := view.Next()
		view.Close()
		if err != nil || ev.Kind != ptyholder.EventSnapshot || ev.Held {
			t.Fatalf("%s: a viewer after %d bytes is first sent %+v, %v", rec.Name, s.At, ev.Kind, err)
		}
		// The program was idle there: all of it is in the snapshot but,
		// at most, a last character that the next could join.
		if ev.Offset > uint64(s.Cut) || uint64(s.Cut)-ev.Offset > 4 {
			t.Fatalf("%s: idle after %d bytes, and the viewer's snapshot is of %d of the %d sent on", rec.Name, s.At, ev.Offset, s.Cut)
		}
		if bytes.Contains(ev.Data, []byte("]52;")) {
			t.Fatalf("%s: a clipboard string in the viewer's snapshot after %d bytes", rec.Name, s.At)
		}
		path := filepath.Join(dir, fmt.Sprintf("%s.%d.held.vt", rec.Name, n))
		if err := os.WriteFile(path, ev.Data, 0o600); err != nil {
			t.Fatal(err)
		}
		snaps = append(snaps, snapshot{At: s.At, From: int(ev.Offset), Cut: s.Cut, Path: path})
		// A resize recorded at a snapshot's place comes after it.
		for _, r := range rec.Resizes {
			if r.At == i {
				resizeTo(t, typist, status, rec.Name, r)
			}
		}
	}
	// Done as soon as the typist's account can no longer come out right: a
	// second snapshot, or output that is not the next of want, is a failure
	// now, not after a minute.
	until(t, rec.Name+": the typist to have been sent everything", func() bool {
		mu.Lock()
		defer mu.Unlock()
		return failed != nil || redraw != 1 || astray || len(typed) >= len(want)
	})
	mu.Lock()
	defer mu.Unlock()
	if failed != nil || redraw != 1 || !bytes.Equal(typed, want) {
		at := 0
		for at < len(typed) && at < len(want) && typed[at] == want[at] {
			at++
		}
		t.Fatalf("%s: the typist was sent %d bytes and %d snapshots, the first of %d bytes (%v); the emulator hands on %d, and they differ from byte %d", rec.Name, len(typed), redraw, from, failed, len(want), at)
	}
	return snaps
}

func resizeTo(t *testing.T, typist *ptyholder.Typist, status func() ptyholder.TermInfo, name string, r resize) {
	t.Helper()
	if err := typist.Resize(uint16(r.Cols), uint16(r.Rows)); err != nil {
		t.Fatalf("%s: %v", name, err)
	}
	until(t, fmt.Sprintf("%s: the size %dx%d", name, r.Cols, r.Rows), func() bool {
		ti := status()
		return int(ti.Cols) == r.Cols && int(ti.Rows) == r.Rows
	})
}

func until(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for end := time.Now().Add(60 * time.Second); !ok(); time.Sleep(2 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatalf("waited a minute for %s", what)
		}
	}
}
