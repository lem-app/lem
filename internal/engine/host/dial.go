// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"slices"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/transport/v5"
	"github.com/pion/transport/v5/stdnet"
	"github.com/pion/webrtc/v4"

	"github.com/lem-app/lem/internal/engine/dial"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/protocol/lock"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func (a *Engine) newDialer() (*dial.Dialer, error) {
	e := a.cfg.Enrollment
	return dial.New(dial.Config{
		Origin: e.CPOrigin, Machine: e.MachineID, KeyVersion: e.KeyVersion, Key: a.cfg.Key.Public(), Sign: a.cfg.Key.Sign,
		Record: a.reaches, Send: a.send, Envelope: env, Certificate: newCertificate,
		Network: func(relay bool) dial.Network { return &dialNet{a: a, relay: relay} },
		Clock:   a.cfg.Clock, Logf: a.logf, Moved: a.linkMoved,
	})
}

// Dialer reaches the services of the owner's other machines that this one has access to.
func (a *Engine) Dialer() *dial.Dialer { return a.dialer }

// reaches is the service of another machine held under id, while its end has not come by the control
// plane's time and, with Lock on, the owner has proven it and it has not come by this machine's own. One that names
// no key is of the machine as it is in the owner's network now, and of none that is not.
func (a *Engine) reaches(id string) (dial.Record, time.Duration, bool) {
	mk, ok := a.cfg.Resources.(MachineKeeper)
	if !ok {
		return dial.Record{}, 0, false
	}
	l, held := mk.Link(id)
	if !held {
		return dial.Record{}, 0, false
	}
	host, ok := a.pinned(l.Host)
	timed, ended, again := a.ends(l)
	if !timed || ended || !ok {
		return dial.Record{}, 0, false
	}
	return dial.Record{ID: l.ID, Machine: host.ID, KeyVersion: host.KeyVersion, KeyID: host.KeyID, Resource: l.Resource}, again, true
}

func (a *Engine) pinned(p state.PinnedMachine) (lock.RosterMachine, bool) {
	if p.Listed() {
		return lock.MachineIn(a.gate.InNetwork(), p.Machine)
	}
	id, ok := p.Key()
	return lock.RosterMachine{ID: p.Machine, KeyVersion: p.KeyVersion, KeyAlg: p.Alg, KeyID: id}, ok
}

// ends is whether the access l has ended, as far as is known before the control plane has given the time, and
// how soon at the latest to ask again.
func (a *Engine) ends(l state.Link) (timed, ended bool, again time.Duration) {
	now, timed := a.verifier.CPNow()
	again = lockRecheck
	for _, left := range []time.Duration{l.NotAfter.Sub(now), l.NotAfter.Sub(a.cfg.WallClock())} {
		if left > 0 {
			again = min(again, left)
		}
	}
	return timed, timed && !now.Before(l.NotAfter) || !a.gate.ShareGood(l.ID), again
}

// accessMoved is for after whatever may have changed the access to other machines, or taken it away.
func (a *Engine) accessMoved() {
	a.dialer.Recheck()
	select {
	case a.moved <- struct{}{}:
	default:
	}
}

// dialNet is this machine's sockets for a connection it asks for.
type dialNet struct {
	a     *Engine
	relay bool
	ifs   atomic.Pointer[[]*transport.Interface]
}

func (n *dialNet) Settings() webrtc.SettingEngine {
	se := webrtc.SettingEngine{}
	var sockets transport.Net = listedNet{Net: &stdnet.Net{}, ifs: &n.ifs}
	if h := n.a.cfg.hooks.dialNet; h != nil {
		sockets = h(sockets)
	}
	se.SetNet(sockets)
	se.SetICEMaxBindingRequests(iceMaxBindingRequests)
	se.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)
	return se
}

func (n *dialNet) Refresh(done <-chan struct{}) error {
	if n.relay {
		return nil
	}
	ifs, err := n.a.addresses.get(nil, done)
	if err != nil {
		return err
	}
	n.ifs.Store(&ifs)
	return nil
}

func (n *dialNet) UDPAnswers(servers []wire.ICEServer, done <-chan struct{}) bool {
	return udpAnswers(servers, wire.RelayFallbackAfter, done)
}

// OfferMachines has this engine offer the version at which machines reach each other, before any release
// does. It is for tests that live outside this package, and panics in a binary that is not a test's.
// Version 10 makes room for it, as a hello holds eight.
func (c *Config) OfferMachines() {
	if !testing.Testing() {
		panic("host: OfferMachines outside a test")
	}
	c.hooks.offers = append(slices.DeleteFunc(slices.Clone(supportedProto), func(v int) bool { return v == wire.VersionSealed }), wire.VersionMachines)
}
