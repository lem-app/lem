// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live_test

import (
	"testing"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func TestAConnectionsErrorsNameItsHolderInTheAudit(t *testing.T) {
	parallel(t)
	w := restartSetup(t, noLeaseRounds)
	s := w.share(trm, "terminal.viewer")
	sig := w.bob.Signal()
	cr, _ := w.opened(sig, w.bob.GuestConnection(s.ID, w.m.ID, s.Resource, "auto"), false)
	sig.Send(&wire.ConnectionClientError{Envelope: cptest.Env(), CID: cr.CID, Code: "host_identity_check_failed"})
	eventually(t, "the browser's error in the audit", func() bool {
		evs, err := w.h.Core.DB.AuditEvents(t.Context(), audit.ConnectionClientErr)
		return err == nil && len(evs) == 1
	})
	w.ctl.Send(&wire.EngineConnectionError{Envelope: cptest.Env(), CID: cr.CID, Code: "rejected", Reason: "lease"})
	cptest.Expect[wire.BrowserConnectionError](t, sig, wait)
	for typ, reason := range map[audit.Type]string{
		audit.ConnectionClientErr: "host_identity_check_failed", audit.PermitRejectedByHost: "lease",
	} {
		evs, err := w.h.Core.DB.AuditEvents(t.Context(), typ)
		if err != nil || len(evs) != 1 {
			t.Fatalf("%s: %d events, %v", typ, len(evs), err)
		}
		if e := evs[0]; e.ActorID != w.bobID || e.SessionSID != w.bob.Principal().Session.SID || e.MachineID != w.m.ID || e.Reason != reason {
			t.Errorf("%s: %+v", typ, e)
		}
	}
}
