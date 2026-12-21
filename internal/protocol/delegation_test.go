// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package protocol

import (
	"crypto/rand"
	"testing"
)

const tabOrigin = "https://tabcdefghijklmnopqrst.lem.test"

// What the dashboard does when it opens a resource's own tab: sign the tab's key for one resource.
func delegate(t *testing.T, by, tab *testDevice, m DelegationMessage) *Delegation {
	t.Helper()
	d := &Delegation{NotAfterMs: m.NotAfterMs, TabKey: [P256PublicKeyLen]byte(tab.pub), TabOrigin: m.TabOrigin}
	_, _ = rand.Read(d.O[:])
	var err error
	if m.Binding == ([32]byte{}) {
		if m.Binding, err = TabBinding(d.O, tab.pub); err != nil {
			t.Fatal(err)
		}
	}
	msg, err := m.Encode()
	if err != nil {
		t.Fatal(err)
	}
	sig, err := SignP256(rand.Reader, by.key, msg)
	if err != nil {
		t.Fatal(err)
	}
	d.Signature = [P256SignatureLen]byte(sig)
	return d
}

func delegationFor(p DeviceProof) DelegationMessage {
	return DelegationMessage{CPOrigin: p.CPOrigin, TabOrigin: tabOrigin, MachineID: p.MachineID, Resource: p.Resource,
		Device: p.Device, RosterSeq: p.RosterSeq, RosterHead: p.RosterHead}
}

// A resource's own tab cannot reach the browser's key. It signs with its own, and shows the
// browser's signature over that key for the one resource: nothing else of the delegation is
// the tab's to choose, and a control plane that holds a permit still holds neither key.
func TestTabProvesForItsBrowser(t *testing.T) {
	type world struct {
		fx   *fixture
		l    *ConnectionLease
		dev  *testDevice
		tab  *testDevice
		p    DeviceProof
		dmsg DelegationMessage
	}
	mk := func(t *testing.T) *world {
		fx := newFixture(t)
		l := fx.connect(t)
		dev := deviceOf(l)
		p := l.DeviceProof(dev.id, dev.head)
		return &world{fx: fx, l: l, dev: dev, tab: newTestKey(), p: p, dmsg: delegationFor(p)}
	}
	t.Run("taken", func(t *testing.T) {
		w := mk(t)
		ev := w.tab.sign(w.p)
		ev.Device = w.dev.id
		ev.Delegation = delegate(t, w.dev, w.tab, w.dmsg)
		// As it travels.
		raw, err := ev.Delegation.Encode()
		if err != nil {
			t.Fatal(err)
		}
		back, err := ParseDelegation(EncodeBase64URL(raw))
		if err != nil || *back != *ev.Delegation {
			t.Fatalf("the delegation did not survive its encoding: %v", err)
		}
		ev.Delegation = back
		if err := w.l.AcceptAnswer(w.fx.sdpB, ev); err != nil {
			t.Fatalf("a tab's proof with its browser's delegation: %v", err)
		}
		if err := w.l.CheckPeerCertificate(testBrowserCert); err != nil {
			t.Fatal(err)
		}
		// A restart is proven the same way.
		if err := w.l.BeginRestart(); err != nil {
			t.Fatal(err)
		}
		if err := w.l.AcceptRestartAnswer(w.fx.sdpB, ev); err != nil {
			t.Fatalf("a restart proven by the tab: %v", err)
		}
	})
	stranger := newTestDevice()
	refused := map[string]func(t *testing.T, w *world) DeviceEvidence{
		// The control plane's own key, with no browser's word for it.
		"a key nobody delegated to": func(t *testing.T, w *world) DeviceEvidence {
			ev := w.tab.sign(w.p)
			ev.Device = w.dev.id
			return ev
		},
		"a delegation signed by a key that is not the browser's": func(t *testing.T, w *world) DeviceEvidence {
			ev := w.tab.sign(w.p)
			ev.Device = w.dev.id
			ev.Delegation = delegate(t, stranger, w.tab, w.dmsg)
			return ev
		},
		"a delegation by a browser this machine does not know": func(t *testing.T, w *world) DeviceEvidence {
			p := w.p
			p.Device, p.RosterSeq, p.RosterHead = stranger.id, stranger.head.Seq, stranger.head.Hash
			ev := w.tab.sign(p)
			ev.Device, ev.RosterSeq, ev.RosterHead = stranger.id, stranger.head.Seq, stranger.head.Hash
			ev.Delegation = delegate(t, stranger, w.tab, delegationFor(p))
			return ev
		},
		"a delegation for another resource": func(t *testing.T, w *world) DeviceEvidence {
			m := w.dmsg
			m.Resource = "trm_01JDX5Q0Z8K3M4N5P6R7S8T9ZZ"
			ev := w.tab.sign(w.p)
			ev.Device = w.dev.id
			ev.Delegation = delegate(t, w.dev, w.tab, m)
			return ev
		},
		"a delegation for another machine": func(t *testing.T, w *world) DeviceEvidence {
			m := w.dmsg
			m.MachineID = "m_01JDX5Q0Z8K3M4N5P6R7S8T9ZZ"
			ev := w.tab.sign(w.p)
			ev.Device = w.dev.id
			ev.Delegation = delegate(t, w.dev, w.tab, m)
			return ev
		},
		"a delegation made under another control plane": func(t *testing.T, w *world) DeviceEvidence {
			m := w.dmsg
			m.CPOrigin = "https://other.example"
			ev := w.tab.sign(w.p)
			ev.Device = w.dev.id
			ev.Delegation = delegate(t, w.dev, w.tab, m)
			return ev
		},
		"a delegation for another tab's key": func(t *testing.T, w *world) DeviceEvidence {
			other := newTestKey()
			ev := other.sign(w.p)
			ev.Device = w.dev.id
			ev.Delegation = delegate(t, w.dev, w.tab, w.dmsg)
			ev.Delegation.TabKey = [P256PublicKeyLen]byte(other.pub)
			return ev
		},
		"a delegation shown from another origin than it names": func(t *testing.T, w *world) DeviceEvidence {
			ev := w.tab.sign(w.p)
			ev.Device = w.dev.id
			ev.Delegation = delegate(t, w.dev, w.tab, w.dmsg)
			ev.Delegation.TabOrigin = "https://tzzzzzzzzzzzzzzzzzzzz.lem.test"
			return ev
		},
		"a delegation with another secret than the tab bound": func(t *testing.T, w *world) DeviceEvidence {
			ev := w.tab.sign(w.p)
			ev.Device = w.dev.id
			ev.Delegation = delegate(t, w.dev, w.tab, w.dmsg)
			ev.Delegation.O[0] ^= 1
			return ev
		},
		"a delegation that has ended": func(t *testing.T, w *world) DeviceEvidence {
			m := w.dmsg
			m.NotAfterMs = 1
			ev := w.tab.sign(w.p)
			ev.Device = w.dev.id
			ev.Delegation = delegate(t, w.dev, w.tab, m)
			return ev
		},
		"an end moved later than the browser signed": func(t *testing.T, w *world) DeviceEvidence {
			m := w.dmsg
			m.NotAfterMs = 1
			ev := w.tab.sign(w.p)
			ev.Device = w.dev.id
			ev.Delegation = delegate(t, w.dev, w.tab, m)
			ev.Delegation.NotAfterMs = 0
			return ev
		},
		"the browser's own signature where the tab's belongs": func(t *testing.T, w *world) DeviceEvidence {
			ev := w.dev.sign(w.p)
			ev.Delegation = delegate(t, w.dev, w.tab, w.dmsg)
			return ev
		},
		"a proof for another connection": func(t *testing.T, w *world) DeviceEvidence {
			p := w.p
			p.CID = "c_other"
			ev := w.tab.sign(p)
			ev.Device = w.dev.id
			ev.Delegation = delegate(t, w.dev, w.tab, w.dmsg)
			return ev
		},
	}
	for name, mkEv := range refused {
		t.Run(name, func(t *testing.T) {
			w := mk(t)
			if err := w.l.AcceptAnswer(w.fx.sdpB, mkEv(t, w)); reasonOf(err) != string(ReasonDevice) {
				t.Fatalf("got %v, want it refused for the device", err)
			}
			if !isClosed(w.l.Done()) {
				t.Fatal("the lease outlived the refusal")
			}
		})
	}
	// A delegation with an end that has not come is taken.
	t.Run("an end still ahead", func(t *testing.T) {
		w := mk(t)
		m := w.dmsg
		m.NotAfterMs = 1 << 62
		ev := w.tab.sign(w.p)
		ev.Device = w.dev.id
		ev.Delegation = delegate(t, w.dev, w.tab, m)
		if err := w.l.AcceptAnswer(w.fx.sdpB, ev); err != nil {
			t.Fatalf("a delegation whose end is ahead: %v", err)
		}
	})
	// The browser taken off the machine's roster: what it signed for its tabs ends with it.
	t.Run("its browser replaced", func(t *testing.T) {
		w := mk(t)
		ev := w.tab.sign(w.p)
		ev.Device = w.dev.id
		ev.Delegation = delegate(t, w.dev, w.tab, w.dmsg)
		w.dev.pin(newTestDevice().chain)
		if err := w.l.AcceptAnswer(w.fx.sdpB, ev); reasonOf(err) != string(ReasonDevice) {
			t.Fatalf("a tab of a browser no longer on the roster: %v", err)
		}
	})
}

func TestDelegationParse(t *testing.T) {
	good := Delegation{TabKey: [P256PublicKeyLen]byte(newTestKey().pub), TabOrigin: tabOrigin}
	raw, err := good.Encode()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ParseDelegation(EncodeBase64URL(raw)); err != nil {
		t.Fatal(err)
	}
	notKey := append([]byte(nil), raw...)
	notKey[P256SignatureLen+8] = 5
	for name, b := range map[string][]byte{
		"one byte more":           append(append([]byte(nil), raw...), 0),
		"one byte less":           raw[:len(raw)-1],
		"no origin":               raw[:P256SignatureLen+8+P256PublicKeyLen+32],
		"a key that is not a key": notKey,
		"empty":                   {},
	} {
		if _, err := ParseDelegation(EncodeBase64URL(b)); err == nil {
			t.Errorf("%s: parsed", name)
		}
	}
	if _, err := ParseDelegation(EncodeBase64URL(raw) + "="); err == nil {
		t.Error("padding: parsed")
	}
	bad := good
	bad.TabOrigin = "not an origin"
	if b, err := bad.Encode(); err == nil {
		if _, err := ParseDelegation(EncodeBase64URL(b)); err == nil {
			t.Error("an origin that is none: parsed")
		}
	}
}
