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

package host

import (
	"encoding/json"

	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/session"
	"github.com/lem-app/lem/internal/engine/streamtype"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// refuseNotFound is the one refusal for ADR-0004 §6.3 steps 1-5: a dead
// lease, another principal, a resource or action outside the permit, a
// missing resource, an unknown type or an unreadable SYN all reset the
// stream with these exact bytes, built only from resource.NotFound(), so
// they are indistinguishable from a resource that does not exist (T1).
var refuseNotFound = func() *session.Refusal {
	e := resource.NotFound()
	return &session.Refusal{Code: string(e.Code), Message: e.Message}
}()

// stepSixMessages are the fixed texts of the codes the owner may see
// (step 6, view mode in the alpha, and the Origin rule's refusal of a
// WebSocket open). Nothing the resource side wrote, and nothing from a
// peer, reaches a reset.
var stepSixMessages = map[string]string{
	"unsupported":       "unsupported",
	"unavailable":       "unavailable",
	"not_resolvable":    "not resolvable",
	"foreign_listener":  "foreign listener",
	"state_unavailable": "state unavailable",
	"invalid_argument":  "invalid argument",
	"permission_denied": "permission denied",
}

// refusalFor maps a resource-side error to the stream reset: not_found
// (and anything unrecognised as a step 1-5 refusal) is the uniform one.
func refusalFor(err error) *session.Refusal {
	if resource.IsAppChanged(err) {
		// A held guest's WebSocket (ADR-0013 §5.2): the fixed text.
		return &session.Refusal{Code: string(resource.ErrUnavailable), Message: wire.AppChangedText}
	}
	code := string(resource.CodeOf(err))
	if code == string(resource.ErrNotFound) {
		return refuseNotFound
	}
	if msg, ok := stepSixMessages[code]; ok {
		return &session.Refusal{Code: code, Message: msg}
	}
	return &session.Refusal{Code: "internal", Message: "internal error"}
}

// synHead is what admission reads from a SYN: its purpose, the resource
// and, for a terminal, the mode. The payload's other members belong to the
// stream handler.
type synHead struct {
	typ, resource, mode string
}

// admit is the transport's pass of ADR-0004 §6.3 for one SYN, against this
// connection's lease. It runs on the data channel's receive path, so it
// does not block: the resource side's own admission and the attach or
// dial happen in the returned handler's OnSYN, on the stream's goroutine.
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
	a.logf("admission: connection %s permit %s resource %s action %s: %s", hc.cid, permit, ref.ID, act, outcome)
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
	// current, and for a guest its share still admits it (every SYN
	// re-checks the share, ADR-0010 §6.3).
	g, live := hc.lease.Grant()
	if !live {
		return nil, ref, act, refuseNotFound
	}
	// 2. The principal is the enrolled owner, or a Lem user of the owner's
	// issuer and tenant whom the verifier admitted through a share (Via).
	// The resource side checks the share again.
	owner := a.verifier.Owner()
	if g.Principal != owner && (g.Via == "" || g.Principal.Issuer != owner.Issuer || g.Principal.Tenant != owner.Tenant) {
		return nil, ref, act, refuseNotFound
	}
	// A terminal SYN's mode must match the action (ADR-0010 §6.3):
	// terminal.view admits only "view"; terminal.attach admits "control"
	// or "view".
	mode := AttachMode(head.mode)
	if ref.Kind == protocol.KindTerminal {
		switch mode {
		case AttachControl:
		case AttachView:
			// A view attachment is sharing's (ADR-0010 §7.2): only on a
			// session that negotiated its version.
			if !a.verifier.Sharing() {
				return nil, ref, act, refuseNotFound
			}
			if len(g.Scopes) == 1 && hasAction(g.Scopes[0].Actions, protocol.ActTerminalView) {
				act = protocol.ActTerminalView
			}
		default:
			return nil, ref, act, refuseNotFound
		}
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
	if ref.Kind == protocol.KindTerminal {
		return &terminalHandler{hc: hc, ref: ref, mode: mode}, ref, act, nil
	}
	if StreamType(head.typ) == StreamWebSocket {
		return &wsHandler{hc: hc, ref: ref}, ref, act, nil
	}
	return &httpHandler{hc: hc, ref: ref}, ref, act, nil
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
