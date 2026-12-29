// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live_test

import (
	"testing"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// The harness's socket refuses a version that hello_ack has not told it, as an engine does.
func TestDisconnectBeforeHelloAckIsAtVersionOne(t *testing.T) {
	parallel(t)
	w := enrolled(t)
	s, ch := challenge(t, w)
	s.Send(w.m.AuthResponse(t, ch, w.m.A.Priv))
	w.m.ContinuityToken = cptest.Expect[wire.AuthOK](t, s, wait).ContinuityNext
	s.Send(&wire.ContinuityAck{Envelope: cptest.Env()})
	w.h.Core.Hub.StallWritesUntilClosed()
	s.Send(w.m.Hello())
	// Another socket's authentication takes longer than the answer to this one's hello.
	other, ch := challenge(t, w)
	other.Send(w.m.AuthResponse(t, ch, w.m.A.Priv))
	cptest.Expect[wire.AuthOK](t, other, wait)
	w.h.Core.Hub.Close()
	if d := cptest.Expect[wire.Disconnect](t, s, wait); d.Code != wire.CloseReauth {
		t.Fatalf("the engine was told %+v, want 4000", d)
	}
}
