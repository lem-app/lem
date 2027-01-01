// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"net"
	"net/http"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/connector"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/engine/session"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// aPort is one that nobody has, below those the kernel gives out by itself.
func aPort(t *testing.T) int {
	t.Helper()
	for range 100 {
		port := 20000 + rand.IntN(12000)
		if ln, err := net.Listen("tcp4", fmt.Sprintf("127.0.0.1:%d", port)); err == nil {
			_ = ln.Close()
			return port
		}
	}
	t.Fatal("no port is free")
	return 0
}

func dialPort(port int) (*net.TCPConn, error) {
	return net.DialTCP("tcp4", nil, net.TCPAddrFromAddrPort(netip.AddrPortFrom(netip.MustParseAddr("127.0.0.1"), uint16(port))))
}

func (m *twoMachines) calls(port int) (c *net.TCPConn) {
	m.t.Helper()
	waitFor(m.t, func() (ok bool) {
		var err error
		c, err = dialPort(port)
		return err == nil
	}, "the port")
	m.t.Cleanup(func() { _ = c.Close() })
	return c
}

func (m *twoMachines) echoesAt(c *net.TCPConn) {
	m.t.Helper()
	word := []byte("still here")
	_, _ = c.Write(word)
	if got := inTime(m.t, "a word back", func() string { b := make([]byte, len(word)); n, _ := io.ReadFull(c, b); return string(b[:n]) }); got != string(word) {
		m.t.Fatalf("at the port: %q", got)
	}
}

func (m *twoMachines) isReset(c *net.TCPConn) {
	m.t.Helper()
	if err := inTime(m.t, "the end at the port", func() error { _, err := io.Copy(io.Discard, c); return err }); !errors.Is(err, syscall.ECONNRESET) {
		m.t.Errorf("cut off at the port: %v", err)
	}
}

func (m *twoMachines) portCloses(port int) {
	m.t.Helper()
	waitFor(m.t, func() bool {
		c, err := dialPort(port)
		if err == nil {
			_ = c.Close()
		}
		return errors.Is(err, syscall.ECONNREFUSED)
	}, "the end of the port")
}

func TestAProgramReachesAServiceAtItsPort(t *testing.T) {
	bothWays(t, func(t *testing.T, locked bool) {
		m := newTwoMachines(t, locked, harnessOpts{connectSock: connectSock(t)})
		port := aPort(t)
		m.does(m.set(aLinkID, "postgres", port, m.hour()))
		c := m.calls(port)
		all := someBytes(3<<20 + 5)
		go func() { _, _ = c.Write(all); _ = c.CloseWrite() }()
		if got := inTime(t, "all of it back", func() []byte { b, _ := io.ReadAll(c); return b }); !bytes.Equal(got, all) {
			t.Fatalf("%d bytes back", len(got))
		}
		rows, err := connector.List(context.Background(), m.o.connectSock)
		if want := []connector.Row{{Service: "postgres", Machine: "devbox", State: connector.StateConnected, Port: port}}; err != nil || !slices.Equal(rows, want) {
			t.Errorf("%+v %v", rows, err)
		}

		// The owner turns it off, and what the control plane kept back does not turn it on again.
		c = m.calls(port)
		m.echoesAt(c)
		kept := m.set(aLinkID, "postgres", port, m.hour())
		m.does(m.set(aLinkID, "postgres", 0, m.hour()))
		m.isReset(c)
		m.portCloses(port)
		m.refuses("a port turned on before it was turned off", kept, "changed")
		if p := inTime(t, "an answer", func() *program { return <-m.connects(strings.NewReader("word")) }); p.err != nil || p.out.String() != "word" {
			t.Errorf("without its port: %q %v", p.out.String(), p.err)
		}
		m.portCloses(port)

		m.does(m.set(aLinkID, "postgres", port, m.hour()))
		c = m.calls(port)
		m.echoesAt(c)
		m.does(m.takeAway(protocol.ActLinkRemove, aLinkID))
		m.isReset(c)
		m.portCloses(port)
	})
}

func TestAPortEndsByTheControlPlanesTime(t *testing.T) {
	bothWays(t, func(t *testing.T, locked bool) {
		m := newTwoMachines(t, locked, harnessOpts{connectSock: connectSock(t)})
		port := aPort(t)
		m.does(m.set(aLinkID, "postgres", port, m.hour()))
		c := m.calls(port)
		m.echoesAt(c)
		m.back(time.Hour+time.Minute, time.Hour+time.Minute)
		m.isReset(c)
		m.portCloses(port)
	})
}

// This machine's record still stands then, so that its port does; nobody gets through it.
func TestAccessTakenAwayAtTheOtherMachineCutsWhoeverIsAtThePort(t *testing.T) {
	parallel(t)
	m := newTwoMachines(t, false, harnessOpts{connectSock: connectSock(t)})
	port := aPort(t)
	m.does(m.set(aLinkID, "postgres", port, m.hour()))
	c := m.calls(port)
	m.echoesAt(c)
	m.far.session().send(&wire.PolicyRevoke{Envelope: env(), PermitIDs: []string{}, MachineGrants: []string{aLinkID}})
	m.isReset(c)
	m.isReset(m.calls(port))
}

// Planted: a record with a port that the owner has not proven, as a control plane could make one before Lock was on.
func TestWithLockOnAPortIsOpenedOnTheOwnersWordAlone(t *testing.T) {
	parallel(t)
	m := newTwoMachines(t, true, harnessOpts{connectSock: connectSock(t)})
	port := aPort(t)
	if err := m.res.store.Update(func(st *state.State) error {
		st.Links = append(st.Links, state.Link{ID: aLinkID, Resource: svcFar, Name: "postgres", MachineName: "devbox", NotAfter: m.hour(), Listen: &state.Listen{Port: port, Kind: "tcp"},
			Host: state.PinnedMachine{Machine: hostID, KeyVersion: 1, Alg: protocol.KeyAlgEd25519, KeyID: protocol.EncodeBase64URL(m.host.key[:])}})
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	m.engine.accessMoved()
	time.Sleep(200 * time.Millisecond) // wait-ok: nothing is to happen
	m.portCloses(port)
	if at := m.listed(); at != connector.StateEnded {
		t.Errorf("listed as %q", at)
	}
	m.does(m.set(aLinkID, "postgres", port, m.hour()))
	m.echoesAt(m.calls(port))
}

// Planted: a record that a control plane could make before Lock was on, to keep the owner from a port.
func TestWithLockOnAnUnprovenRecordKeepsNobodyFromAPort(t *testing.T) {
	parallel(t)
	m := newTwoMachines(t, true, harnessOpts{connectSock: connectSock(t)})
	port := aPort(t)
	if err := m.res.store.Update(func(st *state.State) error {
		st.Links = append(st.Links, state.Link{ID: thirdLinkID, Resource: svcFar, Name: "redis", MachineName: "devbox", NotAfter: m.hour(), Listen: &state.Listen{Port: port, Kind: "tcp"},
			Host: state.PinnedMachine{Machine: hostID, KeyVersion: 1, Alg: protocol.KeyAlgEd25519, KeyID: protocol.EncodeBase64URL(m.host.key[:])}})
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	m.engine.accessMoved()
	time.Sleep(200 * time.Millisecond) // wait-ok: nothing is to happen
	m.portCloses(port)

	m.does(m.set(aLinkID, "postgres", port, m.hour()))
	c := m.calls(port)
	m.echoesAt(c)
	m.refuses("the port, for the record it stands in", m.set(thirdLinkID, "redis", port, m.hour()), "invalid_argument")
	m.echoesAt(c)

	m.does(m.takeAway(protocol.ActLinkRemove, aLinkID))
	m.isReset(c)
	m.portCloses(port)
	m.does(m.set(thirdLinkID, "redis", port, m.hour()))
	m.calls(port)
}

// Planted: a service that is made at a port the owner had turned on for another machine's, which whoever may reach
// the first would then be given.
func TestAPortThatAServiceHereHasIsNotTheOtherMachines(t *testing.T) {
	bothWays(t, func(t *testing.T, locked bool) {
		m := newTwoMachines(t, locked, harnessOpts{connectSock: connectSock(t)})
		port := aPort(t)
		m.does(m.set(aLinkID, "postgres", port, m.hour()))
		c := m.calls(port)
		m.echoesAt(c)
		if err := m.res.store.Update(func(st *state.State) error {
			st.Resources[st.Find(svcA)].Service.Spec.Upstream.Addr = netip.AddrPortFrom(netip.MustParseAddr("127.0.0.1"), uint16(port))
			return nil
		}); err != nil {
			t.Fatal(err)
		}
		m.clock.Advance(lockRecheck)
		m.isReset(c)
		m.portCloses(port)
		if at := m.listed(); at != connector.StatePortInUse {
			t.Errorf("listed as %q", at)
		}
	})
}

func TestAWebServiceIsReachedAtItsPort(t *testing.T) {
	parallel(t)
	m := newTwoMachines(t, false, harnessOpts{connectSock: connectSock(t)})
	m.far.serviceIs(svcFar, serves(t, func(c *net.TCPConn) {
		_ = http.Serve(&oneConn{c: c}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = io.Copy(w, r.Body) }))
		<-t.Context().Done()
	}))
	port := aPort(t)
	m.does(m.setKind(aLinkID, "api", port, "http", m.hour()))
	_ = m.calls(port).Close()
	at := fmt.Sprintf("http://127.0.0.1:%d/", port)
	client := &http.Client{Transport: &http.Transport{}}
	defer client.CloseIdleConnections()
	all := someBytes(8 << 20)
	resp, err := client.Post(at, "application/octet-stream", bytes.NewReader(all))
	if err != nil {
		t.Fatal(err)
	}
	got, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil || !bytes.Equal(got, all) {
		t.Errorf("%d bytes back, %v", len(got), err)
	}
	req, _ := http.NewRequest(http.MethodPost, at, strings.NewReader("word"))
	req.Header.Set("Origin", "https://evil.example")
	if resp, err = client.Do(req); err != nil || resp.StatusCode != http.StatusForbidden {
		t.Errorf("a page of another site: %+v %v", resp, err)
	} else {
		_ = resp.Body.Close()
	}
}

// oneConn is a listener that has taken its one connection.
type oneConn struct {
	c    net.Conn
	once sync.Once
}

func (l *oneConn) Accept() (c net.Conn, err error) {
	err = net.ErrClosed
	l.once.Do(func() { c, err = l.c, nil })
	return c, err
}
func (l *oneConn) Close() error   { return nil }
func (l *oneConn) Addr() net.Addr { return l.c.LocalAddr() }

// Planted: another user of this machine who fills the port, with a service that reads nothing, and goes on connecting.
func TestTheOwnersTerminalAnswersUnderAFloodAtAPort(t *testing.T) {
	parallel(t)
	m := newTwoMachines(t, false, harnessOpts{connectSock: connectSock(t)})
	m.far.serviceIs(svcFar, serves(t, func(c *net.TCPConn) {
		_ = c.SetReadBuffer(4096)
		<-t.Context().Done()
	}))
	owner := m.establish(browserOpts{res: trmA})
	if _, reset := owner.open(1, terminalSYN(trmA)); reset != nil {
		t.Fatalf("%+v", reset)
	}
	port := aPort(t)
	m.does(m.set(aLinkID, "postgres", port, m.hour()))
	for range session.MaxStreams {
		c := m.calls(port)
		go func() { _, _ = io.Copy(c, endless{}) }()
	}
	stop := make(chan struct{})
	var floods sync.WaitGroup
	for range 4 {
		floods.Go(func() {
			for {
				select {
				case <-stop:
					return
				default:
				}
				if c, err := dialPort(port); err == nil {
					_ = c.SetLinger(0)
					_ = c.Close()
				}
			}
		})
	}
	defer floods.Wait()
	defer close(stop)
	var slowest time.Duration
	for range 50 {
		from := time.Now()
		owner.echoes("still here")
		slowest = max(slowest, time.Since(from))
	}
	t.Logf("a word at the terminal takes %s at most", slowest)
	if resp, reset := m.establish(browserOpts{res: trmB}).open(1, terminalSYN(trmB)); reset != nil {
		t.Errorf("a new terminal: %s %+v", resp.Payload, reset)
	}
}
