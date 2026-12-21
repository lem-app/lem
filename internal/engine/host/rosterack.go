// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"encoding/json"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// The account's roster as the control plane sent it: what extends this machine's head is taken
// before anything else is judged. Whatever was taken, the machine then says, under its key, which
// head it holds: that is how the owner's browsers learn a removal reached it.
func (a *Engine) takeRoster(rc []string, what string) {
	if len(rc) == 0 {
		return
	}
	raws := make([]json.RawMessage, len(rc))
	for i, e := range rc {
		raws[i] = json.RawMessage(e)
	}
	chain, err := protocol.ParseRoster(raws)
	if err != nil {
		a.logf("%s: the roster sent with it is unreadable; kept the one held", what)
		return
	}
	a.roster.Offered(chain)
}

func (a *Engine) onRosterDeliver(m *wire.RosterDeliver) {
	a.rosterChanged()
	a.takeRoster(m.RC, "roster.deliver")
	a.sendRosterAck()
}

// The head this machine holds, signed: the control plane relays and stores it and can make none.
// Sent on every session at the roster's version, once it is routable, after each longer roster
// and at each delivery, so the latest the control plane holds is never older than one of these.
func (a *Engine) sendRosterAck() {
	if a.version() < wire.VersionRoster {
		return
	}
	head, replaced, ok := a.roster.ackHead()
	if !ok {
		return
	}
	m, err := protocol.RosterAckMessage(a.enr.MachineID, a.enr.KeyVersion, replaced, head)
	if err != nil {
		return
	}
	a.send(&wire.RosterAck{Envelope: env(), RS: head.Seq, RH: protocol.EncodeBase64URL(head.Hash[:]),
		KV: a.enr.KeyVersion, PN: replaced, Sig: protocol.EncodeBase64URL(a.cfg.Key.Sign(m))})
}
