// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"errors"
	"maps"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock/locktest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const (
	otherGuestSub = "u_guest_2"
	otherShareID  = "shr_01JDX5Q0Z8K3M4N5P6R7S8T9VT"

	ownerTerminal  = "the owner's terminal"
	ownerApp       = "the owner's app"
	ownerHandshake = "the owner's, in its handshake"
	ownerElsewhere = "the owner's, in another browser"
	oneGuest       = "a guest's view"
	otherGuest     = "another guest's view"
	oneMachine     = "a machine's"
	otherMachine   = "another machine's"
)

func (r *lockRig) shareWith(id, sub string, life time.Duration) {
	r.res.setShare(protocol.Share{ID: id, Subject: sub, Resource: protocol.Ref{Kind: protocol.KindTerminal, ID: trmA},
		Role: protocol.RoleTerminalViewer, NotAfter: r.cp.cpNow().Add(life)})
}

func viewerOf(id, sub string) browserOpts {
	return browserOpts{res: trmA, permitMut: func(c *protocol.ConnectionClaims) {
		c.Subject, c.Version, c.Grant, c.Action = sub, protocol.PermitVersionGuest, id, protocol.ActTerminalView
	}}
}

type accessRig struct {
	*lockRig
	conns  map[string]*browser
	device device
}

func (r *accessRig) guestsConnect() {
	r.shareWith(shareID, guestSub, time.Hour)
	r.shareWith(otherShareID, otherGuestSub, time.Hour)
	r.conns[oneGuest] = r.establish(viewerOf(shareID, guestSub))
	r.conns[otherGuest] = r.establish(viewerOf(otherShareID, otherGuestSub))
}

func (r *accessRig) open() (names []string) {
	for name, b := range r.conns {
		if r.engine.conn(b.cid) != nil {
			names = append(names, name)
		}
	}
	slices.Sort(names)
	return names
}

// What ends is ended by the event alone: no word to the machine follows it.
func (r *accessRig) endedOnly(ends []string) {
	r.t.Helper()
	left := slices.DeleteFunc(slices.Sorted(maps.Keys(r.conns)), func(n string) bool { return slices.Contains(ends, n) })
	for deadline := time.Now().Add(waitLong); len(r.open()) > len(left) && time.Now().Before(deadline); {
		time.Sleep(10 * time.Millisecond)
	}
	if got := r.open(); !slices.Equal(got, left) {
		r.t.Fatalf("left %q, want %q", got, left)
	}
	for _, name := range left {
		if name == ownerHandshake {
			continue
		}
		b, syn := r.conns[name], terminalSYN(trmA)
		switch name {
		case oneMachine, otherMachine:
			if _, live := r.engine.conn(b.cid).lease.Grant(); !live {
				r.t.Fatalf("%s, which nothing ended, has no lease", name)
			}
			continue
		case ownerApp:
			if status, _, _ := b.get(1, "/hello"); status != 200 {
				r.t.Fatalf("%s, which nothing ended: %d", name, status)
			}
			continue
		case oneGuest, otherGuest:
			syn = viewSYN(trmA)
		}
		if _, reset := b.open(1, syn); reset != nil {
			r.t.Fatalf("%s, which nothing ended: %+v", name, reset)
		}
	}
	if got := r.open(); !slices.Equal(got, left) {
		r.t.Fatalf("a moment later %q are left, want %q", got, left)
	}
}

func (r *accessRig) revokes(m wire.PolicyRevoke) {
	m.Envelope = env()
	if m.PermitIDs == nil {
		m.PermitIDs = []string{}
	}
	r.session().send(&m)
}

func everyoneConnected(t *testing.T, o harnessOpts) *accessRig {
	t.Helper()
	r := &accessRig{lockRig: newLockRig(t, o), conns: map[string]*browser{}, device: newDevice(t)}
	r.barrier()
	r.machinesOn()
	r.conns[ownerTerminal] = r.establish(browserOpts{res: trmA})
	r.conns[ownerApp] = r.establish(browserOpts{res: appA})
	r.guestsConnect()
	r.res.link(r.device.grant(linkID, r.cp.cpNow().Add(time.Hour)))
	r.res.link(r.device.grant(otherLinkID, r.cp.cpNow().Add(time.Hour)))
	r.conns[oneMachine] = r.establish(r.device.asks(linkID))
	r.conns[otherMachine] = r.establish(r.device.asks(otherLinkID))
	r.conns[ownerHandshake] = r.newBrowser(browserOpts{res: trmB, noAnswer: true})
	r.find(func(v any) bool {
		m, ok := v.(*wire.ConnectionOffer)
		return ok && m.CID == r.conns[ownerHandshake].cid
	}, "offer")
	return r
}

func TestWhatEndsAccessAtTheMachineEndsThatAndNoOther(t *testing.T) {
	everything := []string{ownerTerminal, ownerApp, ownerHandshake, oneGuest, otherGuest, oneMachine, otherMachine}
	for _, c := range []struct {
		name  string
		event func(*accessRig)
		ends  []string
	}{
		{"a permit is revoked", func(r *accessRig) {
			r.revokes(wire.PolicyRevoke{PermitIDs: []string{r.conns[ownerTerminal].jti}})
		}, []string{ownerTerminal}},
		{"the permit of a handshake is revoked", func(r *accessRig) {
			r.revokes(wire.PolicyRevoke{PermitIDs: []string{r.conns[ownerHandshake].jti}})
		}, []string{ownerHandshake}},
		{"a share is withdrawn", func(r *accessRig) {
			r.revokes(wire.PolicyRevoke{Grants: []string{shareID}})
		}, []string{oneGuest}},
		{"a share is gone from the machine", func(r *accessRig) {
			if err := r.res.RevokeShares([]string{shareID}, time.Now()); err != nil {
				r.t.Fatal(err)
			}
		}, []string{oneGuest}},
		{"a share runs out", func(r *accessRig) {
			r.shareWith(shareID, guestSub, protocol.HandshakeDeadline/2)
			r.clock.Advance(protocol.HandshakeDeadline / 2)
		}, []string{oneGuest}},
		{"a machine's permit is revoked", func(r *accessRig) {
			r.revokes(wire.PolicyRevoke{PermitIDs: []string{r.conns[oneMachine].jti}})
		}, []string{oneMachine}},
		{"a machine's grant is gone", func(r *accessRig) {
			r.res.unlink(linkID)
			r.engine.verifier.PolicyChanged()
		}, []string{oneMachine}},
		{"a machine's grant is another key's", func(r *accessRig) {
			g := r.device.grant(linkID, r.cp.cpNow().Add(time.Hour))
			g.KeyVersion++
			r.res.link(g)
			r.engine.verifier.PolicyChanged()
		}, []string{oneMachine}},
		{"a machine's grant runs out", func(r *accessRig) {
			r.res.link(r.device.grant(linkID, r.cp.cpNow().Add(protocol.HandshakeDeadline/2)))
			r.engine.verifier.PolicyChanged()
			r.clock.Advance(protocol.HandshakeDeadline / 2)
		}, []string{oneMachine}},
		{"the control plane is back, below the version for machines", func(r *accessRig) {
			r.session().close(wire.CloseReauth)
			r.nextSession()
		}, []string{oneMachine, otherMachine}},
		{"the policy epoch is raised", func(r *accessRig) { r.revokes(wire.PolicyRevoke{Epoch: 1}) }, everything},
		{"the machine is removed", func(r *accessRig) {
			r.session().close(wire.CloseRevoked)
			if ok, err := r.runReturned(waitLong); !ok || !errors.Is(err, ErrRevoked) {
				r.t.Fatalf("returned %v, %v", ok, err)
			}
		}, everything},
		{"one lease is not extended", func(r *accessRig) {
			r.clock.Advance(protocol.LeaseDuration - 10*time.Second)
			for name, b := range r.conns {
				if name != oneGuest && name != oneMachine {
					r.session().send(&wire.LeaseExtend{Envelope: env(), CID: b.cid})
				}
			}
			r.barrier()
			r.clock.Advance(20 * time.Second)
		}, []string{oneGuest, oneMachine, ownerHandshake}},
		// The handshake is judged when its answer comes, and has no pass to show.
		{"Lock is turned on", func(r *accessRig) { r.turnOn() }, []string{ownerTerminal, ownerApp, oneGuest, otherGuest, oneMachine, otherMachine}},
	} {
		t.Run(c.name, func(t *testing.T) {
			parallel(t)
			r := everyoneConnected(t, harnessOpts{cp: sharingCP})
			c.event(r)
			r.endedOnly(c.ends)
		})
	}
}

// Serving looks at every connection again, so the new session is held before it serves.
func TestAnEpochRaisedWhileTheMachineWasAwayEndsEverythingAsItSignsIn(t *testing.T) {
	parallel(t)
	signedIn, serve := make(chan struct{}, 2), make(chan struct{}, 1)
	serve <- struct{}{}
	defer close(serve)
	r := everyoneConnected(t, harnessOpts{cp: sharingCP, hooks: hooks{beforeServe: func() {
		signedIn <- struct{}{}
		<-serve
	}}})
	<-signedIn
	r.cp.mu.Lock()
	r.cp.epoch = 1
	r.cp.mu.Unlock()
	r.session().close(wire.CloseReauth)
	r.nextSession()
	<-signedIn
	r.endedOnly(slices.Collect(maps.Keys(r.conns)))
}

func (r *lockRig) provesShareWith(id, sub string, life time.Duration) {
	r.t.Helper()
	args := grantUntil("terminal.viewer", sub, r.now().Add(life).UnixMilli())
	o := r.op("key-"+sub, "share.grant", strings.Replace(args, shareID, id, 1))
	m, res := r.operate(o, r.opProof(r.browser, o))
	if reply := r.opened(m, res); reply.State != "succeeded" {
		r.t.Fatalf("share.grant: %+v", reply)
	}
}

func TestWhatEndsAccessUnderLockEndsThatAndNoOther(t *testing.T) {
	everything := []string{ownerTerminal, ownerElsewhere, oneGuest, otherGuest}
	const pass, proved = 10 * time.Minute, 5 * time.Minute
	for _, c := range []struct {
		name  string
		event func(*accessRig)
		ends  []string
	}{
		{"a new epoch", func(r *accessRig) { r.change(r.passkey, locktest.NewEpoch) }, everything},
		{"a passkey is removed", func(r *accessRig) { r.change(r.passkey, locktest.Remove(1)) }, everything},
		{"a passkey is added", func(r *accessRig) { r.change(r.passkey, locktest.Add(locktest.NewPasskey())) }, nil},
		{"Lock is turned off", func(r *accessRig) { r.change(r.passkey, locktest.TurnOff) }, nil},
		{"a pass runs out, and a share proved for less", func(r *accessRig) {
			r.ahead.Store(int64(pass))
			r.clock.Advance(lockRecheck)
		}, []string{ownerElsewhere, oneGuest}},
		{"a proved share is withdrawn", func(r *accessRig) {
			r.revokes(wire.PolicyRevoke{Grants: []string{shareID}})
		}, []string{oneGuest}},
		{"a proved share runs out by the machine's own clock", func(r *accessRig) {
			r.ahead.Store(int64(proved))
			r.clock.Advance(lockRecheck)
		}, []string{oneGuest}},
	} {
		t.Run(c.name, func(t *testing.T) {
			parallel(t)
			r := &accessRig{lockRig: newLockRig(t, harnessOpts{cp: sharingCP}), conns: map[string]*browser{}}
			r.barrier()
			r.turnOn()
			second := locktest.NewBrowser()
			r.lock.Grant(r.other, second, r.now(), pass)
			r.conns[ownerTerminal], r.conns[ownerElsewhere] = r.enter(r.browser), r.enter(second)
			r.provesShareWith(shareID, guestSub, proved)
			r.provesShareWith(otherShareID, otherGuestSub, time.Hour)
			r.guestsConnect()
			c.event(r)
			r.endedOnly(c.ends)
		})
	}
}
