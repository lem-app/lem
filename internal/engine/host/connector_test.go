// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/dial"
	"github.com/lem-app/lem/internal/engine/resources/connector"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock/locktest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func connectSock(t *testing.T) string {
	t.Helper()
	// Short: a socket's path is limited to about a hundred bytes.
	root, err := os.MkdirTemp("", "hc")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(root) })
	return filepath.Join(root, "lem", "connect.sock")
}

type program struct {
	out bytes.Buffer
	err error
}

// connects is lem connect postgres devbox, with stdin.
func (m *twoMachines) connects(stdin io.Reader) <-chan *program {
	done := make(chan *program, 1)
	go func() {
		p := &program{}
		p.err = connector.Connect(context.Background(), m.o.connectSock, "postgres", "devbox", stdin, false, &p.out)
		done <- p
	}()
	return done
}

func (m *twoMachines) listed() connector.State {
	m.t.Helper()
	rows, err := connector.List(context.Background(), m.o.connectSock)
	if err != nil || len(rows) > 1 {
		m.t.Fatalf("%+v %v", rows, err)
	}
	if len(rows) == 0 {
		return ""
	}
	return rows[0].State
}

func (m *twoMachines) serviceSock() string {
	return filepath.Join(filepath.Dir(m.o.connectSock), connector.ServicesDir, "devbox", "postgres.sock")
}

func code(err error) connector.Code {
	if no := (*connector.Refusal)(nil); errors.As(err, &no) {
		return no.Code
	}
	return ""
}

func TestAProgramReachesAServiceOfAnotherMachine(t *testing.T) {
	bothWays(t, func(t *testing.T, locked bool) {
		m := newTwoMachines(t, locked, harnessOpts{connectSock: connectSock(t)})
		waitFor(t, func() bool { _, err := connector.List(context.Background(), m.o.connectSock); return err == nil }, "the socket")
		if p := inTime(t, "an answer", func() *program { return <-m.connects(strings.NewReader("")) }); code(p.err) != connector.Unknown {
			t.Errorf("without access: %v", p.err)
		}
		m.does(m.set(aLinkID, "postgres", 0, m.hour()))
		if at := m.listed(); at != connector.StateIdle {
			t.Errorf("before anybody asks: %q", at)
		}
		all := someBytes(3<<20 + 5)
		if p := inTime(t, "all of it back", func() *program { return <-m.connects(bytes.NewReader(all)) }); p.err != nil || !bytes.Equal(p.out.Bytes(), all) {
			t.Fatalf("%d bytes back, %v", p.out.Len(), p.err)
		}
		if at := m.listed(); at != connector.StateConnected {
			t.Errorf("after: %q", at)
		}
		waitFor(t, func() bool { _, err := os.Lstat(m.serviceSock()); return err == nil }, "the service's socket")
		c, err := net.Dial("unix", m.serviceSock())
		if err != nil {
			t.Fatal(err)
		}
		defer c.Close()
		go func() { _, _ = c.Write(all); _ = c.(*net.UnixConn).CloseWrite() }()
		if got := inTime(t, "all of it back", func() []byte { b, _ := io.ReadAll(c); return b }); !bytes.Equal(got, all) {
			t.Fatalf("%d bytes back by the socket", len(got))
		}
		if n := len(m.asked()); n != 1 {
			t.Errorf("asked for %d connections", n)
		}

		stdin, types := io.Pipe()
		done := m.connects(stdin)
		if _, err := types.Write([]byte("half")); err != nil {
			t.Fatal(err)
		}
		m.does(m.takeAway(protocol.ActLinkRemove, aLinkID))
		if p := inTime(t, "the end", func() *program { return <-done }); code(p.err) != connector.Ended {
			t.Errorf("with the access taken away: %v", p.err)
		}
		waitFor(t, func() bool { _, err := os.Lstat(m.serviceSock()); return os.IsNotExist(err) }, "the end of the service's socket")
		if at := m.listed(); at != "" {
			t.Errorf("taken away and listed: %q", at)
		}
	})
}

// Each end of access that this machine sees by itself takes the socket and the port away, cuts off who is connected, and is said as what it is.
func TestAccessThatEndedHasNoSocketAndNoPort(t *testing.T) {
	for name, c := range map[string]struct {
		locked bool
		ends   func(*twoMachines)
		listed connector.State
	}{
		"Lock turned on": {false, func(m *twoMachines) { m.turnOn() }, connector.StateEnded},
		"a new epoch":    {true, func(m *twoMachines) { m.change(m.passkey, locktest.NewEpoch) }, connector.StateEnded},
		"its end by the machine's own clock": {true, func(m *twoMachines) {
			m.ahead.Store(int64(time.Hour + time.Minute))
			m.clock.Advance(lockRecheck)
		}, connector.StateEnded},
	} {
		t.Run(name, func(t *testing.T) {
			parallel(t)
			m := newTwoMachines(t, c.locked, harnessOpts{connectSock: connectSock(t)})
			port := aPort(t)
			m.does(m.set(aLinkID, "postgres", port, m.hour()))
			waitFor(t, func() bool { _, err := os.Lstat(m.serviceSock()); return err == nil }, "the service's socket")
			at := m.calls(port)
			m.echoesAt(at)
			asked := len(m.asked())
			c.ends(m)
			m.isReset(at)
			m.portCloses(port)
			waitFor(t, func() bool { _, err := os.Lstat(m.serviceSock()); return os.IsNotExist(err) }, "the end of the service's socket")
			if at := m.listed(); at != c.listed {
				t.Errorf("listed as %q", at)
			}
			if p := inTime(t, "an answer", func() *program { return <-m.connects(strings.NewReader("")) }); code(p.err) != connector.Ended || len(m.asked()) != asked {
				t.Errorf("%v, asked for %d connections more", p.err, len(m.asked())-asked)
			}
		})
	}
}

// The service's own words and what it does at its end stay at the other machine.
func TestAServiceThatIsNotThereIsSaidInOurWords(t *testing.T) {
	parallel(t)
	m := newTwoMachines(t, false, harnessOpts{connectSock: connectSock(t)})
	m.does(m.set(aLinkID, "postgres", 0, m.hour()))
	closed, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	_ = closed.Close()
	m.far.serviceIs(svcFar, closed.Addr().(*net.TCPAddr).AddrPort())
	ask := func() connector.Code {
		return code(inTime(t, "an answer", func() *program { return <-m.connects(strings.NewReader("")) }).err)
	}
	if got := ask(); got != connector.Silent {
		t.Errorf("nothing at its port: %q", got)
	}
	m.far.serviceHeldBy(svcFar, serves(t, echoes), uint32(os.Getuid())+1)
	if got := ask(); got != connector.Foreign {
		t.Errorf("another user's program there: %q", got)
	}
	m.far.stop()
	m.session().close(wire.CloseReauth)
	waitFor(t, func() bool {
		return slices.Contains([]connector.Code{connector.Offline, connector.NoPath, connector.Failed}, ask())
	}, "a word for no way there")
}

func TestARequestForAPortIsRefusedAndOpensNone(t *testing.T) {
	parallel(t)
	m := newTwoMachines(t, false, harnessOpts{connectSock: connectSock(t)})
	m.does(m.set(aLinkID, "postgres", 0, m.hour()))
	c, err := net.Dial("unix", m.o.connectSock)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	_, _ = io.WriteString(c, `{"service":"postgres","machine":"devbox","listen":{"port":15432,"kind":"tcp"}}`+"\n")
	if got := inTime(t, "an answer", func() string { b, _ := io.ReadAll(c); return string(b) }); got != `{"error":"failed"}`+"\n" {
		t.Errorf("%q", got)
	}
	if l := m.res.Links(); len(l) != 1 || l[0].Listen != nil {
		t.Errorf("%+v", l)
	}
}

func TestNoSocketAndNoPortAreThereAtAVersionOffered(t *testing.T) {
	parallel(t)
	if OffersMachines() {
		t.Error("a release says that it reaches other machines")
	}
	sock, port := connectSock(t), aPort(t)
	h := newHarness(t, harnessOpts{connectSock: sock, cp: sharingCP})
	h.barrier()
	if err := h.res.store.Update(func(st *state.State) error {
		st.Links = append(st.Links, state.Link{ID: aLinkID, Resource: svcFar, Name: "postgres", MachineName: "devbox", NotAfter: h.cp.cpNow().Add(time.Hour), Listen: &state.Listen{Port: port, Kind: "tcp"},
			Host: state.PinnedMachine{Machine: hostID, KeyVersion: 1, Alg: protocol.KeyAlgEd25519, KeyID: protocol.EncodeBase64URL(make([]byte, 32))}})
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	time.Sleep(200 * time.Millisecond) // wait-ok: nothing is to happen
	if _, err := os.Lstat(filepath.Dir(sock)); !os.IsNotExist(err) {
		t.Errorf("%v", err)
	}
	if _, err := dialPort(port); !errors.Is(err, syscall.ECONNREFUSED) {
		t.Errorf("at the port: %v", err)
	}
}

// Only this machine knows how its access stands, so its list says so each time that changes.
func TestTheInventorySaysHowAccessStands(t *testing.T) {
	bothWays(t, func(t *testing.T, locked bool) {
		m := newTwoMachines(t, locked, harnessOpts{connectSock: connectSock(t)})
		seq := uint64(0)
		stands := func(want connector.State) {
			t.Helper()
			seq = m.snapshot(func(s *wire.InventorySnapshot) bool {
				return s.Seq >= seq && len(s.Links) == 1 && s.Links[0].State == string(want)
			}).Seq
		}
		taken, err := net.Listen("tcp4", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		defer taken.Close()
		m.does(m.set(aLinkID, "postgres", taken.Addr().(*net.TCPAddr).Port, m.hour()))
		stands(connector.StatePortInUse)
		m.does(m.set(aLinkID, "postgres", 0, m.hour()))
		stands("")
		m.reaches()
		stands(connector.StateConnected)
		m.far.stop()
		stands("")
	})
}

func TestTheInventorySaysThatAnotherMachineAnswered(t *testing.T) {
	parallel(t)
	m := newTwoMachines(t, false, harnessOpts{connectSock: connectSock(t)})
	m.linkRig.host.key[0] ^= 1
	m.does(m.set(aLinkID, "postgres", 0, m.hour()))
	before := m.snapshot(func(s *wire.InventorySnapshot) bool { return len(s.Links) == 1 && s.Links[0].State == "" })
	if err := m.fails(); !errors.Is(err, dial.ErrChanged) {
		t.Fatalf("%v", err)
	}
	m.snapshot(func(s *wire.InventorySnapshot) bool {
		return s.Seq >= before.Seq && len(s.Links) == 1 && s.Links[0].State == string(connector.StateChanged)
	})
}
