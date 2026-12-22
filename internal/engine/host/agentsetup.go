// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"bytes"
	"encoding/json"
	"io"

	"github.com/lem-app/lem/internal/agentsetup"
	"github.com/lem-app/lem/internal/engine/session"
	"github.com/lem-app/lem/internal/engine/streamtype"
	"github.com/lem-app/lem/internal/protocol"
)

// A stream of type "agent-setup" asks one thing about the agent view's plugin on this
// machine, for the owner's typing permit only (router.go):
//
//	{"type":"agent-setup","resource":"trm_…","do":"state"|"plan-install"|"plan-remove"}
//	{"type":"agent-setup","resource":"trm_…","do":"install"|"remove","digest":"<the plan's>"}
//
// With "agent" it is that one's plugin, without it Claude Code's.
// The engine answers an empty SYN, a JSON document as DATs, and a FIN; a reset says why not.
type agentSetupHandler struct {
	hc  *hostConn
	ref protocol.Ref
}

func (h *agentSetupHandler) Type() string           { return string(StreamAgentSetup) }
func (h *agentSetupHandler) OnConnect(string) error { return nil }

func parseAgentSetupSYN(payload []byte) (agent, do, digest string, ok bool) {
	m, err := protocol.ParseStrictObject(payload)
	if err != nil {
		return "", "", "", false
	}
	for k := range m {
		switch k {
		case "type", "resource", "agent", "do", "digest":
		default:
			return "", "", "", false
		}
	}
	if json.Unmarshal(m["do"], &do) != nil || do == "" {
		return "", "", "", false
	}
	if raw, there := m["agent"]; !there {
		agent = agentsetup.ClaudeCode
	} else if json.Unmarshal(raw, &agent) != nil || agent == "" {
		return "", "", "", false
	}
	if raw, there := m["digest"]; there && (json.Unmarshal(raw, &digest) != nil || digest == "") {
		return "", "", "", false
	}
	return agent, do, digest, true
}

func (h *agentSetupHandler) OnSYN(s streamtype.Stream, payload []byte, _ bool) error {
	agent, do, digest, ok := parseAgentSetupSYN(payload)
	if !ok {
		return &session.Refusal{Code: "invalid_argument", Message: stepSixMessages["invalid_argument"]}
	}
	// It writes to the disk and waits for it: not on the connection's receive path.
	go func() {
		doc, err := h.hc.a.cfg.Resources.AgentSetup(h.hc.lease, h.ref, agent, do, digest)
		if err != nil {
			reset(s, refusalFor(err))
			return
		}
		if s.WriteSYN(nil) == nil {
			pumpRead(s, setupBody{bytes.NewReader(doc)})
		}
	}()
	return nil
}

func (h *agentSetupHandler) OnDAT(streamtype.Stream, []byte) error { return nil }
func (h *agentSetupHandler) OnFIN(streamtype.Stream, []byte) error { return nil }

// setupBody is the answer on its way, a few KiB: nothing stops it but the stream's own end.
type setupBody struct{ io.Reader }

func (setupBody) Close() error                        { return nil }
func (setupBody) Info() (string, string, int64, bool) { return "", "", 0, false }
func (setupBody) Done() <-chan struct{}               { return nil }
