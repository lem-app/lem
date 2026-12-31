// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"context"
	"errors"
	"io"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pion/transport/v5"

	"github.com/lem-app/lem/internal/engine/dial"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock/locktest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// twoMachines is the owner's testMachine, which has access to a service of hostID, and hostID, each a whole
// engine with a session of its own at one control plane. That one passes the messages of the one side on as the
// other's, and no more: what the control plane looks at first is its own tests'.
type twoMachines struct {
	*linkRig
	far *harness
	// This machine as the other one knows it.
	asker device
	ice   []wire.ICEServer // of the asking machine

	mu   sync.Mutex
	lost func(v any) bool // messages of either side that go no further
}

func newTwoMachines(t *testing.T, locked bool, o harnessOpts) *twoMachines {
	t.Helper()
	m := &twoMachines{linkRig: newLinkRig(t, locked, o)}
	m.far = newHarness(t, harnessOpts{access: true, beside: m.harness})
	pub := m.far.key.Public()
	key, err := protocol.ParseMachineKey(protocol.KeyAlgEd25519, pub[:])
	if err != nil {
		t.Fatal(err)
	}
	m.linkRig.host = device{t: t, id: hostID, version: 1, key: key.ID()}
	pub = m.key.Public()
	if key, err = protocol.ParseMachineKey(protocol.KeyAlgEd25519, pub[:]); err != nil {
		t.Fatal(err)
	}
	asker := key.ID()
	m.asker = device{t: t, id: testMachine, version: 1, key: asker}
	if err := m.far.res.store.Update(func(st *state.State) error {
		st.Resources = append(st.Resources, serviceRow(svcFar, "postgres"))
		st.MachineGrants = append(st.MachineGrants, state.MachineGrant{ID: aLinkID, Resource: svcFar, NotAfter: m.cp.cpNow().Add(24 * time.Hour), Display: "test",
			CreatedAt: time.Now().UTC(), Grantee: state.MachineGrantee{Kind: "machine", PinnedMachine: state.PinnedMachine{
				Machine: testMachine, KeyVersion: 1, Alg: protocol.KeyAlgEd25519, KeyID: protocol.EncodeBase64URL(asker[:])}}})
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	m.far.res.mu.Lock()
	m.far.res.exists[protocol.Ref{Kind: protocol.KindService, ID: svcFar}] = true
	m.far.res.mu.Unlock()
	m.far.serviceIs(svcFar, serves(t, echoes))
	m.carry(m.harness, m.fromAsker)
	m.carry(m.far, m.fromFar)
	return m
}

func (m *twoMachines) carry(h *harness, f func(v any)) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.carries = func(v any) {
		m.mu.Lock()
		lost := m.lost != nil && m.lost(v)
		m.mu.Unlock()
		if !lost {
			f(v)
		}
	}
}

func (m *twoMachines) lose(f func(v any) bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.lost = f
}

func (m *twoMachines) fromAsker(v any) {
	near, far := m.session(), m.far.session()
	switch v := v.(type) {
	case *wire.PeerConnect:
		permit, cid, _ := m.far.cp.connPermit(m.t, protocol.Fingerprint{}, v.Resource, func(c *protocol.ConnectionClaims) {
			c.Version, c.SessionID, c.Action, c.Transport = protocol.PermitVersionMachine, "", protocol.ActServiceConnect, protocol.Transport(v.Transport)
			c.Grant, c.RequesterMachine, c.RequesterKeyVersion = v.Grant, testMachine, 1
			c.Confirmation.X5tS256 = v.CNF
		})
		pub := m.far.key.Public()
		near.send(&wire.PeerConnection{Envelope: env(), RID: v.RID, CID: cid, Permit: permit, Transport: v.Transport, ICEServers: m.servers(),
			HostKey: wire.PeerHostKey{Alg: protocol.KeyAlgEd25519, Key: protocol.EncodeBase64URL(pub[:]), KeyVersion: 1}})
		ice := []wire.ICEServer{}
		if v.Transport == "relay" {
			ice = m.servers()
		}
		far.send(&wire.ConnectionRequest{Envelope: env(), CID: cid, Permit: permit, Transport: v.Transport, ICEServers: ice})
	case *wire.PeerAnswer:
		far.send(&wire.ConnectionAnswer{Envelope: env(), CID: v.CID, SDP: v.SDP, Peer: v.Peer})
	case *wire.PeerICE:
		far.send(&wire.ConnectionICE{Envelope: env(), CID: v.CID, Candidate: v.Candidate})
	case *wire.PeerRestart:
		near.send(&wire.PeerRestart{Envelope: env(), CID: v.CID, ICEServers: m.servers()})
		far.send(&wire.ConnectionRestart{Envelope: env(), CID: v.CID, ICEServers: []wire.ICEServer{}})
	}
}

func (m *twoMachines) servers() []wire.ICEServer {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.ice == nil {
		return []wire.ICEServer{}
	}
	return m.ice
}

func (m *twoMachines) fromFar(v any) {
	near := m.session()
	switch v := v.(type) {
	case *wire.ConnectionOffer:
		near.send(&wire.PeerOffer{Envelope: env(), CID: v.CID, SDP: v.SDP, HP: v.HP})
	case *wire.ConnectionICE:
		near.send(&wire.PeerICE{Envelope: env(), CID: v.CID, Candidate: v.Candidate})
	case *wire.ConnectionClosed:
		near.send(&wire.PeerClosed{Envelope: env(), CID: v.CID, Reason: v.Reason})
	case *wire.EngineConnectionError:
		near.send(&wire.PeerError{Envelope: env(), CID: v.CID, Code: "rejected"})
	}
}

func (m *twoMachines) opens() (*dial.Stream, error) {
	ctx, stop := context.WithTimeout(context.Background(), waitLong)
	defer stop()
	return m.engine.Dialer().Open(ctx, aLinkID)
}

func (m *twoMachines) fails() error {
	_, err := m.opens()
	return err
}

func (m *twoMachines) reaches() {
	m.t.Helper()
	st, err := m.opens()
	if err != nil {
		m.t.Fatal(err)
	}
	defer st.Close()
	m.answers(st)
}

func (m *twoMachines) answers(st *dial.Stream) {
	m.t.Helper()
	word := []byte("still here")
	if _, err := st.Write(word); err != nil {
		m.t.Fatal(err)
	}
	got := make([]byte, len(word))
	if _, err := io.ReadFull(st, got); err != nil || string(got) != string(word) {
		m.t.Fatalf("the service of the other machine says %q: %v", got, err)
	}
}

func (m *twoMachines) asked() (all []*wire.PeerConnect) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.harness.mu.Lock()
	defer m.harness.mu.Unlock()
	for _, v := range m.log {
		if c, ok := v.(*wire.PeerConnect); ok {
			all = append(all, c)
		}
	}
	return all
}

func (m *twoMachines) farCID() string {
	m.t.Helper()
	return m.far.find(func(v any) bool { _, ok := v.(*wire.ConnectionEstablished); return ok }, "the connection at the other machine").(*wire.ConnectionEstablished).CID
}

func (m *twoMachines) state() dial.State { return m.engine.Dialer().State(aLinkID) }

func (m *twoMachines) ends(why string) {
	m.t.Helper()
	waitFor(m.t, func() bool { return m.state() == dial.Idle }, why+": the end of the connection")
	times := len(m.asked())
	if err := m.fails(); !errors.Is(err, dial.ErrEnded) || len(m.asked()) != times {
		m.t.Errorf("%s: asked for again: %v, %d requests more", why, err, len(m.asked())-times)
	}
}

func TestAMachineReachesAnother(t *testing.T) {
	bothWays(t, func(t *testing.T, locked bool) {
		m := newTwoMachines(t, locked, harnessOpts{})
		if err := m.fails(); !errors.Is(err, dial.ErrEnded) || len(m.asked()) != 0 {
			t.Fatalf("without access: %v", err)
		}
		m.does(m.set(aLinkID, "postgres", 0, m.hour()))
		m.reaches()
		st := m.stream()
		m.answers(st)
		if n := len(m.asked()); n != 1 || m.state() != dial.Connected {
			t.Errorf("asked %d times, state %d", n, m.state())
		}
		cid := m.farCID()
		m.find(func(v any) bool { e, ok := v.(*wire.PeerEstablished); return ok && e.CID == cid }, "its report that it was made")
		m.does(m.takeAway(protocol.ActLinkRemove, aLinkID))
		m.ends("removed")
		if _, err := st.Read(make([]byte, 1)); err == nil || err == io.EOF {
			t.Errorf("a stream of it: %v", err)
		}
		m.far.expectClosed(cid)
	})
}

func TestAConnectionToAMachineOutlivesTheControlSession(t *testing.T) {
	parallel(t)
	m := newTwoMachines(t, false, harnessOpts{})
	m.does(m.set(aLinkID, "postgres", 0, m.hour()))
	m.reaches()
	m.back(0, 0)
	m.reaches()
	if n := len(m.asked()); n != 1 {
		t.Errorf("asked %d times", n)
	}
}

func TestConnectionsToMachinesEndWithTheEngine(t *testing.T) {
	parallel(t)
	m := newTwoMachines(t, false, harnessOpts{})
	m.does(m.set(aLinkID, "postgres", 0, m.hour()))
	m.reaches()
	cid := m.farCID()
	m.stop()
	if m.state() != dial.Idle {
		t.Error("the connection outlives the engine")
	}
	if err := m.fails(); !errors.Is(err, dial.ErrStopped) {
		t.Errorf("asked for again: %v", err)
	}
	m.far.expectClosed(cid)
}

// The control plane has to know what a machine holds before that machine asks, and ends the session of one that does
// not wait.
func TestAMachineAsksOnceItHasSaidWhatItHolds(t *testing.T) {
	parallel(t)
	m := newTwoMachines(t, false, harnessOpts{})
	m.does(m.set(aLinkID, "postgres", 0, m.hour()))
	unread := func(is bool) {
		m.res.mu.Lock()
		defer m.res.mu.Unlock()
		m.res.unread = is
	}
	unread(true)
	m.back(0, 0)
	if err := m.fails(); !errors.Is(err, dial.ErrOffline) || len(m.asked()) != 0 {
		t.Fatalf("before its first list: %v, asked %d times", err, len(m.asked()))
	}
	unread(false)
	m.does(m.set(aLinkID, "postgres", 0, m.hour().Add(time.Minute)))
	waitFor(t, func() bool { return !errors.Is(m.fails(), dial.ErrOffline) }, "its request")
	m.reaches()
}

// A record that stood on this machine with Lock off, as one that is planted does, is not the owner's word with
// Lock on. The owner's word is of one epoch.
func TestWithLockOnAMachineIsReachedOnTheOwnersWordAlone(t *testing.T) {
	parallel(t)
	m := newTwoMachines(t, false, harnessOpts{})
	m.does(m.set(aLinkID, "postgres", 0, m.hour()))
	m.reaches()
	m.turnOn()
	m.ends("Lock turned on")
	m.does(m.set(aLinkID, "postgres", 0, m.hour()))
	m.reaches()
	m.change(m.passkey, locktest.NewEpoch)
	m.ends("a new epoch")
}

// The control plane keeps an end back and gives an earlier time: with Lock on the machine's own clock counts.
func TestAccessToAMachineEndsByTheMachinesOwnClock(t *testing.T) {
	bothWays(t, func(t *testing.T, locked bool) {
		m := newTwoMachines(t, locked, harnessOpts{})
		m.does(m.set(aLinkID, "postgres", 0, m.hour()))
		m.reaches()
		m.ahead.Store(int64(time.Hour + time.Minute))
		m.clock.Advance(lockRecheck)
		if locked {
			m.ends("past its end")
			return
		}
		m.reaches()
		if n := len(m.asked()); n != 1 {
			t.Errorf("asked %d times", n)
		}
		m.back(time.Hour+time.Minute, time.Hour+time.Minute)
		m.ends("past its end by the control plane's time")
	})
}

func TestAMachineIsNotAskedForAtAVersionOffered(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{access: true, cp: sharingCP})
	h.barrier()
	if err := h.res.store.Update(func(st *state.State) error {
		st.Links = append(st.Links, state.Link{ID: aLinkID, Resource: svcFar, Name: "postgres", MachineName: "devbox", NotAfter: h.cp.cpNow().Add(time.Hour),
			Host: state.PinnedMachine{Machine: hostID, KeyVersion: 1, Alg: protocol.KeyAlgEd25519, KeyID: protocol.EncodeBase64URL(make([]byte, 32))}})
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.engine.Dialer().Open(t.Context(), aLinkID); !errors.Is(err, dial.ErrOffline) {
		t.Errorf("at version %d: %v", engineVersion, err)
	}
}

// The asking machine is on the controlled side and holds the relay: it follows where the other one moves.
func TestARelayedConnectionBetweenMachinesMovesToADirectPathAndBack(t *testing.T) {
	parallel(t)
	var toRelay atomic.Int32
	wall := walled(t)
	m := newTwoMachines(t, false, harnessOpts{hooks: hooks{dialNet: func(transport.Net) transport.Net { return wall }}})
	for _, s := range countedRelayServer(t, "udp", &toRelay) {
		m.ice = append(m.ice, wire.ICEServer{URLs: s.URLs, Username: s.Username, Credential: s.Credential.(string)})
	}
	m.does(m.set(aLinkID, "postgres", 0, m.hour()))
	m.reaches()
	cid := m.farCID()
	path := func() string {
		hc := m.far.engine.conn(cid)
		if hc == nil {
			return "no connection"
		}
		hc.mu.Lock()
		defer hc.mu.Unlock()
		return pairTypes(hc.pc)
	}
	if p := path(); !relayed(p) {
		t.Fatalf("%s with none but the relay open", p)
	}
	wall.open.Store(true)
	waitFor(t, func() bool { return !relayed(path()) }, "the move to the direct path")
	time.Sleep(500 * time.Millisecond) // wait-ok: what was under way at the move is to arrive before the count
	before := toRelay.Load()
	for range 70 {
		m.reaches()
		time.Sleep(100 * time.Millisecond) // wait-ok: a count over a time
	}
	if n := toRelay.Load() - before; n != 0 {
		t.Errorf("%d packets to the relay after the move", n)
	}
	wall.open.Store(false)
	restarted := func() int { return len(m.far.offers(cid)) }
	waitFor(t, func() bool { return restarted() == 2 }, "a restart")
	waitFor(t, func() bool { return m.far.established(cid) == 2 }, "the path after it")
	m.reaches()
	waitFor(t, func() bool { return relayed(path()) }, "the relay again")
	if n := len(m.asked()); n != 1 {
		t.Errorf("asked %d times", n)
	}
}

// The first attempt has no path, as its answer is lost. Each machine then holds one address at the relay and not one
// for every URL, whichever way the relay can be reached.
func TestAMachineReachesAnotherOverTheRelay(t *testing.T) {
	for name, blocked := range map[string]bool{"over UDP": false, "over TCP, with UDP blocked": true} {
		t.Run(name, func(t *testing.T) {
			parallel(t)
			m := newTwoMachines(t, false, harnessOpts{})
			udp, overUDP := countingTURN(t, false)
			tcp, overTCP := countingTURN(t, true)
			want := [2]int32{2, 0}
			if blocked {
				udp, want = blackholeUDP(t), [2]int32{0, 2}
			}
			lost := make(chan struct{})
			var once sync.Once
			m.lose(func(v any) bool {
				_, answer := v.(*wire.PeerAnswer)
				first := false
				if answer {
					once.Do(func() { first = true; close(lost) })
				}
				return first
			})
			m.does(m.set(aLinkID, "postgres", 0, m.hour()))
			done := make(chan error, 1)
			go func() { done <- m.fails() }()
			select {
			case <-lost:
			case <-time.After(waitLong):
				t.Fatal("no answer to the first attempt")
			}
			m.mu.Lock()
			m.ice = []wire.ICEServer{{URLs: []string{udp, tcp}, Username: "lem", Credential: "lempass"}}
			m.mu.Unlock()
			m.clock.Advance(protocol.HandshakeDeadline)
			waitFor(t, func() bool { m.clock.Advance(100 * time.Millisecond); return len(m.asked()) == 2 }, "the second request")
			if err := <-done; err != nil {
				t.Fatal(err)
			}
			if a := m.asked(); a[0].Transport != "auto" || a[1].Transport != "relay" {
				t.Errorf("asked for %s and then %s", a[0].Transport, a[1].Transport)
			}
			if got := [2]int32{overUDP.Load(), overTCP.Load()}; got != want {
				t.Errorf("%v addresses at the relay over UDP and TCP, want %v", got, want)
			}
		})
	}
}

// The switch is linked into the engine. A binary that is not a test's is built here and asks for it, and
// must be refused before anything is set.
func TestNothingButATestOffersMachines(t *testing.T) {
	parallel(t)
	bin := filepath.Join(t.TempDir(), "offermachines")
	if out, err := exec.Command("go", "build", "-o", bin, "./testdata/offermachines").CombinedOutput(); err != nil {
		t.Fatalf("go build: %v\n%s", err, out)
	}
	out, err := exec.Command(bin).CombinedOutput()
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != 3 || !strings.Contains(string(out), "refused: host: OfferMachines outside a test") {
		t.Errorf("a program that is no test offers them: %v\n%s", err, out)
	}
	if slices.Max(supportedProto) >= wire.VersionMachines {
		t.Errorf("a release offers %v", supportedProto)
	}
}
