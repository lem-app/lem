// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live

import (
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// The shell connects again on the socket's close, and stops for good on a connection.closed "revoked".
// Without a socket nothing takes from the queue, so all that the teardown sends is still in it.
func TestTabTeardownSaysRevokedOnlyForAnEnd(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name string
		do   func(h *Hub)
		says string
	}{
		{"re-keyed", func(h *Hub) { h.tabRekeyed("tab", "new") }, ""},
		{"ended", func(h *Hub) { h.tabsEnded([]store.TabSession{{ID: "tab"}}) }, `"revoked"`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			h := New(Options{})
			p := pendingPeer(wire.ChanSignaling, maxSignalingBytes, true)
			b := &browserSession{p: p, tab: &tabSocket{id: "tab", jkt: "old"}}
			cid := strings.Repeat("A", 22)
			h.browsers[b] = true
			h.conns[cid] = &conn{cid: cid, jti: "jti", machineID: "m", established: true,
				holder: &person{identity: identity{tabID: "tab", jkt: "old"}, browser: b}}
			tc.do(h)
			if len(h.conns) != 0 || !p.closed() {
				t.Fatalf("%d connections left, socket closed %v", len(h.conns), p.closed())
			}
			var said string
			if len(p.out) > 0 {
				said = string(<-p.out)
			}
			if (said == "") != (tc.says == "") || !strings.Contains(said, tc.says) || len(p.out) != 0 {
				t.Fatalf("sent %q and %d more", said, len(p.out))
			}
			if q := h.pending["m"]; len(q) != 1 || q[0].jti != "jti" {
				t.Fatalf("the machine is to be told of %+v", q)
			}
		})
	}
}
