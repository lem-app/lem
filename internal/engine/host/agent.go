// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"bytes"
	"encoding/json"
	"errors"
	"regexp"
	"sync"
	"time"

	swsp "github.com/lem-app/lem/internal/engine/protocol"
	"github.com/lem-app/lem/internal/engine/resources/agent"
	"github.com/lem-app/lem/internal/engine/session"
	"github.com/lem-app/lem/internal/engine/streamtype"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// A stream of type "agent" reads the coding agent that runs in a terminal, for a typing
// permit only, the owner's or a guest's (router.go):
//
//	{"type":"agent","resource":"trm_…","v":1[,"session":"fedcba9876543210"][,"from":{"epoch":"0123456789abcdef","seq":812}]}
//
// The engine answers {"v":1}, then its DATs are one run of bytes: JSON objects, each on a line
// of its own. "session" is the key of the one session to read, for the owner's page alone; "from" is
// what the page was last sent. The page sends its actions in the same form.
type agentHandler struct {
	hc  *hostConn
	ref protocol.Ref

	mu sync.Mutex
	r  AgentRead

	// The start of a line whose end is still to come.
	line []byte
}

var _ streamtype.ResetHandler = (*agentHandler)(nil)

func (h *agentHandler) Type() string           { return string(StreamAgent) }
func (h *agentHandler) OnConnect(string) error { return nil }

// The form of an epoch, and of a session's key.
var agentEpoch = regexp.MustCompile(`^[0-9a-f]{16}$`)

func parseAgentSYN(payload []byte) (key, epoch string, seq uint64, ok bool) {
	m, err := protocol.ParseStrictObject(payload)
	if err != nil || string(m["v"]) != "1" {
		return "", "", 0, false
	}
	for k := range m {
		switch k {
		case "type", "resource", "v", "session", "from":
		default:
			return "", "", 0, false
		}
	}
	if raw, there := m["session"]; there && (json.Unmarshal(raw, &key) != nil || !agentEpoch.MatchString(key)) {
		return "", "", 0, false
	}
	raw, there := m["from"]
	if !there {
		return key, "", 0, true
	}
	f, err := protocol.ParseStrictObject(raw)
	if err != nil || len(f) != 2 || json.Unmarshal(f["epoch"], &epoch) != nil || !agentEpoch.MatchString(epoch) ||
		string(f["seq"]) == "null" || json.Unmarshal(f["seq"], &seq) != nil {
		return "", "", 0, false
	}
	return key, epoch, seq, true
}

var errAgentInput = &session.Refusal{Code: "invalid_argument", Message: stepSixMessages["invalid_argument"]}

func (h *agentHandler) OnSYN(s streamtype.Stream, payload []byte, _ bool) error {
	key, epoch, seq, ok := parseAgentSYN(payload)
	if !ok {
		return errAgentInput
	}
	r, err := h.hc.a.cfg.Resources.OpenAgent(h.hc.lease, h.ref, key, epoch, seq)
	if err != nil {
		return refusalFor(err)
	}
	h.mu.Lock()
	h.r = r
	h.mu.Unlock()
	if s.WriteSYN([]byte(`{"v":1}`)) != nil {
		r.Close()
		return nil
	}
	go pumpAgent(s, r)
	// A reading that has gone, closed by the page's FIN or as its guest's attachment ended,
	// leaves the page nothing.
	go func() {
		<-r.Done()
		end(s)
	}()
	return nil
}

// pumpAgent sends r's lines, an agent's or the list of sessions, each piece only once what the
// connection has not yet sent is under readBuffered: a terminal's output is never stuck behind
// its agent's words.
func pumpAgent(s streamtype.Stream, r SessionsRead) {
	defer r.Close()
	for {
		line, err := r.Next()
		switch {
		case errors.Is(err, agent.ErrOff):
			reset(s, refuseNotFound)
			return
		case errors.Is(err, agent.ErrBehind):
			reset(s, &session.Refusal{Code: "unavailable", Message: stepSixMessages["unavailable"]})
			return
		case err != nil:
			_ = s.WriteFIN(nil)
			return
		}
	rest:
		for len(line) > 0 {
			for s.BufferedAmount() > readBuffered {
				select {
				case <-r.Done():
					// Next says why, and the page is told.
					break rest
				case <-time.After(readWait):
				}
			}
			n := min(len(line), swsp.MaxChunkSize)
			if s.WriteDAT(line[:n]) != nil {
				return
			}
			line = line[n:]
		}
	}
}

func (h *agentHandler) close() {
	h.mu.Lock()
	r := h.r
	h.mu.Unlock()
	if r != nil {
		r.Close()
	}
}

// OnDAT passes on the page's actions, one a line. What is none ends the stream. The reading is left
// to OnReset to close: closed here, the pump could say first that the stream ended as it should.
func (h *agentHandler) OnDAT(_ streamtype.Stream, p []byte) error {
	h.mu.Lock()
	r := h.r
	h.mu.Unlock()
	if r == nil {
		return errAgentInput
	}
	for {
		piece, rest, ended := bytes.Cut(p, []byte("\n"))
		if h.line = append(h.line, piece...); len(h.line) >= wire.MaxAgentAction {
			return errAgentInput
		}
		if !ended {
			return nil
		}
		line := h.line
		h.line, p = nil, rest
		err := r.Do(line)
		if err == nil {
			continue
		}
		switch {
		case errors.Is(err, agent.ErrAction):
			return errAgentInput
		case errors.Is(err, agent.ErrOff), errors.Is(err, agent.ErrBehind), errors.Is(err, agent.ErrClosed):
			// The pump says why.
			return nil
		}
		return refusalFor(err)
	}
}

func (h *agentHandler) OnFIN(streamtype.Stream, []byte) error {
	h.close()
	return nil
}

func (h *agentHandler) OnReset(streamtype.Stream, string, string) { h.close() }
