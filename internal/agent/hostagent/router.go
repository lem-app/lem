// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

package hostagent

import (
	"encoding/json"
	"errors"

	"github.com/lem-app/lem/internal/agent/session"
	"github.com/lem-app/lem/internal/agent/streamtype"
	"github.com/lem-app/lem/internal/protocol"
)

// refuseNotFound is the one refusal for ADR-0004 §6.3 steps 1-5: a dead
// lease, another principal, a resource or action outside the permit, a
// missing resource, an unknown type or an unreadable SYN all reset the
// stream with these exact bytes, indistinguishable from a resource that
// does not exist.
var refuseNotFound = &session.Refusal{Code: "not_found", Message: "not found"}

// stepSixMessages are the fixed texts of the codes the owner may see
// (step 6, and view mode in the alpha).
var stepSixMessages = map[string]string{
	"unsupported":      "unsupported",
	"unavailable":      "unavailable",
	"not_resolvable":   "not resolvable",
	"foreign_listener": "foreign listener",
	"state_unavailable": "state unavailable",
}

// synHead is what admission reads from a SYN: its purpose, the resource
// and, for a terminal, the mode. The payload's other members belong to the
// stream handler.
type synHead struct {
	typ, resource, mode string
}

// admit is ADR-0004 §6.3 for one SYN, against this connection's lease.
func (hc *hostConn) admit(syn []byte) (streamtype.StreamHandler, *session.Refusal) {
	a := hc.a
	h, ref, act, r := hc.admitSteps(syn)
	permit := ""
	if g, ok := hc.lease.Grant(); ok {
		permit = g.PermitID
	}
	outcome := "admitted"
	if r != nil {
		outcome = r.Code
	}
	a.log.Printf("admission: connection %s permit %s resource %s action %s: %s", hc.cid, permit, ref.ID, act, outcome)
	return h, r
}

func (hc *hostConn) admitSteps(syn []byte) (streamtype.StreamHandler, protocol.Ref, protocol.Action, *session.Refusal) {
	a := hc.a
	head, ok := parseSYN(syn)
	if !ok {
		return nil, protocol.Ref{}, "", refuseNotFound
	}
	var ref protocol.Ref
	var act protocol.Action
	switch head.typ {
	case "terminal":
		ref, act = protocol.Ref{Kind: protocol.KindTerminal, ID: head.resource}, protocol.ActTerminalAttach
	case string(StreamHTTP), string(StreamWebSocket):
		ref, act = protocol.Ref{Kind: protocol.KindApp, ID: head.resource}, protocol.ActAppOpen
	default:
		return nil, protocol.Ref{}, "", refuseNotFound
	}
	// 1. The lease is live: established, not expired, not revoked, epoch
	// current.
	g, live := hc.lease.Grant()
	if !live {
		return nil, ref, act, refuseNotFound
	}
	// 2. The principal is the enrolled owner.
	if g.Principal != a.verifier.Owner() {
		return nil, ref, act, refuseNotFound
	}
	// 3-4. The resource is the permit's one resource, with the action
	// this purpose needs.
	if len(g.Scopes) != 1 || g.Scopes[0].Resource != ref || !hasAction(g.Scopes[0].Actions, act) {
		return nil, ref, act, refuseNotFound
	}
	// 5. It exists, is active, and is of that kind.
	if !a.cfg.Resources.Exists(ref) {
		return nil, ref, act, refuseNotFound
	}
	var h streamtype.StreamHandler
	var err error
	if ref.Kind == protocol.KindTerminal {
		switch AttachMode(head.mode) {
		case AttachControl:
		case AttachView:
			return nil, ref, act, &session.Refusal{Code: "unsupported", Message: stepSixMessages["unsupported"]}
		default:
			return nil, ref, act, refuseNotFound
		}
		h, err = a.cfg.Resources.OpenTerminalStream(g, ref, AttachControl)
	} else {
		h, err = a.cfg.Resources.OpenAppStream(g, ref, StreamType(head.typ))
	}
	// 6. The provider can attach or resolve it: its own code.
	if err != nil {
		var se *StreamError
		if errors.As(err, &se) {
			if msg, ok := stepSixMessages[se.Code]; ok {
				return nil, ref, act, &session.Refusal{Code: se.Code, Message: msg}
			}
			if se.Code == "not_found" {
				return nil, ref, act, refuseNotFound
			}
		}
		return nil, ref, act, &session.Refusal{Code: "internal", Message: "internal error"}
	}
	if h == nil {
		return nil, ref, act, &session.Refusal{Code: "internal", Message: "internal error"}
	}
	return h, ref, act, nil
}

func hasAction(as []protocol.Action, want protocol.Action) bool {
	for _, a := range as {
		if a == want {
			return true
		}
	}
	return false
}

// parseSYN reads type, resource and mode by exact name from a strictly
// parsed object (no member duplicated, even under ASCII case folding, so
// "Resource" cannot shadow "resource"). Each, when present, must be a
// string; type and resource are required.
func parseSYN(syn []byte) (synHead, bool) {
	m, err := protocol.ParseStrictObject(syn)
	if err != nil {
		return synHead{}, false
	}
	var h synHead
	for name, dst := range map[string]*string{"type": &h.typ, "resource": &h.resource, "mode": &h.mode} {
		raw, ok := m[name]
		if !ok {
			continue
		}
		if err := json.Unmarshal(raw, dst); err != nil {
			return synHead{}, false
		}
	}
	return h, h.typ != "" && h.resource != ""
}
