// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package dial

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"

	swsp "github.com/lem-app/lem/internal/engine/protocol"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func withFingerprint(sdp string, fp protocol.Fingerprint) string {
	hex := make([]string, len(fp))
	for i, b := range fp {
		hex[i] = fmt.Sprintf("%02X", b)
	}
	return regexp.MustCompile(`a=fingerprint:sha-256 [0-9A-F:]+`).ReplaceAllString(sdp, "a=fingerprint:sha-256 "+strings.Join(hex, ":"))
}

func (n *near) echoes(st *Stream, size int) {
	n.t.Helper()
	want := make([]byte, size)
	_, _ = rand.Read(want)
	wrote := make(chan error, 1)
	go func() {
		_, err := st.Write(want)
		wrote <- err
	}()
	got := make([]byte, size)
	if _, err := io.ReadFull(st, got); err != nil {
		n.t.Fatalf("the echo: %v", err)
	}
	if err := soon(n.t, "the end of the write", wrote); err != nil || !bytes.Equal(got, want) {
		n.t.Fatalf("%d bytes came back otherwise: %v", size, err)
	}
}

// Three windows both ways, so that each side has to renew the other's.
func TestAStreamCarriesBytesBothWays(t *testing.T) {
	t.Parallel()
	n := newNear(t, nil)
	st := n.opened(accessID)
	n.echoes(st, 3*swsp.InitialStreamWindow+1)
	if n.d.State(accessID) != Connected || n.d.State(otherID) != Idle {
		t.Errorf("states %d and %d", n.d.State(accessID), n.d.State(otherID))
	}
	if err := st.CloseWrite(); err != nil {
		t.Fatal(err)
	}
	if rest, err := io.ReadAll(st); err != nil || len(rest) != 0 {
		t.Errorf("after the end of both: %d bytes, %v", len(rest), err)
	}
	if _, err := st.Write([]byte("x")); err == nil {
		t.Error("a write after the end was taken")
	}
	if err := st.Close(); err != nil {
		t.Error(err)
	}
	for _, f := range n.far.frames() {
		if bytes.Contains(f.Payload, []byte("stream_reset")) {
			t.Errorf("a stream both sides ended was reset: %s", f.Payload)
		}
	}
	if m := sentOf[*wire.PeerEstablished](n.far); len(m) != 1 {
		t.Errorf("%d reports that it was made", len(m))
	}
}

func TestAllWhoAskShareOneConnection(t *testing.T) {
	t.Parallel()
	n := newNear(t, nil)
	var all sync.WaitGroup
	for range 20 {
		all.Add(1)
		go func() {
			defer all.Done()
			st, err := n.open(accessID)
			if err != nil {
				t.Error(err)
				return
			}
			_, _ = st.Write([]byte("hello"))
			b := make([]byte, 5)
			if _, err := io.ReadFull(st, b); err != nil || string(b) != "hello" {
				t.Errorf("%q %v", b, err)
			}
		}()
	}
	all.Wait()
	if asked := sentOf[*wire.PeerConnect](n.far); len(asked) != 1 {
		t.Errorf("asked %d times", len(asked))
	}
	n.opened(otherID)
	if asked := sentOf[*wire.PeerConnect](n.far); len(asked) != 2 || asked[0].CNF == asked[1].CNF || asked[0].RID == asked[1].RID {
		t.Errorf("under another record: %+v", asked)
	}
}

func TestAnotherMachineThanTheOwnersIsRefusedAsChanged(t *testing.T) {
	t.Parallel()
	for name, bend := range map[string]func(*near){
		"another key": func(n *near) {
			_, id := newKey(t)
			for _, r := range n.records {
				r.KeyID = id
				n.records[r.ID] = r
			}
		},
		"another version of the key": func(n *near) { n.far.named = func(m *wire.PeerConnection) { m.HostKey.KeyVersion++ } },
		"another label":              func(n *near) { n.far.named = func(m *wire.PeerConnection) { m.HostKey.Alg = "ed25519" } },
		"the key it names did not sign": func(n *near) {
			other, _ := newKey(t)
			right := n.far.key
			n.far.named = func(m *wire.PeerConnection) { m.HostKey.Key, _ = publicKey(t, right) }
			n.far.key = other
		},
		"a certificate it did not sign": func(n *near) {
			_, other, err := newCertificate()
			if err != nil {
				t.Fatal(err)
			}
			n.far.offers = func(m *wire.PeerOffer, _ bool) { m.SDP = withFingerprint(m.SDP, other) }
		},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			n := newNear(t, bend)
			if _, err := n.open(accessID); !errors.Is(err, ErrChanged) {
				t.Fatalf("%v", err)
			}
			if got := sentOf[*wire.PeerAnswer](n.far); len(got) != 0 {
				t.Errorf("it was answered: %+v", got)
			}
			if n.d.State(accessID) != Changed {
				t.Errorf("shown as %d", n.d.State(accessID))
			}
			n.clock.Advance(2 * BackoffMin)
			n.far.asked = func(m *wire.PeerConnect) any { return &wire.PeerError{RID: m.RID, Code: "unavailable"} }
			if _, err := n.open(accessID); !errors.As(err, new(*RefusedError)) || n.d.State(accessID) != Changed {
				t.Errorf("off afterwards: %v, shown as %d", err, n.d.State(accessID))
			}
		})
	}
}

// The library's own look is taken away, so that this machine's is what refuses.
func TestNothingIsSentToAMachineUnderAnotherCertificate(t *testing.T) {
	t.Parallel()
	n := newNear(t, func(n *near) {
		n.trusting = true
		_, other, err := newCertificate()
		if err != nil {
			t.Fatal(err)
		}
		n.far.names = &other
	})
	if _, err := n.open(accessID); !errors.Is(err, errCertificate) {
		t.Fatalf("%v", err)
	}
	n.until("the report of the end", func() bool { return len(sentOf[*wire.PeerClosed](n.far)) == 1 })
	if got := n.far.frames(); len(got) != 0 || len(sentOf[*wire.PeerEstablished](n.far)) != 0 || len(sentOf[*wire.PeerConnect](n.far)) != 1 {
		t.Errorf("it was sent %v; this machine said %s", got, n.far.said())
	}
}

func TestWhatIsNotTheStreamProtocolEndsTheConnection(t *testing.T) {
	t.Parallel()
	hello := func(c *farConn) { c.control(map[string]any{"type": "session.hello", "cid": c.cid}) }
	for name, bend := range map[string]func(*far){
		"no hello": func(f *far) {
			f.opens = func(c *farConn) bool {
				c.control(map[string]any{"type": "ready", "negotiated_version": 4})
				return true
			}
		},
		"the hello of another connection": func(f *far) {
			f.opens = func(c *farConn) bool {
				c.control(map[string]any{"type": "session.hello", "cid": newID()})
				return true
			}
		},
		"a stream before the session is ready": func(f *far) {
			f.opens = func(c *farConn) bool {
				hello(c)
				_ = c.dc.Send(swsp.BuildFrame(1, swsp.FlagSYN, []byte("{}")))
				return true
			}
		},
		"an earlier version": func(f *far) {
			f.opens = func(c *farConn) bool {
				hello(c)
				c.control(map[string]any{"type": "ready", "negotiated_version": 3})
				return true
			}
		},
		"a channel of another name": func(f *far) { f.label = "files" },
		"a second channel": func(f *far) {
			f.opens = func(c *farConn) bool {
				if _, err := c.pc.CreateDataChannel("http", nil); err != nil {
					t.Error(err)
				}
				return true
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			n := newNear(t, func(n *near) { bend(n.far) })
			if _, err := n.open(accessID); !errors.Is(err, errProtocol) {
				t.Errorf("%v", err)
			}
		})
	}
}

func TestAConnectionWithNoStreamCloses(t *testing.T) {
	t.Parallel()
	n := newNear(t, nil)
	first, second := n.opened(accessID), n.opened(accessID)
	n.clock.Advance(10 * time.Minute)
	n.echoes(first, 10)
	_ = first.Close()
	n.clock.Advance(10 * time.Minute)
	n.echoes(second, 10)
	_ = second.Close()
	n.clock.Advance(5*time.Minute - time.Second)
	if n.d.State(accessID) != Connected {
		t.Fatal("closed before its time")
	}
	third := n.opened(accessID)
	_ = third.Close()
	n.clock.Advance(5*time.Minute - time.Second)
	if n.d.State(accessID) != Connected {
		t.Fatal("the time was not counted anew from the last stream")
	}
	n.clock.Advance(time.Second)
	n.until("the end", func() bool { return n.d.State(accessID) == Idle })
	if m := sentOf[*wire.PeerClosed](n.far); len(m) != 1 || m[0].Reason != "peer" {
		t.Errorf("reported %+v", m)
	}
	n.echoes(n.opened(accessID), 10)
	if asked := sentOf[*wire.PeerConnect](n.far); len(asked) != 2 || asked[1].Transport != "auto" {
		t.Errorf("%+v", asked)
	}
}

func TestFailedAttemptsBackOff(t *testing.T) {
	t.Parallel()
	n := newNear(t, nil)
	wait := 0
	n.far.asked = func(m *wire.PeerConnect) any {
		if wait != 0 {
			return &wire.PeerError{RID: m.RID, Code: "limited", Wait: wait}
		}
		return &wire.PeerError{RID: m.RID, Code: "not_found"}
	}
	asked := func() int { return len(sentOf[*wire.PeerConnect](n.far)) }
	refused := func(times int) {
		t.Helper()
		var no *RefusedError
		if _, err := n.open(accessID); !errors.As(err, &no) || asked() != times {
			t.Fatalf("%v, asked %d times, want %d", err, asked(), times)
		}
	}
	times := 0
	for _, s := range []int{1, 2, 4, 8, 16, 32, 60, 60} {
		times++
		refused(times)
		after := time.Duration(s) * time.Second
		n.clock.Advance(after*8/10 - time.Millisecond)
		refused(times)
		n.clock.Advance(after*4/10 + 2*time.Millisecond)
	}
	wait = 300
	times++
	refused(times)
	n.clock.Advance(299 * time.Second)
	refused(times)
	n.clock.Advance(time.Second)
	n.far.asked = nil
	st := n.opened(accessID)
	_ = st.Close()
	n.clock.Advance(IdleFor)
	n.until("the end", func() bool { return n.d.State(accessID) == Idle })
	wait, n.far.asked = 0, func(m *wire.PeerConnect) any { return &wire.PeerError{RID: m.RID, Code: "held"} }
	times += 2
	refused(times)
	n.clock.Advance(1200*time.Millisecond + 1)
	refused(times + 1)
}

func TestJitterStaysNearTheWait(t *testing.T) {
	seen := map[time.Duration]bool{}
	for range 1000 {
		d := jitter(time.Second)
		if d < 800*time.Millisecond || d > 1200*time.Millisecond {
			t.Fatalf("%s", d)
		}
		seen[d] = true
	}
	if len(seen) < 100 {
		t.Errorf("%d different waits in 1000", len(seen))
	}
}

func TestTheRelayIsAskedForAfterADirectAttemptFailed(t *testing.T) {
	t.Parallel()
	n := newNear(t, func(n *near) {
		n.far.mute.Store(true)
		n.far.named = func(m *wire.PeerConnection) {
			m.ICEServers = []wire.ICEServer{{URLs: []string{"turn:127.0.0.1:9?transport=udp"}, Username: "u", Credential: "c"}}
		}
	})
	failed := n.opening(accessID)
	asked := func(times int) *wire.PeerConnect {
		t.Helper()
		n.until("a request", func() bool { return len(sentOf[*wire.PeerConnect](n.far)) == times })
		return sentOf[*wire.PeerConnect](n.far)[times-1]
	}
	if m := asked(1); m.Transport != "auto" {
		t.Fatalf("first asked for %q", m.Transport)
	}
	n.until("the answer", func() bool { return len(sentOf[*wire.PeerAnswer](n.far)) == 1 })
	direct := n.d.named(n.far.connections()[0].cid)
	n.clock.Advance(9 * time.Second)
	if direct.ctx.Err() != nil {
		t.Fatal("the direct attempt was given up before its time")
	}
	n.clock.Advance(time.Second)
	if direct.ctx.Err() == nil {
		t.Fatal("the direct attempt goes on past its time")
	}
	n.until("the wait", func() bool { return n.clock.waits(BackoffMin * 12 / 10) })
	if got := len(sentOf[*wire.PeerConnect](n.far)); got != 1 {
		t.Fatalf("asked again at once, %d times", got)
	}
	n.clock.Advance(BackoffMin * 12 / 10)
	if m := asked(2); m.Transport != "relay" {
		t.Errorf("then asked for %q", m.Transport)
	}
	n.until("the second answer", func() bool { return len(sentOf[*wire.PeerAnswer](n.far)) == 2 })
	n.clock.Advance(relayAfter + time.Second)
	if c := n.d.named(n.far.connections()[1].cid); c == nil || c.ctx.Err() != nil {
		t.Fatal("the attempt over the relay was given up before its time")
	}
	n.clock.Advance(protocol.HandshakeDeadline)
	if err := soon(t, "the end of the attempt", failed); err == nil {
		t.Error("a stream with no path")
	}
	if got := len(sentOf[*wire.PeerConnect](n.far)); got != 2 {
		t.Errorf("asked %d times in one attempt", got)
	}
	n.until("no candidate but a relay's", func() bool { return len(sentOf[*wire.PeerClosed](n.far)) == 2 })
	relay := sentOf[*wire.PeerClosed](n.far)[1].CID
	for _, m := range sentOf[*wire.PeerICE](n.far) {
		if m.CID == relay && m.Candidate != "" {
			t.Errorf("over the relay alone it offered %q", m.Candidate)
		}
	}
}

func TestADirectAttemptHasAllTheTimeThereIsWhereNoRelayIsOffered(t *testing.T) {
	t.Parallel()
	n := newNear(t, func(n *near) { n.far.mute.Store(true) })
	n.opening(accessID)
	n.until("the answer", func() bool { return len(sentOf[*wire.PeerAnswer](n.far)) == 1 })
	n.clock.Advance(protocol.HandshakeDeadline - time.Second)
	if c := n.d.named(n.far.connections()[0].cid); c == nil || c.ctx.Err() != nil {
		t.Fatal("given up before its time")
	}
	n.clock.Advance(time.Second)
	n.until("the end of the attempt", func() bool { return len(sentOf[*wire.PeerClosed](n.far)) == 1 })
}

func TestARequestRefusedIsNotTriedOverTheRelay(t *testing.T) {
	t.Parallel()
	for _, code := range []string{"not_found", "held", "unavailable"} {
		n := newNear(t, func(n *near) {
			n.far.asked = func(m *wire.PeerConnect) any { return &wire.PeerError{RID: m.RID, Code: code} }
		})
		var no *RefusedError
		if _, err := n.open(accessID); !errors.As(err, &no) || no.Code != code {
			t.Errorf("%v, want %s", err, code)
		}
		if asked := sentOf[*wire.PeerConnect](n.far); len(asked) != 1 {
			t.Errorf("%s: asked %d times", code, len(asked))
		}
	}
}

func TestAccessThatEndsTakesItsConnectionWithIt(t *testing.T) {
	t.Parallel()
	for name, end := range map[string]func(n *near){
		"told":        func(n *near) { n.forget(accessID); n.d.Recheck() },
		"by its time": func(n *near) { n.forget(accessID); n.clock.Advance(n.again) },
		"another in its place, told": func(n *near) {
			n.mu.Lock()
			r := n.records[accessID]
			r.Resource += "X"
			n.records[accessID] = r
			n.mu.Unlock()
			n.d.Recheck()
		},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			n := newNear(t, func(n *near) { n.again = time.Minute })
			st, other := n.opened(accessID), n.opened(otherID)
			end(n)
			if _, err := st.Read(make([]byte, 1)); !errors.Is(err, ErrEnded) {
				t.Errorf("the open stream: %v", err)
			}
			if _, err := st.Write([]byte("x")); !errors.Is(err, ErrEnded) {
				t.Errorf("a write to it: %v", err)
			}
			n.until("the report of the end", func() bool { return len(sentOf[*wire.PeerClosed](n.far)) == 1 })
			if m := sentOf[*wire.PeerClosed](n.far)[0]; m.Reason != "revoked" || m.CID != n.far.connections()[0].cid {
				t.Errorf("%+v", m)
			}
			n.echoes(other, 10)
			if strings.HasPrefix(name, "another") {
				return
			}
			if _, err := n.open(accessID); !errors.Is(err, ErrEnded) {
				t.Errorf("opened again: %v", err)
			}
			if asked := sentOf[*wire.PeerConnect](n.far); len(asked) != 2 {
				t.Errorf("asked %d times", len(asked))
			}
		})
	}
}

func TestAccessThatEndsStopsAnAttempt(t *testing.T) {
	t.Parallel()
	n := newNear(t, func(n *near) { n.far.mute.Store(true) })
	failed := n.opening(accessID)
	n.until("the answer", func() bool { return len(sentOf[*wire.PeerAnswer](n.far)) == 1 })
	n.forget(accessID)
	n.d.Recheck()
	if err := soon(t, "the end of the attempt", failed); !errors.Is(err, ErrEnded) {
		t.Errorf("%v", err)
	}
	// Given again, it is asked for at once: it was no failure.
	n.far.mute.Store(false)
	n.mu.Lock()
	r := n.records[otherID]
	r.ID = accessID
	n.records[accessID] = r
	n.mu.Unlock()
	n.echoes(n.opened(accessID), 10)
}

func TestAnAttemptEndsWithTheControlSessionAndAConnectionDoesNot(t *testing.T) {
	t.Parallel()
	n := newNear(t, nil)
	st := n.opened(accessID)
	n.far.mute.Store(true)
	failed := n.opening(otherID)
	n.until("the answer", func() bool { return len(sentOf[*wire.PeerAnswer](n.far)) == 2 })
	n.d.Online(false)
	if err := soon(t, "the end of the attempt", failed); !errors.Is(err, ErrOffline) {
		t.Errorf("in mid-handshake: %v", err)
	}
	n.echoes(st, 10)
	n.echoes(n.opened(accessID), 10)
	if _, err := n.open(otherID); !errors.Is(err, ErrOffline) {
		t.Errorf("a new one: %v", err)
	}
	n.d.Online(true)
	n.echoes(st, 10)
	n.far.mute.Store(false)
	n.clock.Advance(2 * BackoffMin)
	n.echoes(n.opened(otherID), 10)
}

func TestAnAttemptTakesNoMoreThanItsProtocolBrings(t *testing.T) {
	t.Parallel()
	for name, flood := range map[string]func(n *near, c *farConn){
		"candidates": func(n *near, c *farConn) {
			for range wire.MaxICEPerCID + 1 {
				n.d.Handle(&wire.PeerICE{CID: c.cid, Candidate: ""})
			}
		},
		"a second offer": func(n *near, c *farConn) {
			n.d.Handle(&wire.PeerOffer{CID: c.cid, SDP: c.pc.LocalDescription().SDP, HP: n.far.proves(c, c.fp)})
		},
		"a restart unasked": func(n *near, c *farConn) { n.d.Handle(&wire.PeerRestart{CID: c.cid}) },
		"a second name": func(n *near, c *farConn) {
			n.d.Handle(&wire.PeerConnection{RID: c.ask.RID, CID: newID(), Permit: c.permit, Transport: "auto"})
		},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			n := newNear(t, nil)
			st := n.opened(accessID)
			flood(n, n.far.connections()[0])
			if _, err := st.Read(make([]byte, 1)); err == nil || errors.Is(err, io.EOF) || errors.Is(err, net.ErrClosed) {
				t.Errorf("the stream: %v", err)
			}
			n.d.mu.Lock()
			left := len(n.d.conns)
			n.d.mu.Unlock()
			n.until("nothing left of it", func() bool { n.d.mu.Lock(); left = len(n.d.conns); n.d.mu.Unlock(); return left == 0 })
		})
	}
}

func TestAFullInboxEndsTheAttempt(t *testing.T) {
	t.Parallel()
	busy, on := make(chan struct{}), make(chan struct{})
	n := newNear(t, func(n *near) {
		n.certificate = func() (webrtc.Certificate, protocol.Fingerprint, error) {
			close(busy)
			<-on
			return newCertificate()
		}
	})
	failed := n.opening(accessID)
	soon(t, "the attempt", busy)
	n.d.mu.Lock()
	rid := slices.Collect(maps.Keys(n.d.conns))[0]
	n.d.mu.Unlock()
	for range 201 {
		n.d.Handle(&wire.PeerError{RID: rid, Code: "held"})
	}
	close(on)
	if err := soon(t, "the end of the attempt", failed); !errors.Is(err, errSignaling) {
		t.Errorf("%v", err)
	}
}

// The control plane chooses when it names a connection: whether that comes before the end of the attempt, with it
// or after it, it is told that the connection it holds is over.
func TestAConnectionNamedAsItsAttemptEndsIsReportedClosed(t *testing.T) {
	t.Parallel()
	n := newNear(t, nil)
	// The two meet between two locks, so once is not enough.
	const rounds = 5000
	named := map[string]bool{}
	for range rounds {
		c := newConn(n.d, &call{rec: n.records[accessID], ctx: t.Context()}, protocol.TransportAuto)
		n.d.asks(c)
		m := &wire.PeerConnection{RID: c.rid, CID: newID()}
		named[m.CID] = true
		var both sync.WaitGroup
		both.Go(func() { n.d.Handle(m) })
		both.Go(func() { _ = c.finish(errLate) })
		both.Wait()
	}
	n.until("the reports", func() bool { return len(sentOf[*wire.PeerClosed](n.far)) >= rounds })
	for _, m := range sentOf[*wire.PeerClosed](n.far) {
		delete(named, m.CID)
	}
	if len(named) > 0 {
		t.Errorf("%d connections were never reported closed", len(named))
	}
}

func TestOneNameIsNotTakenForTwoConnections(t *testing.T) {
	t.Parallel()
	n := newNear(t, func(n *near) {
		n.far.asked = func(m *wire.PeerConnect) any {
			if m.Grant == otherID {
				return &wire.PeerConnection{RID: m.RID, CID: n.far.connections()[0].cid, Transport: m.Transport}
			}
			return nil
		}
	})
	n.opened(accessID)
	first := n.far.connections()[0].cid
	held := n.d.named(first)
	if err := soon(t, "the end of the attempt", n.opening(otherID)); err == nil || errors.Is(err, ErrChanged) {
		t.Errorf("the second: %v", err)
	}
	if got := n.d.named(first); got == nil || got != held {
		t.Error("the first is not found by its name any more")
	}
	if got := sentOf[*wire.PeerClosed](n.far); len(got) != 0 {
		t.Errorf("the first was reported closed: %+v", got[0])
	}
}

func TestARefusalIsAnsweredByACloseOnlyWhereAConnectionWasMade(t *testing.T) {
	t.Parallel()
	n := newNear(t, func(n *near) { n.far.asked = func(*wire.PeerConnect) any { return nil } })
	st := n.opened(accessID)
	made := n.far.connections()[0]
	n.far.mute.Store(true)
	n.opening(otherID)
	n.until("the answer", func() bool { return len(sentOf[*wire.PeerAnswer](n.far)) == 2 })
	n.d.Handle(&wire.PeerError{CID: n.far.connections()[1].cid, Code: "rejected"})
	n.until("the end of the attempt", func() bool { return n.clock.waits(BackoffMin * 12 / 10) })
	n.lost(made)
	n.until("the ask", func() bool { return len(sentOf[*wire.PeerRestart](n.far)) == 1 })
	n.d.Handle(&wire.PeerError{CID: made.cid, Code: "rejected"})
	if _, err := st.Read(make([]byte, 1)); !errors.As(err, new(*RefusedError)) {
		t.Errorf("%v", err)
	}
	n.until("the report", func() bool { return len(sentOf[*wire.PeerClosed](n.far)) > 0 })
	if got := sentOf[*wire.PeerClosed](n.far); len(got) != 1 || got[0].CID != made.cid {
		t.Errorf("this machine sent %s", n.far.said())
	}
}

func TestAConnectionTheOtherMachineClosesBeforeItIsMadeIsReportedClosed(t *testing.T) {
	t.Parallel()
	n := newNear(t, func(n *near) {
		n.far.opens = func(c *farConn) bool {
			_ = c.dc.Close()
			return true
		}
	})
	failed := n.opening(accessID)
	n.until("the report", func() bool { return len(sentOf[*wire.PeerClosed](n.far)) == 1 })
	if got, want := sentOf[*wire.PeerClosed](n.far)[0].CID, n.far.connections()[0].cid; got != want {
		t.Errorf("closed %q, want %q", got, want)
	}
	n.until("the wait", func() bool { return n.clock.waits(BackoffMin * 12 / 10) })
	n.clock.Advance(BackoffMin * 12 / 10)
	n.until("the second answer", func() bool { return len(sentOf[*wire.PeerAnswer](n.far)) == 2 })
	n.clock.Advance(protocol.HandshakeDeadline)
	if err := soon(t, "the end of the attempt", failed); err == nil {
		t.Error("a stream over a connection that was closed")
	}
	asked := sentOf[*wire.PeerConnect](n.far)
	if len(asked) != 2 || asked[0].Transport != "auto" || asked[1].Transport != "relay" {
		t.Errorf("this machine sent %s, want one ask more, for the relay", n.far.said())
	}
}

func TestConnectionsEndWithTheDialler(t *testing.T) {
	t.Parallel()
	n := newNear(t, nil)
	st := n.opened(accessID)
	n.far.mute.Store(true)
	failed := n.opening(otherID)
	n.until("the answer", func() bool { return len(sentOf[*wire.PeerAnswer](n.far)) == 2 })
	n.closes()
	if _, err := st.Read(make([]byte, 1)); !errors.Is(err, ErrStopped) {
		t.Errorf("a stream: %v", err)
	}
	if err := soon(t, "the end of the attempt", failed); !errors.Is(err, ErrStopped) {
		t.Errorf("an attempt: %v", err)
	}
	if _, err := n.open(accessID); !errors.Is(err, ErrStopped) {
		t.Errorf("asked again: %v", err)
	}
	n.until("both reports", func() bool { return len(sentOf[*wire.PeerClosed](n.far)) == 2 })
}

// Together more than the connection holds, so that each has to wait for what the other machine acknowledges.
func TestManyWritersShareWhatAConnectionHolds(t *testing.T) {
	t.Parallel()
	n := newNear(t, nil)
	var all sync.WaitGroup
	for range 8 {
		st := n.opened(accessID)
		all.Go(func() {
			sent := make(chan error, 1)
			go func() { _, err := st.Write(make([]byte, 2*swsp.InitialStreamWindow)); sent <- err }()
			_, err := io.CopyN(io.Discard, st, 2*swsp.InitialStreamWindow)
			if err := errors.Join(err, <-sent); err != nil {
				t.Error(err)
			}
		})
	}
	all.Wait()
}

func (n *near) lost(c *farConn) {
	n.d.named(c.cid).push(iceState(webrtc.ICEConnectionStateDisconnected))
}

func TestARestartKeepsTheConnectionAndItsStreams(t *testing.T) {
	t.Parallel()
	n := newNear(t, nil)
	st := n.opened(accessID)
	c := n.far.connections()[0]
	for range 2 {
		c.control(map[string]any{"type": "session.ping", "n": "BBBBBBBBBBBBBBBBBBBBBB"})
		n.echoes(st, 1) // which comes after the question
		n.lost(c)
		select {
		case pong := <-c.pongs:
			if pong != "AAAAAAAAAAAAAAAAAAAAAA" {
				t.Fatalf("answered %q, which is not the restart's question", pong)
			}
		case <-time.After(waitLong):
			t.Fatalf("no answer after a restart; this machine sent %s", n.far.said())
		}
		n.echoes(st, 100_000)
		n.clock.Advance(restartEvery)
	}
	if got := len(sentOf[*wire.PeerRestart](n.far)); got != 2 || len(sentOf[*wire.PeerConnect](n.far)) != 1 {
		t.Errorf("%d restarts; this machine sent %s", got, n.far.said())
	}
}

func TestARestartIsOfferedByTheSameMachineUnderTheSameCertificate(t *testing.T) {
	t.Parallel()
	_, other, err := newCertificate()
	if err != nil {
		t.Fatal(err)
	}
	for name, c := range map[string]struct {
		bend func(n *near, m *wire.PeerOffer)
		want error
	}{
		"another certificate, signed": {func(n *near, m *wire.PeerOffer) {
			m.SDP, m.HP = withFingerprint(m.SDP, other), n.far.proves(n.far.connections()[0], other)
		}, errCertificate},
		"not signed": {func(_ *near, m *wire.PeerOffer) { m.HP = strings.Repeat("A", 86) }, ErrChanged},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			n := newNear(t, func(n *near) {
				n.far.offers = func(m *wire.PeerOffer, restart bool) {
					if restart {
						c.bend(n, m)
					}
				}
			})
			st := n.opened(accessID)
			n.lost(n.far.connections()[0])
			if _, err := st.Read(make([]byte, 1)); !errors.Is(err, c.want) {
				t.Errorf("%v", err)
			}
			if got := sentOf[*wire.PeerAnswer](n.far); len(got) != 1 {
				t.Errorf("answered %d times", len(got))
			}
		})
	}
}

func TestARestartFollowsTheBrowsersRules(t *testing.T) {
	t.Parallel()
	unanswered := func(n *near) { n.far.asked = func(*wire.PeerConnect) any { return nil } }
	restarts := func(n *near) int { return len(sentOf[*wire.PeerRestart](n.far)) }
	ends := func(t *testing.T, n *near, st *Stream) {
		t.Helper()
		if _, err := st.Read(make([]byte, 1)); !errors.Is(err, errPathLost) {
			t.Errorf("%v", err)
		}
	}
	t.Run("nobody takes it", func(t *testing.T) {
		t.Parallel()
		n := newNear(t, unanswered)
		st := n.opened(accessID)
		n.lost(n.far.connections()[0])
		n.until("the ask", func() bool { return restarts(n) == 1 })
		n.clock.Advance(restartAccept)
		ends(t, n, st)
	})
	t.Run("taken, and no offer", func(t *testing.T) {
		t.Parallel()
		n := newNear(t, unanswered)
		st := n.opened(accessID)
		c := n.far.connections()[0]
		n.lost(c)
		n.until("the ask", func() bool { return restarts(n) == 1 })
		n.d.Handle(&wire.PeerRestart{CID: c.cid, ICEServers: []wire.ICEServer{}})
		n.until("the longer wait", func() bool { return n.clock.waits(restartTimeout) && !n.clock.waits(restartAccept) })
		n.clock.Advance(restartTimeout - time.Second)
		n.echoes(st, 10)
		n.clock.Advance(time.Second)
		ends(t, n, st)
	})
	t.Run("the control session away", func(t *testing.T) {
		t.Parallel()
		n := newNear(t, nil)
		st := n.opened(accessID)
		c := n.far.connections()[0]
		n.d.Online(false)
		n.lost(c)
		n.until("the wait", func() bool { return n.clock.waits(restartStart) })
		n.clock.Advance(restartStart - time.Second)
		if restarts(n) != 0 {
			t.Fatal("asked with no session")
		}
		n.d.Online(true)
		soon(t, "the answer after a restart", c.pongs)
		n.echoes(st, 10)
		n.d.Online(false)
		n.lost(c)
		n.until("the wait again", func() bool { return n.clock.waits(restartStart) })
		n.clock.Advance(restartStart)
		ends(t, n, st)
	})
	t.Run("a path that comes back by itself", func(t *testing.T) {
		t.Parallel()
		n := newNear(t, nil)
		st := n.opened(accessID)
		c := n.far.connections()[0]
		n.d.Online(false)
		n.lost(c)
		n.until("the wait", func() bool { return n.clock.waits(restartStart) })
		n.d.named(c.cid).push(iceState(webrtc.ICEConnectionStateConnected))
		n.until("no wait", func() bool { return !n.clock.waits(restartStart) })
		n.d.Online(true)
		n.clock.Advance(restartStart)
		n.echoes(st, 10)
		if restarts(n) != 0 {
			t.Error("asked for a restart of a path that works")
		}
	})
	t.Run("too many", func(t *testing.T) {
		t.Parallel()
		n := newNear(t, nil)
		st := n.opened(accessID)
		c := n.far.connections()[0]
		for i := range 6 {
			n.lost(c)
			soon(t, "the answer after a restart", c.pongs)
			if i == 0 {
				n.lost(c)
				n.until("the wait for its turn", func() bool { return n.clock.waits(restartEvery) })
				if restarts(n) != 1 {
					t.Fatal("asked twice at once")
				}
				n.clock.Advance(restartEvery)
				soon(t, "the answer after a restart", c.pongs)
			}
			n.clock.Advance(restartEvery)
			if i == 4 {
				break
			}
		}
		n.lost(c)
		ends(t, n, st)
		if restarts(n) != 6 {
			t.Errorf("%d restarts", restarts(n))
		}
	})
}

// The rules are the browser's: its numbers are read where it has them.
func TestTheNumbersAreTheDashboards(t *testing.T) {
	src, err := os.ReadFile("../../../web/dashboard/src/runtime/connection.ts")
	if err != nil {
		t.Fatal(err)
	}
	for name, want := range map[string]int64{
		"RESTART_START_MS": restartStart.Milliseconds(), "RESTART_ACCEPT_MS": restartAccept.Milliseconds(),
		"RESTART_TIMEOUT_MS": restartTimeout.Milliseconds(), "RESTART_EVERY_MS": restartEvery.Milliseconds(),
		"RESTARTS_MAX": restartsMost, "RESTARTS_WINDOW_MS": restartsWithin.Milliseconds(),
		"AUTO_FALLBACK_MS": relayAfter.Milliseconds(),
	} {
		m := regexp.MustCompile(`(?m)^export const ` + name + ` = ([0-9_]+);`).FindSubmatch(src)
		if m == nil {
			t.Errorf("%s is not there", name)
			continue
		}
		if got, _ := strconv.ParseInt(strings.ReplaceAll(string(m[1]), "_", ""), 10, 64); got != want {
			t.Errorf("%s is %d there and %d here", name, got, want)
		}
	}
}

func TestOpenEndsWithItsContext(t *testing.T) {
	t.Parallel()
	n := newNear(t, func(n *near) { n.far.mute.Store(true) })
	ctx, stop := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { _, err := n.d.Open(ctx, accessID); done <- err }()
	n.until("the request", func() bool { return len(sentOf[*wire.PeerConnect](n.far)) == 1 })
	stop()
	if err := soon(t, "the end of the request", done); !errors.Is(err, context.Canceled) {
		t.Errorf("%v", err)
	}
}
