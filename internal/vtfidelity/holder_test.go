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
	wholes := func(cols, rows uint16) (ptyholder.Screen, error) {
		s, err := emulator(cols, rows)
		if err != nil {
			return nil, err
		}
		return alwaysWhole{s.(inTurns)}, nil
	}
	cfg := ptyholder.Config{Socket: filepath.Join(root, "run", "holder.sock"), NewScreen: wholes,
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

type inTurns interface {
	ptyholder.Screen
	Turn() (done func())
	TryTurn() (done func(), ok bool)
	Composed() []byte
}

// alwaysWhole is the emulator without its ComposedScreen. A holder that has it sends a viewer
// the screen without the scrollback first whenever the last whole snapshot took long to make,
// and the snapshot does not say which of the two it is.
type alwaysWhole struct{ inTurns }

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

	// The holder skips a typist ahead that it finds slow, never for less than 16 KiB.
	const piece = 4 << 10
	dropped := max(0, len(data)-len(want))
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
			for i < to {
				n := min(to, i+piece)
				if _, err := in.Write(data[i:n]); err != nil {
					t.Fatalf("%s: %v", rec.Name, err)
				}
				i = n
				until(t, rec.Name+": the typist to keep up", func() bool {
					mu.Lock()
					defer mu.Unlock()
					return failed != nil || redraw != 1 || astray || len(typed) >= i-dropped-piece
				})
			}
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

// The recordings again through a holder, read by a typist far slower than the program writes
// and given almost no lag, so that it falls behind and is skipped ahead to the screen as it
// stands again and again. At every skip the stream picks up at exactly the snapshot's offset:
// the bytes after one snapshot and before the next are what the emulator handed on from that
// offset, none twice and none missing, and the last ends with the recording. Where a recording
// is not resized, a browser that drew the last snapshot and the bytes after it ends as one sent
// everything, by the comparison TestAttachAnywhere makes.
func TestSkipAheadThroughTheHolder(t *testing.T) {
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
	root, err := os.MkdirTemp("", "lh")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(root) })
	home := filepath.Join(root, "home")
	if err := os.MkdirAll(home, 0o700); err != nil {
		t.Fatal(err)
	}
	shell := filepath.Join(root, "play")
	if err := os.WriteFile(shell, []byte("#!/bin/sh\nstty raw -echo\nexec 3<&0\ncat <&3 >/dev/null &\necho >ready\nexec cat in\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	emulator, done := ptyholder.Emulator(screen.Limits{})
	defer done()
	cfg := ptyholder.Config{Socket: filepath.Join(root, "run", "holder.sock"), NewScreen: emulator,
		Env: []string{"PATH=" + os.Getenv("PATH")}, Limits: ptyholder.Limits{Lag: 1 << 10, ResyncGap: time.Millisecond}}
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
	skips := 0
	for _, rec := range m.Recordings {
		data := corpus[rec.Name]
		ref, _ := attach(t, pool, dir, rec, data, nil)
		want, err := os.ReadFile(ref.Raw)
		if err != nil {
			t.Fatal(err)
		}
		snaps := skipped(t, c, client, home, rec, data, want, ref)
		skips += len(snaps) - 1
		if len(rec.Resizes) > 0 {
			continue
		}
		last := snaps[len(snaps)-1]
		path := filepath.Join(dir, rec.Name+".skip.vt")
		if err := os.WriteFile(path, last.data, 0o600); err != nil {
			t.Fatal(err)
		}
		ref.Snapshots = []snapshot{{At: len(data), From: int(last.offset), Cut: int(last.offset), Path: path}}
		jobs = append(jobs, ref)
	}
	if skips < len(m.Recordings) {
		t.Fatalf("only %d skips across %d recordings: the test shows nothing", skips, len(m.Recordings))
	}
	for i, res := range inXterm(t, node, dir, jobs) {
		t.Run(res.Name, func(t *testing.T) {
			var loose []difference
			for _, d := range res.Diffs {
				if !knownAnywhere(res.Name, d) {
					loose = append(loose, d)
				}
			}
			if len(loose) > 0 {
				t.Errorf("%d differences of no known form after a skip\n%s", len(loose), sample(loose))
			}
			t.Logf("last skip at %d bytes; %d cells compared there, %d after the rest", jobs[i].Snapshots[0].From, res.Cells, res.Continued)
		})
	}
	t.Logf("%d skips across %d recordings", skips, len(m.Recordings))
}

type skip struct {
	offset uint64
	data   []byte
}

// skipped plays a recording into a new terminal of the holder, read slowly by a typist, and
// returns the snapshots it was sent; it fails the test where the stream after one is not the
// emulator's from its offset.
func skipped(t *testing.T, c context.Context, client *ptyholder.Client, home string, rec recording, data, want []byte, ref job) []skip {
	t.Helper()
	cwd := filepath.Join(home, "skip-"+rec.Name)
	if err := os.MkdirAll(cwd, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := exec.Command("mkfifo", filepath.Join(cwd, "in")).Run(); err != nil {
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
		snaps  []skip
		at     uint64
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
				snaps = append(snaps, skip{offset: ev.Offset, data: ev.Data})
				at = ev.Offset
			case ev.Kind == ptyholder.EventOutput:
				end := at + uint64(len(ev.Data))
				if end > uint64(len(want)) || !bytes.Equal(ev.Data, want[at:end]) {
					failed = fmt.Errorf("output after the snapshot at %d is not the emulator's from byte %d", snaps[len(snaps)-1].offset, at)
				}
				at = end
			}
			mu.Unlock()
			if err != nil || failed != nil || ev.Kind == ptyholder.EventExit {
				return
			}
			// Far slower than the program: it falls behind.
			time.Sleep(3 * time.Millisecond)
		}
	}()
	until(t, rec.Name+": the terminal's program to start", func() bool {
		_, err := os.Stat(filepath.Join(cwd, "ready"))
		return err == nil
	})
	in, err := os.OpenFile(filepath.Join(cwd, "in"), os.O_WRONLY, 0)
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
	for i := 0; i < len(data); {
		to := len(data)
		for _, r := range rec.Resizes {
			if r.At > i {
				to = min(to, r.At)
			}
		}
		// In small writes, so that the holder reads it in many pieces and has many places to
		// skip at.
		for p := i; p < to; p += 2 << 10 {
			if _, err := in.Write(data[p:min(to, p+2<<10)]); err != nil {
				t.Fatal(err)
			}
		}
		i = to
		for k, r := range rec.Resizes {
			if r.At == i && i < len(data) {
				at := uint64(ref.Resizes[k].At)
				until(t, fmt.Sprintf("%s: %d bytes of output before the resize", rec.Name, at), func() bool { return status().Output == at })
				resizeTo(t, typist, status, rec.Name, r)
			}
		}
	}
	until(t, rec.Name+": the typist to have come to the end", func() bool {
		mu.Lock()
		defer mu.Unlock()
		return failed != nil || at == uint64(len(want))
	})
	// One sent the screen alone while the program wrote is sent the whole once the program has
	// stopped for a second: the last snapshot is the one after which nothing more comes.
	for n := -1; ; {
		mu.Lock()
		now := len(snaps)
		mu.Unlock()
		if now == n {
			break
		}
		n = now
		time.Sleep(1500 * time.Millisecond)
	}
	mu.Lock()
	defer mu.Unlock()
	if failed != nil || len(snaps) == 0 {
		t.Fatalf("%s: %v (%d snapshots)", rec.Name, failed, len(snaps))
	}
	return snaps
}
