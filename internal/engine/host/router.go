// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"encoding/json"

	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/session"
	"github.com/lem-app/lem/internal/engine/streamtype"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Every check before the provider's resets with these exact bytes, so a refusal is
// indistinguishable from a resource that does not exist.
var refuseNotFound = func() *session.Refusal {
	e := resource.NotFound()
	return &session.Refusal{Code: string(e.Code), Message: e.Message}
}()

// Fixed texts: nothing the resource side wrote, and nothing from a peer, reaches a reset.
var stepSixMessages = map[string]string{
	"unsupported":       "unsupported",
	"unavailable":       "unavailable",
	"not_resolvable":    "not resolvable",
	"foreign_listener":  "foreign listener",
	"state_unavailable": "state unavailable",
	"invalid_argument":  "invalid argument",
	"permission_denied": "permission denied",
	"too_large":         "too large",
}

func refusalFor(err error) *session.Refusal {
	if resource.IsAppChanged(err) {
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

type synHead struct {
	typ, resource, mode string
	members             int
}

// Runs on the data channel's receive path, so it must not block: the resource side's
// admission and the attach or dial happen in the handler's OnSYN.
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
	case string(StreamFile), string(StreamFolder), string(StreamRead), string(StreamList), string(StreamAgent), string(StreamAgentSetup), string(StreamOpen):
		ref, act = protocol.Ref{Kind: protocol.KindTerminal, ID: head.resource}, protocol.ActTerminalAttach
	case string(StreamSessions):
		ref, act = protocol.Ref{Kind: protocol.KindTerminal, ID: head.resource}, protocol.ActTerminalAttach
		if head.resource == a.verifier.SecretBinding().MachineID {
			ref, act = protocol.Ref{Kind: protocol.KindMachine, ID: head.resource}, protocol.ActSessionsList
		}
	case string(StreamTCP):
		ref, act = protocol.Ref{Kind: protocol.KindService, ID: head.resource}, protocol.ActServiceConnect
	default:
		return nil, protocol.Ref{}, "", refuseNotFound
	}
	g, live := hc.lease.Grant()
	if !live {
		return nil, ref, act, refuseNotFound
	}
	owner := a.verifier.Owner()
	if !mayAsk(g, owner, act) {
		return nil, ref, act, refuseNotFound
	}
	mode := AttachMode(head.mode)
	// Files, the agent view's plugin, the list of the machine's sessions and what programs want
	// opened are the owner's alone, a guest who may type refused as anyone else is. The agent is for whoever may type. None has a mode.
	switch StreamType(head.typ) {
	case StreamFile, StreamFolder, StreamRead, StreamList, StreamAgentSetup, StreamSessions, StreamOpen:
		if g.Principal != owner || !hc.byOwner() || head.mode != "" {
			return nil, ref, act, refuseNotFound
		}
	case StreamAgent:
		if head.mode != "" {
			return nil, ref, act, refuseNotFound
		}
	case StreamTCP:
		// The type and the resource alone: whoever asks for a service says nothing of where it is.
		if head.members != 2 {
			return nil, ref, act, refuseNotFound
		}
	}
	if head.typ == "terminal" {
		switch mode {
		case AttachControl:
		case AttachView:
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
	if len(g.Scopes) != 1 || g.Scopes[0].Resource != ref || !hasAction(g.Scopes[0].Actions, act) {
		return nil, ref, act, refuseNotFound
	}
	if ref.Kind != protocol.KindMachine && !a.cfg.Resources.Exists(ref) {
		return nil, ref, act, refuseNotFound
	}
	switch StreamType(head.typ) {
	case StreamFile:
		return &fileHandler{hc: hc, ref: ref}, ref, act, nil
	case StreamFolder:
		return &folderHandler{hc: hc, ref: ref}, ref, act, nil
	case StreamRead:
		return &readHandler{hc: hc, ref: ref}, ref, act, nil
	case StreamList:
		return &listHandler{hc: hc, ref: ref, done: make(chan struct{})}, ref, act, nil
	case StreamAgent:
		return &agentHandler{hc: hc, ref: ref}, ref, act, nil
	case StreamAgentSetup:
		return &agentSetupHandler{hc: hc, ref: ref}, ref, act, nil
	case StreamSessions:
		return &sessionsHandler{hc: hc, ref: ref}, ref, act, nil
	case StreamOpen:
		return &openHandler{hc: hc, ref: ref}, ref, act, nil
	case StreamTCP:
		return hc.serviceHandler(ref), ref, act, nil
	}
	if ref.Kind == protocol.KindTerminal {
		return &terminalHandler{hc: hc, ref: ref, mode: mode}, ref, act, nil
	}
	if StreamType(head.typ) == StreamWebSocket {
		return &wsHandler{hc: hc, ref: ref}, ref, act, nil
	}
	return &httpHandler{hc: hc, ref: ref}, ref, act, nil
}

// mayAsk is whether whoever holds g is let ask for a stream under act at all: the owner, under a share a guest
// of the owner's account, and for a service a machine of the owner's under its access and nobody else.
func mayAsk(g protocol.Grant, owner protocol.Principal, act protocol.Action) bool {
	switch {
	case (g.Principal.Machine != "") != (act == protocol.ActServiceConnect):
		return false
	case g.Principal == owner:
		return true
	case g.Principal.Machine != "":
		of := g.Principal
		of.Machine = ""
		return g.Via != "" && of == owner
	}
	return g.Via != "" && g.Principal.Issuer == owner.Issuer && g.Principal.Tenant == owner.Tenant
}

func hasAction(as []protocol.Action, want protocol.Action) bool {
	for _, a := range as {
		if a == want {
			return true
		}
	}
	return false
}

// No member may repeat, even under ASCII case folding, so "Resource" cannot shadow "resource".
func parseSYN(syn []byte) (synHead, bool) {
	m, err := protocol.ParseStrictObject(syn)
	if err != nil {
		return synHead{}, false
	}
	h := synHead{members: len(m)}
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
