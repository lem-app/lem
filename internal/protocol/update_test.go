// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package protocol

import (
	"errors"
	"testing"
)

func TestMachineUpdateAdmission(t *testing.T) {
	g := newGuestFixture(t)
	doc := []byte(`{"key":"k1","kind":"machine.update","target":{"kind":"machine","id":"` + g.f.Context.MachineID + `"},"args":{"version":"0.2.2"}}`)
	g.h.v.mu.Lock()
	s := *g.h.v.session
	g.h.v.mu.Unlock()
	s.Update = true
	g.h.v.SetSession(s)
	if _, err := g.h.v.VerifyOperationRequest(g.discoverPermit(t, g.base.Subject, ActMachineUpdate, doc), doc); err != nil {
		t.Fatalf("the owner's machine.update refused: %v", err)
	}
	var re *RejectError
	_, err := g.h.v.VerifyOperationRequest(g.discoverPermit(t, guestSub, ActMachineUpdate, doc), doc)
	if !errors.As(err, &re) || re.Reason != ReasonPrincipal {
		t.Fatalf("a guest's machine.update: %v", err)
	}
	if _, err := g.h.v.VerifyOperationRequest(g.discoverPermit(t, g.base.Subject, ActTerminalCreate, doc), doc); err == nil {
		t.Fatal("a terminal.create permit admitted machine.update")
	}
	s.Update = false
	g.h.v.SetSession(s)
	_, err = g.h.v.VerifyOperationRequest(g.discoverPermit(t, g.base.Subject, ActMachineUpdate, doc), doc)
	if !errors.As(err, &re) || re.Reason != ReasonScope {
		t.Fatalf("machine.update on a session without version 6: %v", err)
	}
}
