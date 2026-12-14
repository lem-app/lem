// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live_test

import (
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// hello_ack.server_time is stamped when hello_ack is sent, not when the
// socket opened or authentication finished: the engine anchors CP time on
// it, and the 30 s handshake deadline bounds the trip.
func TestServerTimeAtHelloAck(t *testing.T) {
	w := enrolled(t)
	s, ch := challenge(t, w)
	s.Send(w.m.AuthResponse(t, ch, w.m.A.Priv))
	ok := cptest.Expect[wire.AuthOK](t, s, wait)
	w.m.ContinuityToken = ok.ContinuityNext
	authenticated := w.h.Clock.Now()
	w.h.Clock.Advance(time.Hour) // the CP's clock moves before hello
	s.Send(&wire.ContinuityAck{Envelope: cptest.Env()})
	s.Send(w.m.Hello())
	ack := cptest.Expect[wire.HelloAck](t, s, wait)
	if ack.ServerTime != w.h.Clock.Now().UnixMilli() || ack.ServerTime == authenticated.UnixMilli() {
		t.Fatalf("server_time %d, clock at hello_ack %d, at authentication %d", ack.ServerTime,
			w.h.Clock.Now().UnixMilli(), authenticated.UnixMilli())
	}
}
