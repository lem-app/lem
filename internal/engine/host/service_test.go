// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"net"
	"net/netip"
	"os"
	"slices"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/bytestream"
	"github.com/lem-app/lem/internal/engine/dial"
	swsp "github.com/lem-app/lem/internal/engine/protocol"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/engine/session"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func (r *fakeResources) OpenServiceStream(ctx context.Context, l *protocol.ConnectionLease, ref protocol.Ref) (ServiceStream, error) {
	if r.access.Load() == nil {
		return nil, resource.NotFound()
	}
	return FromManager(r.access.Load()).OpenServiceStream(ctx, l, ref)
}

func tcpSYN(service string) string { return fmt.Sprintf(`{"type":"tcp","resource":%q}`, service) }

// serves is a program of this user that listens on this machine and gives each connection to talk.
func serves(t *testing.T, talk func(*net.TCPConn)) netip.AddrPort {
	t.Helper()
	return servesBy(t, net.ListenConfig{}, talk)
}

// ethernet listens for segments of the size a network has. With loopback's of 64 KiB the kernel gives each
// connection megabytes of buffer, all of which a flood has to fill before any of it waits in the engine.
var ethernet = net.ListenConfig{Control: func(_, _ string, c syscall.RawConn) (err error) {
	if e := c.Control(func(fd uintptr) {
		err = syscall.SetsockoptInt(int(fd), syscall.IPPROTO_TCP, syscall.TCP_MAXSEG, 1460)
	}); e != nil {
		return e
	}
	return err
}}

func servesBy(t *testing.T, lc net.ListenConfig, talk func(*net.TCPConn)) netip.AddrPort {
	t.Helper()
	l, err := lc.Listen(t.Context(), "tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = l.Close() })
	go func() {
		for {
			c, err := l.(*net.TCPListener).AcceptTCP()
			if err != nil {
				return
			}
			go func() { defer c.Close(); talk(c) }()
		}
	}()
	return l.Addr().(*net.TCPAddr).AddrPort()
}

func echoes(c *net.TCPConn) { _, _ = io.Copy(c, c) }

// servedTo is a machine with a service that talks as talk says, and the device that has access to it.
func servedTo(t *testing.T, talk func(*net.TCPConn)) (*harness, device) {
	t.Helper()
	h, d := newHarness(t, harnessOpts{access: true}), newDevice(t)
	h.barrier()
	h.serviceIs(svcA, serves(t, talk))
	h.gives(d, linkID, svcA)
	return h, d
}

// serviceIs has the owner's record of service id say at, held by the user of this test.
func (h *harness) serviceIs(id string, at netip.AddrPort) {
	h.t.Helper()
	h.serviceHeldBy(id, at, uint32(os.Getuid()))
}

func (h *harness) serviceHeldBy(id string, at netip.AddrPort, uid uint32) {
	h.t.Helper()
	h.res.mu.Lock()
	store := h.res.store
	h.res.mu.Unlock()
	if err := store.Update(func(st *state.State) error {
		s := st.Resources[st.Find(id)].Service
		s.Spec.Upstream.Addr, s.Pin = at, resource.ListenerPin{UID: uid}
		return nil
	}); err != nil {
		h.t.Fatal(err)
	}
}

// reachedOnly is two machines, the one with access to a service of the other that talks as talk says.
func reachedOnly(t *testing.T, talk func(*net.TCPConn)) *twoMachines {
	t.Helper()
	m := newTwoMachines(t, false, harnessOpts{})
	m.far.serviceIs(svcFar, serves(t, talk))
	m.does(m.set(aLinkID, "postgres", 0, m.hour()))
	return m
}

func (m *twoMachines) stream() *dial.Stream {
	m.t.Helper()
	st, err := m.opens()
	if err != nil {
		m.t.Fatal(err)
	}
	return st
}

// inTime is what f comes to, which may take no longer than anything else here.
func inTime[T any](t *testing.T, what string, f func() T) T {
	t.Helper()
	got := make(chan T, 1)
	go func() { got <- f() }()
	select {
	case v := <-got:
		return v
	case <-time.After(4 * waitLong):
		t.Fatalf("%s: nothing in %s", what, 4*waitLong)
		panic("unreachable")
	}
}

func someBytes(n int) []byte {
	b := make([]byte, n)
	_, _ = rand.NewChaCha8([32]byte{1}).Read(b)
	return b
}

func TestAServicesBytesGoBothWaysAndEachWayEndsByItself(t *testing.T) {
	parallel(t)
	up, down := someBytes(5<<20+7), someBytes(3<<20+11)
	t.Run("the asking side first", func(t *testing.T) {
		m := reachedOnly(t, func(c *net.TCPConn) {
			got, err := io.ReadAll(c)
			if err != nil {
				return
			}
			sum := sha256.Sum256(got)
			_, _ = c.Write(append(sum[:], down...))
		})
		st := m.stream()
		go func() {
			if _, err := st.Write(up); err != nil {
				t.Error(err)
			}
			if err := st.CloseWrite(); err != nil {
				t.Error(err)
			}
		}()
		got := inTime(t, "the answer", func() []byte { b, err := io.ReadAll(st); return append(b, fmt.Sprint(err)...) })
		sum := sha256.Sum256(up)
		if want := slices.Concat(sum[:], down, []byte("<nil>")); !bytes.Equal(got, want) {
			t.Errorf("%d bytes back, want %d", len(got), len(want))
		}
	})
	t.Run("the service first", func(t *testing.T) {
		heard := make(chan string, 1)
		m := reachedOnly(t, func(c *net.TCPConn) {
			_, _ = c.Write(down)
			_ = c.CloseWrite()
			b, err := io.ReadAll(c)
			heard <- fmt.Sprint(string(b), err)
		})
		st := m.stream()
		if got := inTime(t, "all it says", func() []byte { b, _ := io.ReadAll(st); return b }); !bytes.Equal(got, down) {
			t.Fatalf("%d bytes, want %d", len(got), len(down))
		}
		if _, err := st.Write([]byte("bye")); err != nil {
			t.Fatal(err)
		}
		_ = st.CloseWrite()
		if got := inTime(t, "the last word", func() string { return <-heard }); got != "bye<nil>" {
			t.Errorf("the service heard %q", got)
		}
		waitFor(t, func() bool { n, _ := m.far.engine.machines.Held(); return n == 0 }, "the stream's place back")
	})
}

// What was cut off must not look whole: a dump of half a database is no dump.
func TestAStreamCutOffDoesNotPassForAWholeOne(t *testing.T) {
	parallel(t)
	for name, c := range map[string]struct {
		cut  func(*twoMachines, *dial.Stream)
		want bool // the service takes it for whole
	}{
		"closed":             {func(_ *twoMachines, st *dial.Stream) { _ = st.Close() }, false},
		"the connection too": {func(m *twoMachines, _ *dial.Stream) { m.stop() }, false},
		"ended":              {func(_ *twoMachines, st *dial.Stream) { _ = st.CloseWrite() }, true},
	} {
		t.Run(name, func(t *testing.T) {
			heard, over := make(chan struct{}), make(chan error, 1)
			m := reachedOnly(t, func(c *net.TCPConn) {
				_, _ = io.ReadFull(c, make([]byte, 4))
				close(heard)
				_, err := io.ReadAll(c)
				over <- err
			})
			st := m.stream()
			if _, err := st.Write([]byte("half")); err != nil {
				t.Fatal(err)
			}
			inTime(t, "the first of it", func() bool { <-heard; return true })
			c.cut(m, st)
			err := inTime(t, "the end at the service", func() error { return <-over })
			if whole := err == nil; whole != c.want || !whole && !errors.Is(err, syscall.ECONNRESET) {
				t.Errorf("the service: %v", err)
			}
		})
	}
	t.Run("by the service", func(t *testing.T) {
		m := reachedOnly(t, func(c *net.TCPConn) {
			_, _ = c.Write([]byte("half"))
			_, _ = c.Read(make([]byte, 1))
			_ = c.SetLinger(0)
		})
		st := m.stream()
		if _, err := io.ReadFull(st, make([]byte, 4)); err != nil {
			t.Fatal(err)
		}
		_, _ = st.Write([]byte("!"))
		_, err := st.Read(make([]byte, 1))
		if reset := (*dial.ResetError)(nil); !errors.As(err, &reset) || reset.Code != "unavailable" || reset.Message != "unavailable" {
			t.Errorf("%v", err)
		}
	})
}

// Bytes are what is bounded, however small the pieces.
func TestSmallWritesWaitForAServiceThatHasStoppedReading(t *testing.T) {
	parallel(t)
	const piece, pieces = 1448, 16 << 10
	reads, got := make(chan struct{}), make(chan [32]byte, 1)
	m := reachedOnly(t, func(c *net.TCPConn) {
		<-reads
		all := sha256.New()
		_, _ = io.Copy(all, c)
		got <- [32]byte(all.Sum(nil))
	})
	st := m.stream()
	all := someBytes(piece * pieces)
	var wrote atomic.Int64
	done := make(chan error, 1)
	go func() {
		for p := range slices.Chunk(all, piece) {
			if _, err := st.Write(p); err != nil {
				done <- err
				return
			}
			wrote.Add(piece)
		}
		done <- st.CloseWrite()
	}()
	stuck := func() bool {
		before := wrote.Load()
		time.Sleep(300 * time.Millisecond) // wait-ok: nothing is to happen
		return before > swsp.InitialStreamWindow && wrote.Load() == before
	}
	for deadline := time.Now().Add(waitLong); !stuck(); {
		if time.Now().After(deadline) {
			t.Fatalf("%d bytes written and it still goes on", wrote.Load())
		}
	}
	select {
	case err := <-done:
		t.Fatalf("ended after %d bytes: %v", wrote.Load(), err)
	default:
	}
	close(reads)
	if err := inTime(t, "the last write", func() error { return <-done }); err != nil {
		t.Fatalf("after %d bytes: %v", wrote.Load(), err)
	}
	if sum := inTime(t, "all of it at the service", func() [32]byte { return <-got }); sum != sha256.Sum256(all) {
		t.Error("something else arrived")
	}
}

func TestAServiceThatIsNotThereIsRefusedInFixedWords(t *testing.T) {
	parallel(t)
	m := newTwoMachines(t, false, harnessOpts{})
	m.does(m.set(aLinkID, "postgres", 0, m.hour()))
	at := serves(t, func(c *net.TCPConn) { t.Error("another user's program was reached"); _ = c.Close() })
	closed, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	_ = closed.Close()
	refused := func(code, message string) {
		t.Helper()
		_, err := m.opens()
		if reset := (*dial.ResetError)(nil); !errors.As(err, &reset) || *reset != (dial.ResetError{Code: code, Message: message}) {
			t.Errorf("%v %+v, want %s", err, reset, code)
		}
	}
	m.far.serviceIs(svcFar, closed.Addr().(*net.TCPAddr).AddrPort())
	refused("unavailable", "unavailable")
	m.far.serviceHeldBy(svcFar, at, uint32(os.Getuid())+1)
	refused("foreign_listener", "foreign listener")
}

func TestAMachineOpensTheServiceItHasAccessToAndNothingElse(t *testing.T) {
	parallel(t)
	h, d := servedTo(t, echoes)
	var reached atomic.Int32
	other := serves(t, func(*net.TCPConn) { reached.Add(1) })
	if err := h.res.store.Update(func(st *state.State) error {
		st.Resources = append(st.Resources, serviceRow(svcFar, "ssh"))
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	h.serviceIs(svcFar, other)
	b := h.establish(d.asks(linkID))
	hc := h.engine.conn(b.cid)

	port := fmt.Sprint(other.Port())
	streams := everyStream()
	for name, syn := range everyStream() {
		for _, id := range []string{trmA, trmB, appA, testMachine} {
			if strings.Contains(syn, id) && !strings.Contains(syn, `"tcp"`) {
				streams[name+", on the service"] = strings.ReplaceAll(syn, id, svcA)
			}
		}
	}
	for name, more := range map[string]string{"a mode": `"mode":"control"`, "an empty mode": `"mode":""`, "a host": `"host":"127.0.0.1"`,
		"a port": `"port":` + port, "both": `"host":"localhost","port":` + port, "a word unknown here": `"x":1`,
		"the service twice": `"Resource":"` + svcFar + `"`} {
		streams["tcp with "+name] = fmt.Sprintf(`{"type":"tcp","resource":%q,%s}`, svcA, more)
	}
	streams["tcp to a service it has no access to"] = tcpSYN(svcFar)
	streams["tcp to an address"] = tcpSYN("127.0.0.1:" + port)
	streams["the service"] = tcpSYN(svcA)
	if got := hc.given(t, streams); !slices.Equal(got, []string{"the service"}) {
		t.Errorf("a machine is given %q", got)
	}
	if hc.byOwner() {
		t.Error("a machine's connection passes for its owner's")
	}
	id := uint32(1)
	for name, syn := range streams {
		resp, reset := b.open(id, syn)
		switch {
		case name == "the service":
			if reset != nil || string(resp.Payload) != "{}" {
				t.Errorf("%s: %s %+v", name, resp.Payload, reset)
			}
		case reset == nil || reset.Code != refuseNotFound.Code || reset.Message != refuseNotFound.Message:
			t.Errorf("%s: %+v", name, reset)
		}
		id += 2
	}
	if n := h.res.openCount(); n != 0 || reached.Load() != 0 {
		t.Errorf("the resource side was asked %d times for something else, and another port reached %d times", n, reached.Load())
	}
}

// gives has the owner's list say that d has access id to service, as link.grant would.
func (h *harness) gives(d device, id, service string) {
	h.t.Helper()
	h.res.mu.Lock()
	store := h.res.store
	h.res.mu.Unlock()
	if err := store.Update(func(st *state.State) error {
		st.MachineGrants = append(st.MachineGrants, state.MachineGrant{ID: id, Resource: service, NotAfter: h.cp.cpNow().Add(time.Hour), Display: "laptop",
			CreatedAt: time.Now().UTC(), Grantee: state.MachineGrantee{Kind: "machine", PinnedMachine: state.PinnedMachine{
				Machine: d.id, KeyVersion: 1, Alg: protocol.KeyAlgEd25519, KeyID: protocol.EncodeBase64URL(d.key[:])}}})
		return nil
	}); err != nil {
		h.t.Fatal(err)
	}
}

func TestNoPersonOpensAService(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{access: true})
	h.barrier()
	var reached atomic.Int32
	h.serviceIs(svcA, serves(t, func(*net.TCPConn) { reached.Add(1) }))
	h.share(protocol.RoleTerminalViewer, time.Hour)
	for name, o := range map[string]browserOpts{
		"the owner, for a terminal": {res: trmA},
		"the owner, for an app":     {res: appA},
		"a guest":                   {res: trmA, permitMut: guestPermit(protocol.ActTerminalView)},
	} {
		b := h.establish(o)
		for i, id := range []string{svcA, trmA, appA, testMachine} {
			if _, reset := b.open(uint32(2*i+1), tcpSYN(id)); reset == nil || reset.Code != refuseNotFound.Code || reset.Message != refuseNotFound.Message {
				t.Errorf("%s, to %s: %+v", name, id, reset)
			}
		}
	}
	if n := reached.Load(); n != 0 {
		t.Errorf("the service was reached %d times", n)
	}
}

func TestNoServiceIsReachedBelowItsVersion(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{access: true, cp: beforeMachinesCP})
	h.barrier()
	var reached atomic.Int32
	h.serviceIs(svcA, serves(t, func(c *net.TCPConn) { reached.Add(1); echoes(c) }))
	d := newDevice(t)
	h.gives(d, linkID, svcA)
	if e := h.expectConnError(h.newBrowser(d.asks(linkID)).cid); e.Reason != string(protocol.ReasonPrincipal) {
		t.Errorf("at version %d: %+v", beforeMachines, e)
	}
	if n := h.pcs.Load(); n != 0 || reached.Load() != 0 {
		t.Errorf("%d peer connections were made, and the service was reached %d times", n, reached.Load())
	}
	h.cp.mu.Lock()
	h.cp.helloAckProto = wire.VersionMachines
	h.cp.mu.Unlock()
	h.session().close(wire.CloseReauth)
	h.nextSession()
	h.barrier()
	if resp, reset := h.establish(d.asks(linkID)).open(1, tcpSYN(svcA)); reset != nil || string(resp.Payload) != "{}" {
		t.Errorf("the same at version %d: %s %+v", wire.VersionMachines, resp.Payload, reset)
	}
}

// Each stream is a descriptor and a few goroutines on this machine, and a program's connection at the service.
func TestAMachinesStreamsAreBoundedAndEndWithIt(t *testing.T) {
	parallel(t)
	var open atomic.Int32
	h, d := servedTo(t, func(c *net.TCPConn) {
		open.Add(1)
		defer open.Add(-1)
		_, _ = c.Read(make([]byte, 1))
	})
	b := h.establish(d.asks(linkID))
	for i := range session.MaxStreams {
		if _, reset := b.open(uint32(2*i+1), tcpSYN(svcA)); reset != nil {
			t.Fatalf("stream %d: %+v", i+1, reset)
		}
	}
	if _, reset := b.open(2*session.MaxStreams+1, tcpSYN(svcA)); reset == nil || reset.Code != session.BusyCode {
		t.Errorf("one too many: %+v", reset)
	}
	waitFor(t, func() bool { return open.Load() == session.MaxStreams }, "each at the service")
	h.engine.conn(b.cid).close(closePeer)
	waitFor(t, func() bool { return open.Load() == 0 }, "the end of each at the service")
	waitFor(t, func() bool { n, held := h.engine.machines.Held(); return n == 0 && held == 0 }, "their places back")
}

// floods sends all that each stream's window takes, and again with each word that it takes more.
func (b *browser) floods(streams ...uint32) {
	stop, stopped := make(chan struct{}), make(chan struct{})
	b.h.t.Cleanup(func() { close(stop); <-stopped })
	send := func(id uint32, bytes int) {
		for range bytes / swsp.MaxChunkSize {
			b.send(id, swsp.FlagDAT, make([]byte, swsp.MaxChunkSize))
		}
	}
	for _, id := range streams {
		send(id, swsp.InitialStreamWindow)
	}
	go func() {
		defer close(stopped)
		for {
			select {
			case f := <-b.frames:
				if controlType(f) == swsp.ControlWindowUpdate {
					var u swsp.WindowUpdate
					_ = json.Unmarshal(f.Payload, &u)
					send(u.StreamID, swsp.StreamWindowUpdateThreshold)
				}
			case <-stop:
				return
			}
		}
	}()
}

// One machine fills its share at a service that reads nothing, over its two connections. Another, which comes
// after it to the same service, is served.
func TestOneMachineLeavesTheOthersAServicesRoom(t *testing.T) {
	parallel(t)
	var reached atomic.Int32
	h, d := servedTo(t, echoes)
	h.serviceIs(svcA, servesBy(t, ethernet, func(c *net.TCPConn) {
		if reached.Add(1) > session.OneMachineMaxStreams {
			echoes(c)
			return
		}
		_ = c.SetReadBuffer(4096)
		<-t.Context().Done()
	}))
	flood := []*browser{h.establish(d.asks(linkID)), h.establish(d.asks(linkID))}
	for i := range session.OneMachineMaxStreams {
		if _, reset := flood[i%2].open(uint32(i/2*2+1), tcpSYN(svcA)); reset != nil {
			t.Fatalf("stream %d: %+v", i+1, reset)
		}
	}
	waitFor(t, func() bool { return reached.Load() == session.OneMachineMaxStreams }, "each at the service")
	for _, b := range flood {
		if _, reset := b.open(2*session.MaxStreams+1, tcpSYN(svcA)); reset == nil || reset.Code != session.BusyCode {
			t.Errorf("past its share of the streams: %+v", reset)
		}
	}
	for _, b := range flood {
		b.floods(1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 21, 23, 25, 27, 29, 31)
	}
	own := func() (bytes int) { _, bytes = h.engine.machines.Held(); return }
	waitFor(t, func() bool { return own() > session.OneMachineServiceMaxQueuedBytes*3/4 }, "the flood")
	for end := time.Now().Add(500 * time.Millisecond); time.Now().Before(end); time.Sleep(time.Millisecond) {
		if n := own(); n > session.OneMachineServiceMaxQueuedBytes {
			t.Fatalf("%d bytes of one machine wait at one service", n)
		}
	}
	other := newDevice(t)
	other.id = "m_requester_2"
	h.gives(other, otherLinkID, svcA)
	b := h.establish(other.asks(otherLinkID))
	if _, reset := b.open(1, tcpSYN(svcA)); reset != nil {
		t.Fatalf("another machine beside it: %+v", reset)
	}
	b.send(1, swsp.FlagDAT, []byte("still here"))
	if f := b.nextOn(1); string(f.Payload) != "still here" {
		t.Errorf("another machine beside it heard %q", f.Payload)
	}
	for _, b := range flood {
		h.engine.conn(b.cid).close(closePeer)
	}
	h.engine.conn(b.cid).close(closePeer)
	waitFor(t, func() bool { return h.engine.heldResourceBudgets() == 0 }, "nothing kept of either")
}

// The machines fill what machines have here, against a service that reads nothing.
func TestTheOwnersTerminalAnswersUnderTheMachinesFlood(t *testing.T) {
	parallel(t)
	h, d := servedTo(t, func(c *net.TCPConn) {
		_ = c.SetReadBuffer(4096)
		<-t.Context().Done()
	})
	owner := h.establish(browserOpts{res: trmA})
	if _, reset := owner.open(1, terminalSYN(trmA)); reset != nil {
		t.Fatalf("%+v", reset)
	}
	other := newDevice(t)
	other.id = "m_requester_2"
	h.gives(other, otherLinkID, svcA)
	machines := []*browser{h.establish(d.asks(linkID)), h.establish(other.asks(otherLinkID))}
	for _, b := range machines {
		for i := range session.OneMachineMaxStreams {
			if _, reset := b.open(uint32(2*i+1), tcpSYN(svcA)); reset != nil {
				t.Fatalf("stream %d: %+v", i+1, reset)
			}
		}
	}
	for _, b := range machines {
		b.floods(1, 3)
	}
	waitFor(t, func() bool { n, held := h.engine.machines.Held(); return n == session.MachineMaxStreams && held > 0 }, "the flood")
	owner.echoes("still here")
	if resp, reset := h.establish(browserOpts{res: trmB}).open(1, terminalSYN(trmB)); reset != nil {
		t.Errorf("a new terminal: %s %+v", resp.Payload, reset)
	}
}

// heldService is a service that always has more to say.
type heldService struct {
	read atomic.Int64
	done chan struct{}
}

func (s *heldService) Read(p []byte) (int, error)  { s.read.Add(int64(len(p))); return len(p), nil }
func (s *heldService) Write(p []byte) (int, error) { return len(p), nil }
func (s *heldService) CloseWrite() error           { return nil }
func (s *heldService) Close() error                { close(s.done); return nil }
func (s *heldService) Done() <-chan struct{}       { return s.done }

type oneService struct {
	Resources
	open func(context.Context) (ServiceStream, error)
}

func (r oneService) OpenServiceStream(ctx context.Context, _ *protocol.ConnectionLease, _ protocol.Ref) (ServiceStream, error) {
	return r.open(ctx)
}

func serviceOf(open func(context.Context) (ServiceStream, error)) *serviceHandler {
	return (&hostConn{a: &Engine{cfg: Config{Resources: oneService{open: open}}}}).serviceHandler(protocol.Ref{Kind: protocol.KindService, ID: svcA})
}

// A machine's word of what it has read is no proof that anything arrived: what has not is held here.
func TestAServiceIsNotReadPastWhatTheConnectionHolds(t *testing.T) {
	parallel(t)
	from := &heldService{done: make(chan struct{})}
	h := serviceOf(func(context.Context) (ServiceStream, error) { return from, nil })
	s := &heldStream{unitStream: newUnitStream()}
	s.buffered.Store(bytestream.MaxBufferedAmount + 1)
	if err := h.OnSYN(s, nil, false); err != nil {
		t.Fatal(err)
	}
	time.Sleep(200 * time.Millisecond) // wait-ok: nothing is to happen
	if n := from.read.Load(); n > swsp.MaxChunkSize {
		t.Errorf("%d bytes were read while the connection held more than %d", n, bytestream.MaxBufferedAmount)
	}
	h.OnReset(s, "", "")
	inTime(t, "the end of the service's connection", func() bool { <-from.done; return true })
}

// goneService takes nothing more, and its last words have not been read yet.
type goneService struct {
	*heldService
	words io.Reader
}

func (s goneService) Read(p []byte) (int, error) { return s.words.Read(p) }
func (s goneService) Write([]byte) (int, error)  { return 0, syscall.EPIPE }

func TestAServiceThatHasGoneIsHeardToTheEnd(t *testing.T) {
	parallel(t)
	h := serviceOf(func(context.Context) (ServiceStream, error) {
		return goneService{&heldService{done: make(chan struct{})}, strings.NewReader("bye")}, nil
	})
	s := &heldStream{unitStream: newUnitStream()}
	s.buffered.Store(bytestream.MaxBufferedAmount + 1)
	if err := h.OnSYN(s, nil, false); err != nil {
		t.Fatal(err)
	}
	over := make(chan error, 1)
	go func() { over <- h.OnDAT(s, []byte("more")) }()
	select {
	case err := <-over:
		t.Fatalf("over before its last words were sent: %v", err)
	case <-time.After(200 * time.Millisecond):
	}
	s.buffered.Store(0)
	err := inTime(t, "the end", func() error { return <-over })
	if r := (*session.Refusal)(nil); !errors.As(err, &r) || r.Code != "unavailable" || r.Message != "unavailable" {
		t.Errorf("%v", err)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.dats) != 1 || string(s.dats[0]) != "bye" {
		t.Errorf("%q", s.dats)
	}
}

func TestAStreamThatIsResetStopsItsDial(t *testing.T) {
	parallel(t)
	dialling := make(chan struct{})
	h := serviceOf(func(ctx context.Context) (ServiceStream, error) {
		close(dialling)
		<-ctx.Done()
		return nil, resource.Errorf(resource.ErrUnavailable, "", "")
	})
	over := make(chan error, 1)
	go func() { over <- h.OnSYN(newUnitStream(), nil, false) }()
	<-dialling
	h.OnReset(nil, "", "")
	select {
	case <-over:
	case <-time.After(openTimeout / 3):
		t.Error("the dial goes on without its stream")
	}
}

func TestTheOwnerSeesWhichMachineIsConnectedToAService(t *testing.T) {
	parallel(t)
	m := reachedOnly(t, echoes)
	m.stream()
	want := wire.Attachment{Resource: svcFar, Sub: m.far.cp.owner.Subject, Machine: testMachine, Mode: wire.ModeUse}
	m.far.find(func(v any) bool {
		s, ok := v.(*wire.InventorySnapshot)
		return ok && slices.Equal(s.AttachedBy, []wire.Attachment{want})
	}, "the machine in the list")
}
