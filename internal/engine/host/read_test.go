// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
)

// The fake's file being read: body, and whether it was closed.
type fakeRead struct {
	r      io.Reader
	size   int64
	once   sync.Once
	done   chan struct{}
	closed atomic.Bool
}

func newFakeRead(body string) *fakeRead {
	return &fakeRead{r: strings.NewReader(body), size: int64(len(body)), done: make(chan struct{})}
}

func (f *fakeRead) Read(p []byte) (int, error) {
	if f.closed.Load() {
		return 0, io.ErrClosedPipe
	}
	return f.r.Read(p)
}

func (f *fakeRead) Close() error {
	f.once.Do(func() {
		f.closed.Store(true)
		close(f.done)
	})
	return nil
}

func (f *fakeRead) Done() <-chan struct{} { return f.done }
func (f *fakeRead) Info() (string, string, int64, bool) {
	return "/home/u/dev/api/src/app.ts", "/home/u", f.size, true
}

var reads sync.Map // *fakeResources → the paths asked

func (r *fakeResources) OpenRead(_ context.Context, l *protocol.ConnectionLease, ref protocol.Ref, path string, _ bool) (FileRead, error) {
	r.mu.Lock()
	r.opens = append(r.opens, openCall{ref: ref, kind: "read"})
	r.mu.Unlock()
	reads.Store(r, path)
	if _, live := l.Grant(); !live {
		return nil, resource.NotFound()
	}
	if path == "secret" {
		return nil, resource.Errorf(resource.ErrPermissionDenied, "no permission to read this file", "")
	}
	return newFakeRead("line one\nline two\n"), nil
}

func readSYN(res, path string) string {
	return fmt.Sprintf(`{"type":"read","resource":%q,"path":%q}`, res, path)
}

// The owner's read: the SYN says what was opened, the bytes follow, then a FIN.
func TestReadStreamOwner(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	offersFiles.Store(h.res, true)
	b := h.establish(browserOpts{res: trmA})
	resp, reset := b.open(1, terminalSYN(trmA))
	if reset != nil {
		t.Fatalf("terminal: %+v", reset)
	}
	var reply synReply
	if err := json.Unmarshal(resp.Payload, &reply); err != nil || !reply.Read {
		t.Fatalf("the owner's terminal SYN reply %q does not offer reads", resp.Payload)
	}
	resp, reset = b.open(3, readSYN(trmA, "src/app.ts"))
	if reset != nil {
		t.Fatalf("read: %+v", reset)
	}
	var head struct {
		Path, Home string
		Size       int64
		Bytes      bool
	}
	if err := json.Unmarshal(resp.Payload, &head); err != nil || head.Path != "/home/u/dev/api/src/app.ts" || head.Size != 18 || !head.Bytes {
		t.Fatalf("the read's SYN reply %q", resp.Payload)
	}
	var got bytes.Buffer
	for {
		f := b.nextOn(3)
		got.Write(f.Payload)
		if f.IsFIN() {
			break
		}
	}
	if got.String() != "line one\nline two\n" {
		t.Fatalf("read %q", got.String())
	}
	if p, _ := reads.Load(h.res); p != "src/app.ts" {
		t.Fatalf("the resource side was asked for %v", p)
	}
	// No permission is said as such, never as a file that is not there.
	if _, reset := b.open(5, readSYN(trmA, "secret")); reset == nil || reset.Code != "permission_denied" {
		t.Fatalf("a file without permission: %+v", reset)
	}
}

// A guest who may type reads nothing: the SYN is refused as for a terminal that does not exist,
// before the resource side is asked, and the terminal's SYN reply does not offer reads.
func TestReadStreamGuestRefused(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{cp: sharingCP})
	offersFiles.Store(h.res, true)
	h.share(protocol.RoleTerminalTypist, time.Hour)
	g := h.establish(browserOpts{res: trmA, permitMut: guestPermit(protocol.ActTerminalAttach)})
	resp, reset := g.open(1, terminalSYN(trmA))
	if reset != nil {
		t.Fatalf("typist control: %+v", reset)
	}
	var reply synReply
	if len(resp.Payload) > 0 && json.Unmarshal(resp.Payload, &reply) != nil || reply.Read {
		t.Fatalf("a guest's terminal SYN reply %q offers reads", resp.Payload)
	}
	before := h.res.openCount()
	if _, reset := g.open(3, readSYN(trmA, "/etc/passwd")); reset == nil || reset.Code != "not_found" || reset.Message != "not found" {
		t.Fatalf("a guest's read SYN: %+v", reset)
	}
	if h.res.openCount() != before {
		t.Fatal("a guest's read SYN reached the resource side")
	}
}

// Members the read SYN does not have, a mode among them, are refused before the resource side.
func TestReadStreamSYNIsStrict(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	b := h.establish(browserOpts{res: trmA})
	before := h.res.openCount()
	for i, syn := range []string{
		fmt.Sprintf(`{"type":"read","resource":%q,"mode":"control","path":"a"}`, trmA),
		fmt.Sprintf(`{"type":"read","resource":%q}`, trmA),
		fmt.Sprintf(`{"type":"read","resource":%q,"path":""}`, trmA),
		fmt.Sprintf(`{"type":"read","resource":%q,"path":1}`, trmA),
		fmt.Sprintf(`{"type":"read","resource":%q,"path":"a","whole":"yes"}`, trmA),
		fmt.Sprintf(`{"type":"read","resource":%q,"path":"a","whole":null}`, trmA),
		fmt.Sprintf(`{"type":"read","resource":%q,"path":"a","into":"here"}`, trmA),
		fmt.Sprintf(`{"type":"read","resource":%q,"path":"a"}`, trmB+"x"),
	} {
		if _, reset := b.open(uint32(2*i+1), syn); reset == nil {
			t.Fatalf("taken: %s", syn)
		}
	}
	if h.res.openCount() != before {
		t.Fatal("a bad SYN reached the resource side")
	}
}

// A stream whose connection holds unsent bytes, as much as the test says.
type heldStream struct {
	*unitStream
	buffered atomic.Uint64
}

func (s *heldStream) BufferedAmount() uint64 { return s.buffered.Load() }

// A download waits while the connection holds more than readBuffered not yet sent, so the
// terminal's output never queues behind it, and goes on once it drains.
func TestReadWaitsForTheConnection(t *testing.T) {
	parallel(t)
	s := &heldStream{unitStream: newUnitStream()}
	s.buffered.Store(readBuffered + 1)
	body := strings.Repeat("x", 100_000)
	go pumpRead(s, newFakeRead(body), readBuffered)
	time.Sleep(200 * time.Millisecond)
	s.mu.Lock()
	n := len(s.dats)
	s.mu.Unlock()
	if n != 0 {
		t.Fatalf("%d pieces written while the connection held more than %d bytes", n, readBuffered)
	}
	s.buffered.Store(0)
	s.wait(t)
	s.mu.Lock()
	defer s.mu.Unlock()
	var got int
	for _, d := range s.dats {
		got += len(d)
	}
	if got != len(body) {
		t.Fatalf("sent %d bytes of %d", got, len(body))
	}
}

// A read ended while it waits (a reset, the connection's end) leaves the pump at once.
func TestReadEndedWhileWaiting(t *testing.T) {
	parallel(t)
	s := &heldStream{unitStream: newUnitStream()}
	s.buffered.Store(readBuffered + 1)
	r := newFakeRead("some bytes")
	left := make(chan struct{})
	go func() {
		pumpRead(s, r, readBuffered)
		close(left)
	}()
	time.Sleep(50 * time.Millisecond)
	_ = r.Close()
	select {
	case <-left:
	case <-time.After(5 * time.Second):
		t.Fatal("the pump still waits for a read that ended")
	}
}
