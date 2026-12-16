// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"bytes"
	"encoding/base64"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/creack/pty"
	"golang.org/x/sys/unix"
)

// ready takes what a terminal has to give and no more than it was given room for, in order,
// and returns at once from a terminal that has nothing: the reader calls it after a short
// read, and a key's echo must not wait there for output that is not coming.
func TestReadyTakesWhatWaitsAndWaitsForNothing(t *testing.T) {
	master, slave, err := pty.Open()
	if err != nil {
		t.Fatal(err)
	}
	defer master.Close()
	defer slave.Close()
	rc, err := master.SyscallConn()
	if err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 16<<10)
	idle := make(chan int, 1)
	go func() { idle <- ready(rc, buf) }()
	select {
	case n := <-idle:
		if n != 0 {
			t.Fatalf("%d bytes from a terminal nothing was written to", n)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("ready waited on a terminal that had nothing to give")
	}

	// More than the kernel hands over in one read, written from the side: where a terminal
	// holds little, the write goes on as the output is taken.
	want := bytes.Repeat([]byte("0123456789abcdef"), 10000/16)
	go func() { _, _ = slave.Write(want) }()
	var got []byte
	const room = 1000
	waitFor(t, "the terminal's output", func() bool {
		n := ready(rc, buf[:room])
		if n > room {
			t.Fatalf("%d bytes read into room for %d", n, room)
		}
		got = append(got, buf[:n]...)
		return len(got) >= len(want)
	})
	if !bytes.Equal(got, want) {
		t.Errorf("%d bytes were read of the %d written, or not in their order", len(got), len(want))
	}
}

// What ready puts together, and where it stops, on a file whose every read gives exactly what
// one write wrote, as a terminal's does when its program writes short lines and the reader
// keeps up: short reads are put together, no more of them than readsMax, and a read of
// output in bulk is the last.
func TestReadyPutsShortReadsTogether(t *testing.T) {
	if !runtimeIsLinux {
		t.Skip("how much a socket pair holds unread is known on Linux")
	}
	fds, err := unix.Socketpair(unix.AF_UNIX, unix.SOCK_DGRAM, 0)
	if err != nil {
		t.Fatal(err)
	}
	near, far := os.NewFile(uintptr(fds[0]), "near"), os.NewFile(uintptr(fds[1]), "far")
	defer near.Close()
	defer far.Close()
	rc, err := far.SyscallConn()
	if err != nil {
		t.Fatal(err)
	}
	send := func(p []byte) {
		t.Helper()
		if err := unix.Send(fds[0], p, 0); err != nil {
			t.Fatal(err)
		}
	}
	buf := make([]byte, readChunk)

	var lines []byte
	for i := range 20 {
		line := fmt.Appendf(nil, "line %d\r\n", i)
		send(line)
		lines = append(lines, line...)
	}
	if n := ready(rc, buf); !bytes.Equal(buf[:n], lines) {
		t.Errorf("twenty short lines that waited were read as %q", buf[:n])
	}
	if n := ready(rc, buf); n != 0 {
		t.Errorf("%d bytes more after everything was read", n)
	}

	for range readsMax + 10 {
		send([]byte("y\n"))
	}
	if n := ready(rc, buf); n != 2*readsMax {
		t.Errorf("%d bytes of lines without end were read at once, %d reads of 2 are the most", n, readsMax)
	}
	if n := ready(rc, buf); n != 2*10 {
		t.Errorf("%d bytes were left after the most reads, of 20", n)
	}

	bulk := bytes.Repeat([]byte("b"), readBulk)
	send([]byte("before "))
	send(bulk)
	send([]byte("after"))
	if n := ready(rc, buf); n != len("before ")+len(bulk) || !bytes.HasPrefix(buf[:n], []byte("before b")) {
		t.Errorf("%d bytes were read up to and with a read of output in bulk, of %d", n, len("before ")+len(bulk))
	}
	if n := ready(rc, buf); string(buf[:n]) != "after" {
		t.Errorf("after the read in bulk: %q", buf[:n])
	}
}

// watched is the stand-in that keeps the size of everything it is written, and takes nothing
// while a test holds it.
type watched struct {
	*standIn
	mu    sync.Mutex
	sizes []int
	hold  chan struct{}
}

func (w *watched) Write(p []byte) ([]byte, uint64) {
	w.mu.Lock()
	hold := w.hold
	w.mu.Unlock()
	if hold != nil {
		<-hold
	}
	w.mu.Lock()
	w.sizes = append(w.sizes, len(p))
	w.mu.Unlock()
	return w.standIn.Write(p)
}

func (w *watched) held(hold chan struct{}) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.hold = hold
}

func (w *watched) largest() int {
	w.mu.Lock()
	defer w.mu.Unlock()
	return slices.Max(w.sizes)
}

func watchedHolder(t *testing.T, lim Limits) (*holderProc, *watched) {
	w := &watched{standIn: newStandIn(80, 24)}
	h, _ := serveHere(t, func(cfg *Config) {
		cfg.Limits = lim
		cfg.NewScreen = func(uint16, uint16) (Screen, error) { return w, nil }
	})
	return h, w
}

// The reader puts short lines that keep coming together for the screen, and gives it the first
// output after a rest, which a key's echo is, as it came, with nothing asked of the terminal.
func TestReaderPutsALineFloodTogetherAndALoneEchoNot(t *testing.T) {
	if !runtimeIsLinux {
		t.Skip("how much a socket pair holds unread is known on Linux")
	}
	fds, err := unix.Socketpair(unix.AF_UNIX, unix.SOCK_DGRAM, 0)
	if err != nil {
		t.Fatal(err)
	}
	if err := unix.SetNonblock(fds[0], true); err != nil {
		t.Fatal(err)
	}
	near, far := os.NewFile(uintptr(fds[0]), "near"), os.NewFile(uintptr(fds[1]), "far")
	defer far.Close()
	const lines = 100
	for range lines {
		if err := unix.Send(fds[1], []byte("y\r\n"), 0); err != nil {
			t.Fatal(err)
		}
	}
	w := &watched{standIn: newStandIn(80, 24)}
	tm := &term{srv: &Server{lim: Limits{}.withDefaults()}, pty: near, scr: w, subs: map[*sub]struct{}{}, readDone: make(chan struct{})}
	go tm.read()
	waitFor(t, "the screen to have every line", func() bool { tm.mu.Lock(); defer tm.mu.Unlock(); return tm.total == 3*lines })
	_ = near.Close()
	<-tm.readDone
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.sizes[0] != 3 {
		t.Errorf("the first output after a rest was given to the screen as %d bytes, it came as 3", w.sizes[0])
	}
	// Not two exactly: a reader kept off its CPU for a while takes the next for a first one.
	if len(w.sizes) > lines/4 {
		t.Errorf("%d lines that waited were given to the screen in %d calls", lines, len(w.sizes))
	}
}

// Output that waited in the terminal while the reader was busy, more of it than a batch, is
// given to the screen a batch at the most at a time, and the subscribers are sent every byte
// of it once, in order, whether they were there before it or came after.
func TestOutputThatWaitedArrivesOnceAndInOrder(t *testing.T) {
	h, w := watchedHolder(t, Limits{})
	id := termID()
	h.create(id)
	ty, f := h.typist(id)
	run(t, ty, f, `echo up$((1))`, "up1")
	hold := make(chan struct{})
	w.held(hold)
	// A line a write: the program's writes are short, as a build's or a listing's are.
	written := filepath.Join(h.root, "home", "written")
	const lines = 3000
	if err := ty.Input(fmt.Appendf(nil, "i=0; while [ $i -lt %d ]; do echo 0123456789abcdef; i=$((i+1)); done; touch %s; echo done$((1))\n", lines, written)); err != nil {
		t.Fatal(err)
	}
	// Where the terminal holds all of it, the program is done before the reader goes on.
	for end := time.Now().Add(10 * time.Second); time.Now().Before(end); time.Sleep(10 * time.Millisecond) {
		if _, err := os.Stat(written); err == nil {
			break
		}
	}
	w.held(nil)
	close(hold)
	waitFor(t, "the program's last line", func() bool { return f.saw("done1") })
	total := h.settled(id, lines*18, f)
	fresh := h.viewer(id)
	h.settled(id, total, fresh)
	_, want := fresh.state()
	if c, hsh := f.state(); c != total || hsh != want || f.snapshots() != 1 || f.failed() != nil {
		t.Errorf("the typist has %d of %d bytes, hash %x for %x, %d snapshots (%v)", c, total, hsh, want, f.snapshots(), f.failed())
	}
	if most := w.largest(); most > (Limits{}).withDefaults().batch() {
		t.Errorf("the screen was given %d bytes at once, more than a batch", most)
	}
}

// What the reader takes at once never passes the room it was let on with. The reader goes on
// while half a queue waits for the typist; were one batch more than the other half, a typist
// that only reads slowly would be taken for one that fell behind, its queue dropped and the
// reader held for a snapshot, again and again, where the pause was meant to hold the program.
func TestBatchFitsWhereTheReaderIsLetOn(t *testing.T) {
	for _, q := range []int64{64, 4 << 10, 32 << 10, 64 << 10, 1 << 20, 64 << 20} {
		if b := (Limits{SubQueue: q}).batch(); b < 1 || b > readChunk || int64(b)+5 > q/2 {
			t.Errorf("with a queue of %d bytes a batch is %d", q, b)
		}
	}
	lim := Limits{SubQueue: 32 << 10, Pause: 200 * time.Millisecond}
	h, w := watchedHolder(t, lim)
	id := termID()
	h.create(id)
	ty, err := h.c.Type(ctx(t), id)
	if err != nil {
		t.Fatal(err)
	}
	defer ty.Close()
	fast := h.viewer(id)
	want := flood(t, ty, 30000)
	var count, hash uint64
	snaps := 0
	next := func(rest time.Duration) {
		ev, err := ty.Next()
		if err != nil {
			t.Fatal(err)
		}
		switch ev.Kind {
		case EventSnapshot:
			count, hash, _ = snapAccount(ev.Data)
			snaps++
		case EventOutput:
			count += uint64(len(ev.Data))
			hash = fnv(hash, ev.Data)
			time.Sleep(rest)
		}
	}
	for count < want {
		next(2 * time.Millisecond)
	}
	st, err := h.c.Stats(ctx(t))
	if err != nil {
		t.Fatal(err)
	}
	if snaps != 1 || st.Resyncs != 0 {
		t.Errorf("a typist that read slowly was sent %d snapshots: %+v", snaps, st)
	}
	if st.Pauses == 0 {
		t.Errorf("the reader never waited for the slow typist: %+v", st)
	}
	if most := w.largest(); most > lim.batch() {
		t.Errorf("the screen was given %d bytes at once; a batch is %d with a queue of %d", most, lim.batch(), lim.SubQueue)
	}
	total := h.settled(id, want, fast)
	for count < total {
		next(0)
	}
	if fc, fh := fast.state(); count != fc || hash != fh {
		t.Errorf("the slow typist has %d bytes with hash %x, the fast viewer %d with %x", count, hash, fc, fh)
	}
}

// Frames that waited while a subscriber's connection took nothing go out together, each whole,
// in the order they were queued, with a copy and a size where they were among the output; and
// what was counted as waiting for the subscriber is given back as it is written.
func TestWaitingFramesGoOutTogetherWholeAndInOrder(t *testing.T) {
	fds, err := unix.Socketpair(unix.AF_UNIX, unix.SOCK_STREAM, 0)
	if err != nil {
		t.Fatal(err)
	}
	end := func(fd int) net.Conn {
		f := os.NewFile(uintptr(fd), "pair")
		defer f.Close()
		c, err := net.FileConn(f)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = c.Close() })
		return c
	}
	near, far := end(fds[0]), end(fds[1])
	// A connection that holds little: a write of more than a few KiB waits for the reader.
	_ = near.(*net.UnixConn).SetWriteBuffer(4 << 10)
	_ = far.(*net.UnixConn).SetReadBuffer(4 << 10)

	srv := &Server{lim: Limits{}.withDefaults()}
	tm := &term{srv: srv, subs: map[*sub]struct{}{}}
	s := &sub{t: tm, conn: near, wake: make(chan struct{}, 1)}
	tm.subs[s] = struct{}{}
	done := make(chan struct{})
	go func() { defer close(done); s.run() }()
	state := func() (queued, writing int64) {
		tm.mu.Lock()
		defer tm.mu.Unlock()
		return s.queued, s.writing
	}
	offer := func(fs ...[]byte) (n int64) {
		tm.mu.Lock()
		defer tm.mu.Unlock()
		for _, f := range fs {
			tm.offer(s, f)
			n += int64(len(f))
		}
		return n
	}

	first := frame(msgOutput, bytes.Repeat([]byte("A"), 200<<10))
	offer(first)
	waitFor(t, "the first frame to be on its way", func() bool { _, w := state(); return w == int64(len(first)) })
	// Behind it: frames that fit one write together, one that is more than a write by
	// itself, and a few after that.
	var together, after [][]byte
	for i := range 40 {
		together = append(together, frame(msgOutput, bytes.Repeat([]byte{'a' + byte(i%26)}, 1024)))
		switch i {
		case 10:
			together = append(together, frame(msgCopy, []byte("a copy among the output")))
		case 20:
			together = append(together, jsonFrame(msgSize, sizeMsg{Cols: 100, Rows: 30}))
		}
	}
	large := frame(msgOutput, bytes.Repeat([]byte("L"), 100<<10))
	for i := range 5 {
		after = append(after, frame(msgOutput, fmt.Appendf(nil, "line %d\r\n", i)))
	}
	batch := offer(together...)
	rest := offer(large) + offer(after...)
	if batch > writeBatch || batch+int64(len(large)) <= writeBatch {
		t.Fatalf("the frames meant for one write are %d bytes, a write is %d", batch, writeBatch)
	}
	if q, _ := state(); q != batch+rest {
		t.Fatalf("%d bytes wait behind the first frame, %d were queued", q, batch+rest)
	}
	if used := srv.used.Load(); used != int64(len(first))+batch+rest {
		t.Fatalf("the holder counts %d bytes waiting, %d are", used, int64(len(first))+batch+rest)
	}

	got := make([]byte, len(first))
	if _, err := io.ReadFull(far, got); err != nil || !bytes.Equal(got, first) {
		t.Fatalf("the first frame: %v", err)
	}
	// The connection holds less than they are, so the write of them is still on its way: all
	// of them are in it, and nothing that would make it longer than a write may be.
	waitFor(t, "the frames that fit one write to be in one", func() bool { _, w := state(); return w != 0 })
	if q, w := state(); w != batch || q != rest {
		t.Errorf("%d bytes are being written and %d wait; %d fit one write and %d come after", w, q, batch, rest)
	}
	want := slices.Concat(together, [][]byte{large}, after)
	for i, f := range want {
		_ = far.SetReadDeadline(time.Now().Add(10 * time.Second))
		typ, body, err := readFrame(far)
		if err != nil {
			t.Fatalf("frame %d of %d: %v", i, len(want), err)
		}
		if typ != f[0] || !bytes.Equal(body, f[5:]) {
			t.Fatalf("frame %d of %d: type %d with %d bytes, queued as type %d with %d", i, len(want), typ, len(body), f[0], len(f)-5)
		}
	}
	// More short frames than one write takes, as a program's short lines make: all of them
	// arrive all the same.
	var short [][]byte
	for i := range 3 * writeFrames {
		short = append(short, frame(msgOutput, fmt.Appendf(nil, "%d\r\n", i)))
	}
	offer(short...)
	for i, f := range short {
		_ = far.SetReadDeadline(time.Now().Add(10 * time.Second))
		typ, body, err := readFrame(far)
		if err != nil || typ != msgOutput || !bytes.Equal(body, f[5:]) {
			t.Fatalf("short frame %d of %d: type %d, %q, %v", i, len(short), typ, body, err)
		}
	}
	waitFor(t, "the account of what waited to be settled", func() bool {
		q, w := state()
		return q == 0 && w == 0 && srv.used.Load() == 0
	})
	tm.mu.Lock()
	if tm.queued != 0 {
		t.Errorf("the terminal counts %d bytes waiting with nothing queued", tm.queued)
	}
	s.last = true
	s.poke()
	tm.mu.Unlock()
	<-done
}

// The pin, for output that the reader takes together, of the control that a program's own
// clipboard string reaches no subscriber. The planted attack: clipboard strings one after
// another through more output than one batch holds, written at once, so that the ends of
// the kernel's reads and of the reader's batches fall inside them wherever they fall. The
// control: no subscriber is sent one, and every byte around them arrives, in order.
func TestProgramClipboardStringsInOutputReadTogether(t *testing.T) {
	h := realHolder(t, nil)
	id := termID()
	h.create(id)
	ty, f := h.typist(id)
	typist := tapOf(t, h.cfg.Socket, roleType, id)
	viewer := tapOf(t, h.cfg.Socket, roleView, id)
	waitFor(t, "the taps' snapshots", func() bool { return typist.count(msgSnap) == 1 && viewer.count(msgSnap) == 1 })

	const text = "clipCANARY of the program"
	payload := base64.StdEncoding.EncodeToString([]byte(text))
	var burst, around bytes.Buffer
	for i := range 2000 {
		fmt.Fprintf(&burst, "<%05d>\x1b]52;c;%s\x07", i, payload)
		// What is handed on of a clipboard string: its first byte, and the byte that ends a
		// sequence with nothing done.
		fmt.Fprintf(&around, "<%05d>\x1b\x18", i)
	}
	if burst.Len() < 3*readChunk {
		t.Fatalf("the burst is %d bytes, less than three batches", burst.Len())
	}
	file := filepath.Join(h.root, "home", "burst")
	if err := os.WriteFile(file, burst.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	run(t, ty, f, h.script("burst.sh", "cat "+file+"\necho; echo end$((1))\n"), "end1")
	h.settled(id, uint64(around.Len()), f)
	waitFor(t, "the taps to have the output", func() bool {
		return bytes.Contains(typist.of(msgOutput), []byte("end1")) && bytes.Contains(viewer.of(msgOutput), []byte("end1"))
	})
	for name, s := range map[string]*tap{"the typist": typist, "a viewer": viewer} {
		sent := s.of(msgSnap, msgSnapData, msgOutput)
		for _, bad := range []string{payload, "52;c;", text} {
			if i := bytes.Index(sent, []byte(bad)); i >= 0 {
				t.Errorf("%s was sent the program's clipboard string (%q): ...%q...", name, bad, sent[max(0, i-40):min(len(sent), i+60)])
			}
		}
		if !bytes.Contains(sent, around.Bytes()) {
			t.Errorf("%s was not sent all of the output around the clipboard strings, in order: %d of %d marks",
				name, strings.Count(string(sent), "<"), 2000)
		}
	}
	if n := typist.count(msgCopy); n < 1 || string(typist.of(msgCopy)) != strings.Repeat(text, n) {
		t.Errorf("the typist was told of %d copies: %q", n, typist.of(msgCopy))
	}
	if viewer.count(msgCopy) != 0 {
		t.Errorf("a viewer was told of the program's copy %d times", viewer.count(msgCopy))
	}
}
